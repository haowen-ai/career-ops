// tests/providers/workday-early-stop-plan.test.mjs — Workday early stop for an incremental caller, from the
// career-journal shadow test of 2026-12-04: a stop is allowed only on a stream the caller's last complete read used
// (ctx.earlyStopStreams), only after two pages in a row that are all known, dated and older than the bound, and
// never on a keyword (relevance-sorted) query. A clean read reports its streams as jobs.readPlan.
//
// Run:  node --test tests/providers/workday-early-stop-plan.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const mod = await import(pathToFileURL(join(ROOT, 'providers/workday.mjs')).href);
const workday = mod.default;
const { createWorkdayEarlyStop, workdayStreamKey } = mod;

const DAY = 86_400_000;
const PAGE = 20;
const ENTRY = { name: 'Acme', careers_url: 'https://acme.wd1.myworkdayjobs.com/acme' };
const WHOLE = JSON.stringify(['', []]);

// rows(k) → { age (days, null = "30+ Days Ago"), tag? } for row k of the list.
const board = (rowOf) => (tag, offset, n) => Array.from({ length: n }, (_, i) => {
  const k = offset + i;
  const { age } = rowOf(k);
  return { title: `${tag} job ${k}`, externalPath: `/job/city/${tag}-${k}_R${String(k).padStart(5, '0')}`,
    postedOn: age === null ? 'Posted 30+ Days Ago' : age === 0 ? 'Posted Today' : `Posted ${age} Days Ago` };
});
function makeCtx(boards) {
  const calls = [];
  const ctx = {
    transport: 'http', workdayGate: null, includeUndated: true,
    fetchText: async () => { throw new Error('fetchText should not be called'); },
    sleep: async () => {},
    fetchJson: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      const facetKey = Object.entries(body.appliedFacets || {}).map(([k, v]) => `${k}=${v}`).sort().join('&');
      const b = boards[facetKey ? `${body.searchText}|${facetKey}` : body.searchText];
      if (!b) throw new Error(`unexpected query ${JSON.stringify(body)}`);
      const remain = Math.max(0, Math.min(PAGE, b.n - body.offset));
      return { total: b.n, facets: b.facets || [], jobPostings: b.make(b.tag ?? (body.searchText || 'all'), body.offset, remain) };
    },
  };
  return { ctx, calls };
}
const rowNo = (job) => Number(/(\d+)$/.exec(job.title)[1]);

test('stream key: same search text and facets in any order → same key; different facet values → different key', () => {
  assert.equal(workdayStreamKey('', {}), WHOLE);
  assert.equal(workdayStreamKey('', { b: ['2', '1'], a: ['x'] }), workdayStreamKey('', { a: ['x'], b: ['1', '2'] }));
  assert.notEqual(workdayStreamKey('', { jobType: ['intern'] }), workdayStreamKey('', { jobType: ['intern', 'coop'] }));
  assert.notEqual(workdayStreamKey('intern', {}), WHOLE);
});

test('plan flip (C.H. Robinson): a whole-board read after a facet read never stops early, and reports its plan', async () => {
  // Every row is known and old: under the old rule the walk stopped on page 0.
  const { ctx, calls } = makeCtx({ '': { n: 101, make: board(() => ({ age: 9 })) } });
  const facetOnly = [workdayStreamKey('', { jobFamilyGroup: ['student'] }), JSON.stringify(['intern', []])];
  const jobs = await workday.fetch(ENTRY, { ...ctx, isKnownListing: () => true, earlyStopBeforeMs: Date.now() - DAY, earlyStopStreams: facetOnly });
  assert.equal(calls.length, 6);
  assert.equal(jobs.length, 101);
  assert.equal(jobs.collection.status, 'complete');
  assert.deepEqual(jobs.readPlan, { streams: [WHOLE] });
});

test('no stored plan (first read after the upgrade): no early stop', async () => {
  const { ctx, calls } = makeCtx({ '': { n: 100, make: board(() => ({ age: 9 })) } });
  const jobs = await workday.fetch(ENTRY, { ...ctx, isKnownListing: () => true, earlyStopBeforeMs: Date.now() - DAY });
  assert.equal(calls.length, 5);
  assert.equal(jobs.collection.status, 'complete');
});

test('same plan: stops only after two pages in a row that are all known and old', async () => {
  const make = board((k) => ({ age: k < 30 ? 0 : Math.floor(k / 10) }));
  const { ctx, calls } = makeCtx({ '': { n: 400, make } });
  const jobs = await workday.fetch(ENTRY, { ...ctx, isKnownListing: (j) => rowNo(j) >= 30, earlyStopBeforeMs: Date.now() - DAY, earlyStopStreams: [WHOLE] });
  // Rows 40-59 (4-5 days) are the first old known page, rows 60-79 the second.
  assert.deepEqual(calls.map((c) => c.offset), [0, 20, 40, 60]);
  assert.equal(jobs.collection.status, 'early_stopped');
  assert.deepEqual(jobs.readPlan, { streams: [WHOLE] });
});

test('M&T shape: a fully known old page above unknown old rows does not end the read', async () => {
  // Rows 0-159 are within the bound; page 8 (rows 160-179) is the first known old page; page 9 holds an unknown
  // old row (row 184: the shadow stopped at row 179, the Teller sat at row 184).
  const make = board((k) => ({ age: k < 160 ? Math.min(3, Math.floor(k / 50)) : 4 + Math.floor((k - 160) / 20) }));
  const { ctx, calls } = makeCtx({ '': { n: 260, make } });
  const known = (j) => rowNo(j) !== 184;
  const jobs = await workday.fetch(ENTRY, { ...ctx, isKnownListing: known, earlyStopBeforeMs: Date.now() - DAY, earlyStopStreams: [WHOLE] });
  assert.ok(jobs.some((j) => rowNo(j) === 184), 'the unknown row below a known page is read');
  // The old rule stopped after page 8. Now the unknown row breaks the run; pages 10 and 11 end it.
  assert.deepEqual(calls.map((c) => c.offset), Array.from({ length: 12 }, (_, i) => i * 20));
  assert.equal(jobs.collection.status, 'early_stopped');
});

test('pinned row: a known old row pinned at the top, then new rows, keeps the walk going', async () => {
  // Row 0 is pinned (40 days old, dated), rows 1-40 are new: the dates go up by more than the jitter → unordered.
  const make = board((k) => ({ age: k === 0 ? 25 : k <= 40 ? 0 : 5 + Math.floor(k / 20) }));
  const { ctx, calls } = makeCtx({ '': { n: 200, make } });
  const jobs = await workday.fetch(ENTRY, { ...ctx, isKnownListing: (j) => rowNo(j) === 0 || rowNo(j) > 40, earlyStopBeforeMs: Date.now() - DAY, earlyStopStreams: [WHOLE] });
  assert.equal(calls.length, 10);
  assert.equal(jobs.collection.status, 'complete');
});

test('Barclays shape: undated rows never count as older, so a page holding one cannot help end the read', () => {
  const now = Date.now();
  const es = createWorkdayEarlyStop({ earlyStopBeforeMs: now - DAY, isKnownListing: () => true, earlyStopStreams: [WHOLE] }, WHOLE);
  const old = (n) => Array.from({ length: n }, () => ({ postedAt: now - 9 * DAY }));
  assert.equal(es.page([...old(19), {}]), false, 'known page with an undated row: not old');
  assert.equal(es.page([{}, {}]), false, 'all undated: not old');
  assert.equal(es.page(old(20)), false, 'first old page');
  assert.equal(es.page(old(20)), true, 'second old page in a row');
});

test('createWorkdayEarlyStop: a stream outside the stored plan, or no plan, gets no stop', () => {
  const now = Date.now();
  assert.equal(createWorkdayEarlyStop({ earlyStopBeforeMs: now, isKnownListing: () => true }, WHOLE), null);
  assert.equal(createWorkdayEarlyStop({ earlyStopBeforeMs: now, isKnownListing: () => true, earlyStopStreams: ['x'] }, WHOLE), null);
  assert.ok(createWorkdayEarlyStop({ earlyStopBeforeMs: now, isKnownListing: () => true, earlyStopStreams: [WHOLE] }, WHOLE));
});

test('an unknown row resets the run of old pages', () => {
  const now = Date.now();
  const es = createWorkdayEarlyStop({ earlyStopBeforeMs: now - DAY, isKnownListing: (j) => !j.u, earlyStopStreams: [WHOLE] }, WHOLE);
  const old = (u = false) => Array.from({ length: 20 }, (_, i) => ({ postedAt: now - 9 * DAY, u: u && i === 3 }));
  assert.equal(es.page(old()), false);
  assert.equal(es.page(old(true)), false);
  assert.equal(es.page(old()), false);
  assert.equal(es.page(old()), true);
});

test('a keyword (relevance-sorted) query never stops early, even when its stream is in the stored plan', async () => {
  const make = board((k) => ({ age: 9 + Math.floor(k / 20) }));
  const { ctx, calls } = makeCtx({ '': { n: 3000, make: board(() => ({ age: 1 })) }, intern: { n: 100, make, tag: 'intern' } });
  const streams = [JSON.stringify(['intern', []]), WHOLE];
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'] }, { ...ctx, isKnownListing: () => true, earlyStopBeforeMs: Date.now(), earlyStopStreams: streams });
  assert.equal(calls.filter((c) => c.searchText === 'intern').length, 5);
  assert.equal(jobs.collection.status, 'complete');
  assert.deepEqual(jobs.readPlan.streams, [JSON.stringify(['intern', []]), 'us-facet:none']);
});

test('a read cut short reports no plan', async () => {
  const { ctx } = makeCtx({ '': { n: 5000, make: board(() => ({ age: 1 })) }, intern: { n: 100, make: board(() => ({ age: 1 })) } });
  const orig = console.error; console.error = () => {};
  try {
    const jobs = await workday.fetch({ ...ENTRY, max_pages: 2, keywords: ['intern'] }, ctx);
    assert.equal(jobs.collection, undefined);
    assert.equal(jobs.readPlan, undefined);
  } finally { console.error = orig; }
});

// Codex review 2026-12-04: an early stop anywhere in the read (a facet-split slice, the unlocated pass) makes the read
// early_stopped, so the caller never takes it for a full read.
test('a facet-split slice that stops early makes the whole read early_stopped', async () => {
  const facets = [{ facetParameter: 'jobFamily', descriptor: 'Job Family', values: [
    { descriptor: 'A', id: 'a', count: 1500 }, { descriptor: 'B', id: 'b', count: 1500 }] }];
  const { ctx, calls } = makeCtx({
    '': { n: 2000, facets, make: board(() => ({ age: 0 })) },
    '|jobFamily=a': { n: 1500, facets, make: board(() => ({ age: 9 })), tag: 'a' },
    '|jobFamily=b': { n: 1500, facets, make: board(() => ({ age: 9 })), tag: 'b' },
  });
  const known = (j) => !j.title.startsWith('all ');
  const jobs = await workday.fetch({ ...ENTRY, max_pages: 101 }, { ...ctx, isKnownListing: known, earlyStopBeforeMs: Date.now() - DAY, earlyStopStreams: [WHOLE] });
  assert.ok(calls.some((c) => c.appliedFacets?.jobFamily), 'the clamped board was split');
  assert.ok(calls.filter((c) => c.appliedFacets?.jobFamily?.[0] === 'a').length < 75, 'slice a stopped early');
  assert.equal(jobs.collection.status, 'early_stopped');
});

test('an unlocated pass that stops early makes the whole read early_stopped', async () => {
  const facets = [{ facetParameter: 'locationCountry', descriptor: 'Country', values: [
    { descriptor: 'United States', id: 'us', count: 30 }, { descriptor: 'Germany', id: 'de', count: 900 }] }];
  const { ctx, calls } = makeCtx({
    // The unfiltered board: known and old from row 0 (930 rows, 10 of them carry no country).
    '': { n: 930, facets, make: board(() => ({ age: 9 })) },
    '|locationCountry=us,de': { n: 920, facets, make: board(() => ({ age: 9 })) },
    'intern|locationCountry=us': { n: 2, make: board(() => ({ age: 0 })), tag: 'usintern' },
    // Broad unfiltered term: the unlocated pass reads the whole unfiltered board instead.
    intern: { n: 1000, make: board(() => ({ age: 0 })), tag: 'allintern' },
  });
  const unlocated = workdayStreamKey('', {}, 'unlocated');
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0, facet: false, extra_query_max_pages: 100 },
    { ...ctx, isKnownListing: (j) => !/intern/.test(j.title), earlyStopBeforeMs: Date.now() - DAY, earlyStopStreams: [unlocated] });
  assert.ok(jobs.readPlan.streams.includes(unlocated), 'the unfiltered board was read as the unlocated pass');
  assert.ok(calls.filter((c) => c.searchText === '' && !Object.keys(c.appliedFacets).length).length < 10, 'that pass stopped early');
  assert.equal(jobs.collection.status, 'early_stopped');
});
