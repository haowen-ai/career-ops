// tests/providers/workday-incremental.test.mjs — the nightly incremental Workday read (ctx.workdayIncremental, set by
// career-journal when a list had a clean read under the same rules and its weekly full read is not due). It reads
// only the newest-first no-search-text stream (the US country slice when the board has one, else the whole board)
// and stops after `confirmPages` pages in a row on which every row is dated older than the bound. Shapes from the
// 2026-12-04 replays: an old pinned row above the Today block, a second newest-first block after the undated
// "30+ Days Ago" rows (BeOne Medicines), an intern posting tagged with another job type, postings with no location.
//
// Run:  node --test tests/providers/workday-incremental.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const mod = await import(pathToFileURL(join(ROOT, 'providers/workday.mjs')).href);
const workday = mod.default;
const { workdayStreamKey } = mod;

const DAY = 86_400_000;
const PAGE = 20;
const ENTRY = { name: 'Acme', careers_url: 'https://acme.wd1.myworkdayjobs.com/acme', keywords: ['intern', 'co-op'] };
const COUNTRY = 'locationCountry';
const STUDENT = 'workerSubType';

// One board: rows in list order. row = { age (days; null = "Posted 30+ Days Ago"; undefined = no label), us, located,
// intern (tagged with the student job type), title }.
function makeBoard(rows) {
  const calls = [];
  const posted = (age) => (age === undefined ? undefined : age === null ? 'Posted 30+ Days Ago'
    : age === 0 ? 'Posted Today' : age === 1 ? 'Posted Yesterday' : `Posted ${age} Days Ago`);
  const ctx = {
    transport: 'http', workdayGate: null, includeUndated: true,
    fetchText: async () => { throw new Error('fetchText should not be called'); },
    sleep: async () => {},
    fetchJson: async (url, opts) => {
      if (!opts?.body) return { jobPostingInfo: {} };
      const body = JSON.parse(opts.body);
      calls.push(body);
      const applied = body.appliedFacets || {};
      let list = rows.map((row, k) => ({ ...row, k }));
      if (applied[COUNTRY]) list = list.filter((r) => r.located && (applied[COUNTRY].includes('us') ? (applied[COUNTRY].includes('ca') || r.us) : !r.us));
      if (applied[STUDENT]) list = list.filter((r) => r.intern);
      if (body.searchText) list = list.filter((r) => (r.title ?? '').toLowerCase().includes(body.searchText));
      const page = list.slice(body.offset, body.offset + PAGE);
      const us = rows.filter((r) => r.located && r.us).length;
      const ca = rows.filter((r) => r.located && !r.us).length;
      return {
        total: list.length,
        facets: [
          { facetParameter: COUNTRY, descriptor: 'Country', values: [{ id: 'us', descriptor: 'United States of America', count: us }, ...(ca ? [{ id: 'ca', descriptor: 'Canada', count: ca }] : [])] },
          { facetParameter: STUDENT, descriptor: 'Job Type', values: [{ id: 'stu', descriptor: 'Intern', count: rows.filter((r) => r.intern).length }] },
        ],
        jobPostings: page.map((r) => ({
          title: r.title ?? `job ${r.k}`,
          externalPath: `/job/${r.located ? 'Austin-TX' : 'x'}/job-${r.k}_R${String(r.k).padStart(5, '0')}`,
          ...(r.located ? { locationsText: r.us ? 'Austin, TX' : 'Toronto, ON' } : {}),
          ...(posted(r.age) ? { postedOn: posted(r.age) } : {}),
        })),
      };
    },
  };
  return { ctx, calls };
}
const usRow = (age, extra = {}) => ({ age, us: true, located: true, ...extra });
const rowNo = (job) => Number(/_R(\d+)/.exec(job.url)[1]);
const incr = (ctx, beforeDays = 2, confirmPages = 2) => ({ ...ctx, workdayIncremental: { beforeMs: Date.now() - beforeDays * DAY, confirmPages } });
const usStream = workdayStreamKey('', { [COUNTRY]: ['us'] });
const searchesOrFacets = (calls) => calls.filter((c) => c.searchText || c.appliedFacets?.[STUDENT]);

test('pinned old row above the Today block: the walk keeps going through the new rows and stops after two old pages', async () => {
  const rows = [usRow(12, { title: 'Pinned evergreen role' }), ...Array.from({ length: 25 }, () => usRow(0)),
    ...Array.from({ length: 200 }, (_, i) => usRow(5 + Math.floor(i / 20))), { age: 30, us: false, located: true }];
  const { ctx, calls } = makeBoard(rows);
  const jobs = await workday.fetch(ENTRY, incr(ctx));
  const usCalls = calls.filter((c) => c.appliedFacets?.[COUNTRY]?.length === 1);
  // US pages 0 (pinned + 19 new) and 1 (6 new + old) are not all old; pages 2 and 3 are → stop.
  assert.deepEqual(usCalls.map((c) => c.offset), [0, 20, 40, 60]);
  assert.equal(searchesOrFacets(calls).length, 0, 'no keyword or student-facet query on an incremental night');
  for (let k = 1; k <= 25; k++) assert.ok(jobs.some((j) => rowNo(j) === k), `new row ${k} read`);
  assert.equal(jobs.collection.status, 'early_stopped');
  assert.deepEqual(jobs.readPlan, { streams: [usStream, 'unlocated:no', 'us-facet:locationCountry=us'] });
  assert.equal(jobs.keywordSearch.mode, 'incremental');
});

test('an intern tagged with another job type, posted today on a facet + keyword board, is read (title filtered later)', async () => {
  const rows = [...Array.from({ length: 30 }, (_, i) => usRow(0, i === 27 ? { title: 'Finance Intern - Summer 2027' } : {})),
    ...Array.from({ length: 120 }, () => usRow(9)), ...Array.from({ length: 40 }, () => usRow(20, { intern: true, title: 'Engineering Intern' }))];
  const { ctx, calls } = makeBoard(rows);
  const jobs = await workday.fetch(ENTRY, incr(ctx));
  assert.ok(jobs.some((j) => j.title === 'Finance Intern - Summer 2027'));
  assert.equal(searchesOrFacets(calls).length, 0);
});

test('a page with an undated row ("30+ Days Ago" or no label) never counts as old: a second dated block below it is reached', async () => {
  // BeOne Medicines, 2026-12-04: dated rows, then a block of 30+ rows, then a newest-first block from Today again.
  const rows = [...Array.from({ length: 32 }, () => usRow(10)), ...Array.from({ length: 25 }, () => usRow(null)),
    ...Array.from({ length: 6 }, () => usRow(0, { title: 'New second block role' })), ...Array.from({ length: 100 }, () => usRow(15))];
  const { ctx } = makeBoard(rows);
  const jobs = await workday.fetch(ENTRY, incr(ctx));
  for (let k = 57; k <= 62; k++) assert.ok(jobs.some((j) => rowNo(j) === k), `row ${k} (Today, after the 30+ block) read`);
  const { ctx: ctx2, calls: calls2 } = makeBoard([...Array.from({ length: 60 }, () => usRow(undefined))]);
  const jobs2 = await workday.fetch(ENTRY, incr(ctx2));
  assert.equal(jobs2.length, 60, 'a tenant without postedOn is read to its end');
  assert.equal(searchesOrFacets(calls2).length, 0);
});

test('postings with no location: the whole board is walked newest first and only its unlocated rows are added', async () => {
  const rows = [usRow(0), { age: 0, us: false, located: false, title: 'Remote analyst' }, { age: 0, us: false, located: true },
    ...Array.from({ length: 80 }, (_, i) => (i % 2 ? usRow(8) : { age: 8, us: false, located: false }))];
  const { ctx, calls } = makeBoard(rows);
  const jobs = await workday.fetch(ENTRY, incr(ctx));
  assert.ok(jobs.some((j) => j.title === 'Remote analyst'));
  assert.ok(!jobs.some((j) => rowNo(j) === 2), 'a located non-US row from the whole board is not added');
  assert.equal(jobs.collection.status, 'early_stopped');
  assert.deepEqual(jobs.readPlan.streams, [usStream, workdayStreamKey('', {}, 'unlocated'), 'unlocated:yes', 'us-facet:locationCountry=us'].sort());
  assert.equal(searchesOrFacets(calls).length, 0);
});

test('a back-dated repost (new id, dated before the bound) below the stop is left for the weekly full read', async () => {
  const rows = [...Array.from({ length: 5 }, () => usRow(0)), ...Array.from({ length: 100 }, () => usRow(6)),
    usRow(9, { title: 'Reposted Intern', intern: true }), ...Array.from({ length: 40 }, () => usRow(12))];
  const { ctx } = makeBoard(rows);
  const nightly = await workday.fetch(ENTRY, incr(ctx));
  assert.ok(!nightly.some((j) => j.title === 'Reposted Intern'));
  const { ctx: fullCtx, calls } = makeBoard(rows);
  const full = await workday.fetch(ENTRY, fullCtx);
  assert.ok(full.some((j) => j.title === 'Reposted Intern'), 'the full read (no ctx.workdayIncremental) finds it');
  assert.ok(searchesOrFacets(calls).length > 0, 'the full read runs the student plan');
  assert.equal(full.collection.status, 'complete');
});

test('a walk that cannot finish under the offset ceiling falls back to the full plan in the same read', async () => {
  const rows = Array.from({ length: 2100 }, (_, i) => usRow(i < 2050 ? 0 : 9, i % 100 === 0 ? { intern: true, title: 'Ops Intern' } : {}));
  const { ctx, calls } = makeBoard(rows);
  const jobs = await workday.fetch({ ...ENTRY, max_pages: 200 }, incr(ctx));
  assert.ok(searchesOrFacets(calls).length > 0, 'student plan ran');
  assert.ok(jobs.some((j) => j.title === 'Ops Intern'));
  assert.notEqual(jobs.keywordSearch?.mode, 'incremental');
});

test('a board read without keywords walks the whole board the same way', async () => {
  const rows = [...Array.from({ length: 22 }, () => usRow(0)), ...Array.from({ length: 200 }, () => usRow(7))];
  const { ctx, calls } = makeBoard(rows);
  const jobs = await workday.fetch({ name: 'Plain', careers_url: ENTRY.careers_url }, incr(ctx));
  assert.deepEqual(calls.map((c) => c.offset), [0, 20, 40, 60]);
  assert.equal(jobs.collection.status, 'early_stopped');
  assert.deepEqual(jobs.readPlan, { streams: [workdayStreamKey('', {})] });
});

test('a clamped list (Workday reports total 2000 for a bigger one) never ends the walk as complete: the full plan runs', async () => {
  const rows = Array.from({ length: 2100 }, (_, i) => usRow(0, i % 100 === 0 ? { intern: true, title: 'Ops Intern' } : {}));
  const { ctx, calls } = makeBoard(rows);
  const clamped = { ...ctx, fetchJson: async (url, opts) => { const r = await ctx.fetchJson(url, opts); if (r?.total > 2000) r.total = 2000; return r; } };
  const jobs = await workday.fetch({ ...ENTRY, max_pages: 200 }, incr(clamped));
  assert.ok(searchesOrFacets(calls).length > 0, 'student plan ran');
  assert.notEqual(jobs.keywordSearch?.mode, 'incremental');
});

test('a dated block after the undated rows marks the read plan (order:two-block), on a full read and on a walk', async () => {
  // Codex review 2026-12-04: two old pages before the 30+ block would end a walk before the second block.
  const rows = [...Array.from({ length: 40 }, () => usRow(10, { intern: true })), ...Array.from({ length: 25 }, () => usRow(null, { intern: true })),
    usRow(0, { intern: true, title: 'Fresh Intern' }), ...Array.from({ length: 60 }, () => usRow(15))];
  const { ctx } = makeBoard(rows);
  const full = await workday.fetch(ENTRY, ctx);
  assert.ok(full.readPlan.streams.includes(mod.WORKDAY_TWO_BLOCK_MARK), 'full read marks the list');
  assert.ok(full.some((j) => j.title === 'Fresh Intern'));
  const { ctx: c2 } = makeBoard([...Array.from({ length: 30 }, () => usRow(0)), ...Array.from({ length: 5 }, () => usRow(null)), usRow(0),
    ...Array.from({ length: 80 }, () => usRow(9))]);
  // One confirm page: page 0 (30 dated rows) could end a quiet night's walk before the undated block on page 1.
  const walked = await workday.fetch(ENTRY, incr(c2, 2, 1));
  assert.equal(walked.keywordSearch.mode, 'incremental');
  assert.ok(walked.readPlan.streams.includes(mod.WORKDAY_TWO_BLOCK_MARK), 'a walk that sees it marks the list too');
  const { ctx: c3 } = makeBoard([...Array.from({ length: 30 }, () => usRow(3)), ...Array.from({ length: 30 }, () => usRow(null))]);
  assert.ok(!(await workday.fetch(ENTRY, c3)).readPlan.streams.includes(mod.WORKDAY_TWO_BLOCK_MARK), 'an ordinary list is not marked');
});

test('a 4000-posting list is walked newest first and stops after its confirm pages (no full plan)', async () => {
  // PACS Group (pacs.wd108, 4626 postings), 2026-12-04: newest first by default; the whole-board size alone must not
  // send it to the keyword plan.
  const rows = [...Array.from({ length: 4000 }, (_, i) => usRow(i < 30 ? 0 : 9, i % 100 === 0 ? { intern: true, title: 'Ops Intern' } : {})),
    { age: 30, us: false, located: true }];
  const { ctx, calls } = makeBoard(rows);
  const jobs = await workday.fetch({ ...ENTRY, max_pages: 200 }, incr(ctx));
  const usWalk = calls.filter((c) => !c.searchText && c.appliedFacets?.[COUNTRY]?.length === 1 && !c.appliedFacets?.[STUDENT]);
  assert.deepEqual(usWalk.map((c) => c.offset), [0, 20, 40, 60]);
  assert.equal(searchesOrFacets(calls).length, 0, 'no keyword or student-facet query');
  assert.equal(jobs.keywordSearch.mode, 'incremental');
  assert.ok(!jobs.readPlan.streams.includes(mod.WORKDAY_WALK_TOO_LONG_MARK));
});

test('ctx.workdayIncremental.maxPostings caps the walk: a walk that passes it reads the full plan and marks order:walk-too-long', async () => {
  const rows = [...Array.from({ length: 700 }, () => usRow(0)), ...Array.from({ length: 300 }, () => usRow(9, { intern: true }))];
  const small = makeBoard(rows);
  const s = incr(small.ctx);
  const walked = await workday.fetch(ENTRY, { ...s, workdayIncremental: { ...s.workdayIncremental, maxPostings: 1000 } });
  assert.equal(walked.keywordSearch.mode, 'incremental');
  assert.ok(!walked.readPlan.streams.includes('order:walk-too-long'));
  const big = makeBoard(rows);
  const b = incr(big.ctx);
  const full = await workday.fetch(ENTRY, { ...b, workdayIncremental: { ...b.workdayIncremental, maxPostings: 600 } });
  const usWalk = big.calls.filter((c) => !c.searchText && c.appliedFacets?.[COUNTRY]?.length === 1 && !c.appliedFacets?.[STUDENT]);
  assert.ok(usWalk.length <= 30 + 1, `the walk stops at maxPostings (${usWalk.length} US pages)`);
  assert.notEqual(full.keywordSearch?.mode, 'incremental');
  assert.ok(searchesOrFacets(big.calls).length > 0, 'full plan ran');
  assert.equal(mod.WORKDAY_WALK_TOO_LONG_MARK, 'order:walk-too-long');
  assert.ok(full.readPlan.streams.includes('order:walk-too-long'));
  // A full read without ctx.workdayIncremental never carries the mark.
  const weekly = makeBoard(rows);
  assert.ok(!(await workday.fetch(ENTRY, weekly.ctx)).readPlan.streams.includes('order:walk-too-long'));
});

test('maxPostings counts rows, not pages: a walk that ends past it mid-page is marked too long (Codex review 2026-12-05)', async () => {
  const rows = [...Array.from({ length: 5 }, () => usRow(0)), ...Array.from({ length: 200 }, () => usRow(9, { intern: true })),
    { age: 30, us: false, located: true }];
  const { ctx, calls } = makeBoard(rows);
  const b = incr(ctx, 2, 1);
  const jobs = await workday.fetch(ENTRY, { ...b, workdayIncremental: { ...b.workdayIncremental, maxPostings: 21 } });
  assert.notEqual(jobs.keywordSearch?.mode, 'incremental');
  assert.ok(jobs.readPlan.streams.includes(mod.WORKDAY_WALK_TOO_LONG_MARK));
  assert.ok(searchesOrFacets(calls).length > 0);
  const ok = makeBoard(rows);
  const o = incr(ok.ctx, 2, 1);
  const walked = await workday.fetch(ENTRY, { ...o, workdayIncremental: { ...o.workdayIncremental, maxPostings: 40 } });
  assert.equal(walked.keywordSearch.mode, 'incremental', 'two pages = 40 rows fit a limit of 40');
});

// Read-plan marks of what the US filter discovery learns (unfiltered page 0 for the country facet, then a country
// probe for postings with no location): every read records them, and a nightly walk handed the stored plan
// (ctx.workdayIncremental.streams) walks the recorded US slice directly, saving both requests.
const US_MARK = `us-facet:${COUNTRY}=us`;
const isUnfiltered0 = (c) => !c.searchText && Object.keys(c.appliedFacets ?? {}).length === 0 && c.offset === 0;
const isProbe = (c) => !c.searchText && (c.appliedFacets?.[COUNTRY] ?? []).length > 1;
const withPlan = (ctx, streams, beforeDays = 2) => {
  const base = incr(ctx, beforeDays);
  return { ...base, workdayIncremental: { ...base.workdayIncremental, streams } };
};
const withPlanConfirm = (ctx, streams, confirmPages) => {
  const base = incr(ctx, 2, confirmPages);
  return { ...base, workdayIncremental: { ...base.workdayIncremental, streams } };
};
const caRows = (n, age = 9) => Array.from({ length: n }, () => ({ age, us: false, located: true }));

test('mark constants', () => {
  assert.equal(mod.WORKDAY_US_FACET_NONE_MARK, 'us-facet:none');
  assert.equal(mod.WORKDAY_UNLOCATED_YES_MARK, 'unlocated:yes');
  assert.equal(mod.WORKDAY_UNLOCATED_NO_MARK, 'unlocated:no');
  assert.equal(mod.workdayUsFacetMark(COUNTRY, 'us'), US_MARK);
});

test('recorded marks: the walk sends no unfiltered page 0 and no country probe, only the US walk pages', async () => {
  const rows = [...Array.from({ length: 22 }, () => usRow(0)), ...Array.from({ length: 200 }, () => usRow(7)), ...caRows(5)];
  const plain = makeBoard(rows);
  const before = await workday.fetch(ENTRY, incr(plain.ctx));
  assert.equal(before.keywordSearch.mode, 'incremental');
  assert.equal(plain.calls.length, 6, 'without marks: page 0, probe, 4 US pages');
  const cached = makeBoard(rows);
  const jobs = await workday.fetch(ENTRY, withPlan(cached.ctx, [usStream, US_MARK, 'unlocated:no']));
  assert.equal(jobs.keywordSearch.mode, 'incremental');
  assert.equal(jobs.collection.status, 'early_stopped');
  assert.equal(cached.calls.filter(isUnfiltered0).length, 0);
  assert.equal(cached.calls.filter(isProbe).length, 0);
  assert.deepEqual(cached.calls.map((c) => c.offset), [0, 20, 40, 60]);
  assert.ok(cached.calls.every((c) => c.appliedFacets?.[COUNTRY]?.join() === 'us'));
  assert.equal(jobs.length, 80);
  assert.deepEqual(jobs.readPlan.streams, [usStream, US_MARK, 'unlocated:no'].sort(), 'same marks re-emitted');
});

test('unlocated:no skips the unlocated walk; unlocated:yes runs it without the probe', async () => {
  const rows = [usRow(0), { age: 0, us: false, located: false, title: 'Remote analyst' }, ...caRows(3),
    ...Array.from({ length: 80 }, (_, i) => (i % 2 ? usRow(8) : { age: 8, us: false, located: false }))];
  const no = makeBoard(rows);
  const skipped = await workday.fetch(ENTRY, withPlan(no.ctx, [usStream, US_MARK, 'unlocated:no']));
  assert.ok(!skipped.some((j) => j.title === 'Remote analyst'));
  assert.ok(no.calls.every((c) => c.appliedFacets?.[COUNTRY]?.join() === 'us'), 'no unfiltered request at all');
  assert.deepEqual(skipped.readPlan.streams, [usStream, US_MARK, 'unlocated:no'].sort());
  const yes = makeBoard(rows);
  const walked = await workday.fetch(ENTRY, withPlan(yes.ctx, [usStream, US_MARK, 'unlocated:yes']));
  assert.ok(walked.some((j) => j.title === 'Remote analyst'));
  assert.equal(yes.calls.filter(isProbe).length, 0);
  assert.equal(yes.calls.filter(isUnfiltered0).length, 1, 'the unlocated walk reads its own page 0');
  assert.deepEqual(walked.readPlan.streams, [usStream, workdayStreamKey('', {}, 'unlocated'), US_MARK, 'unlocated:yes'].sort());
});

test('a stale recorded facet (value gone, total 0, or a 4xx) falls back to discovery in the same run and records fresh marks', async () => {
  const rows = [...Array.from({ length: 22 }, () => usRow(0)), ...Array.from({ length: 200 }, () => usRow(7)), ...caRows(5)];
  const stalePlan = [workdayStreamKey('', { [COUNTRY]: ['gone'] }), `us-facet:${COUNTRY}=gone`, 'unlocated:no'];
  // Value id no longer listed in the response's facets (the mock answers a non-US slice for it).
  const gone = makeBoard(rows);
  const a = await workday.fetch(ENTRY, withPlan(gone.ctx, stalePlan));
  assert.equal(a.keywordSearch.mode, 'incremental');
  assert.equal(gone.calls.filter(isUnfiltered0).length, 1, 'discovery reads page 0');
  assert.equal(gone.calls.filter(isProbe).length, 1, 'and probes');
  assert.deepEqual(a.readPlan.streams, [usStream, US_MARK, 'unlocated:no'].sort());
  assert.equal(a.length, 80);
  // A 400 for the recorded value.
  const bad = makeBoard(rows);
  const badCtx = { ...bad.ctx, fetchJson: async (url, opts) => {
    if (opts?.body && JSON.parse(opts.body).appliedFacets?.[COUNTRY]?.includes('gone')) { const err = new Error('HTTP 400'); err.status = 400; throw err; }
    return bad.ctx.fetchJson(url, opts);
  } };
  const b = await workday.fetch(ENTRY, withPlan(badCtx, stalePlan));
  assert.equal(b.keywordSearch.mode, 'incremental');
  assert.deepEqual(b.readPlan.streams, [usStream, US_MARK, 'unlocated:no'].sort());
  // Total 0 for the recorded value (still listed).
  const empty = makeBoard(rows);
  const emptyCtx = { ...empty.ctx, fetchJson: async (url, opts) => {
    const r = await empty.ctx.fetchJson(url, opts);
    if (opts?.body && JSON.parse(opts.body).appliedFacets?.[COUNTRY]?.join() === 'us' && empty.calls.length === 1) { r.total = 0; r.jobPostings = []; }
    return r;
  } };
  const c = await workday.fetch(ENTRY, withPlan(emptyCtx, [usStream, US_MARK, 'unlocated:no']));
  assert.equal(c.keywordSearch.mode, 'incremental');
  assert.equal(empty.calls.filter(isUnfiltered0).length, 1, 'total 0 sends the read to discovery');
  assert.equal(c.length, 80);
});

test('a walk without marks records them; a board without a US facet records us-facet:none', async () => {
  const rows = [usRow(0), { age: 0, us: false, located: false }, ...caRows(3), ...Array.from({ length: 60 }, () => usRow(8))];
  const { ctx } = makeBoard(rows);
  const jobs = await workday.fetch(ENTRY, incr(ctx));
  assert.equal(jobs.keywordSearch.mode, 'incremental');
  assert.ok(jobs.readPlan.streams.includes(US_MARK));
  assert.ok(jobs.readPlan.streams.includes('unlocated:yes'));
  const clean = makeBoard([usRow(0), ...caRows(3), ...Array.from({ length: 60 }, () => usRow(8))]);
  const walked = await workday.fetch(ENTRY, incr(clean.ctx));
  assert.ok(walked.readPlan.streams.includes('unlocated:no'));
  const flat = makeBoard(Array.from({ length: 60 }, (_, i) => usRow(i < 5 ? 0 : 8)));
  const flatCtx = { ...flat.ctx, fetchJson: async (url, opts) => { const r = await flat.ctx.fetchJson(url, opts); if (r?.facets) r.facets = r.facets.filter((f) => f.facetParameter !== COUNTRY); return r; } };
  const whole = await workday.fetch(ENTRY, incr(flatCtx));
  assert.deepEqual(whole.readPlan.streams, [workdayStreamKey('', {}), mod.WORKDAY_US_FACET_NONE_MARK].sort());
  // A recorded us-facet:none goes through discovery (page 0 is the walk's own page 0: nothing to save).
  const again = makeBoard(Array.from({ length: 60 }, (_, i) => usRow(i < 5 ? 0 : 8)));
  const againCtx = { ...again.ctx, fetchJson: async (url, opts) => { const r = await again.ctx.fetchJson(url, opts); if (r?.facets) r.facets = r.facets.filter((f) => f.facetParameter !== COUNTRY); return r; } };
  const second = await workday.fetch(ENTRY, withPlan(againCtx, whole.readPlan.streams));
  assert.deepEqual(second.readPlan.streams, whole.readPlan.streams);
  assert.deepEqual(again.calls.map((c) => c.offset), [0, 20, 40]);
});

test('the full read records the marks', async () => {
  const rows = [usRow(0, { intern: true }), { age: 0, us: false, located: false }, ...caRows(3), ...Array.from({ length: 30 }, () => usRow(8))];
  const { ctx } = makeBoard(rows);
  const full = await workday.fetch(ENTRY, ctx);
  assert.equal(full.collection.status, 'complete');
  assert.ok(full.readPlan.streams.includes(US_MARK));
  assert.ok(full.readPlan.streams.includes('unlocated:yes'));
  const clean = makeBoard([usRow(0, { intern: true }), ...caRows(3), ...Array.from({ length: 30 }, () => usRow(8))]);
  const fullClean = await workday.fetch(ENTRY, clean.ctx);
  assert.ok(fullClean.readPlan.streams.includes('unlocated:no'));
  // A walk that passes maxPostings falls back to the full plan: discovery runs there and records the marks too.
  const big = makeBoard([...Array.from({ length: 700 }, () => usRow(0)), ...Array.from({ length: 300 }, () => usRow(9, { intern: true }))]);
  const b = withPlan(big.ctx, [usStream, US_MARK, 'unlocated:no']);
  const fell = await workday.fetch(ENTRY, { ...b, workdayIncremental: { ...b.workdayIncremental, maxPostings: 600 } });
  assert.notEqual(fell.keywordSearch?.mode, 'incremental');
  assert.ok(fell.readPlan.streams.includes(mod.WORKDAY_WALK_TOO_LONG_MARK));
  assert.ok(fell.readPlan.streams.includes(US_MARK));
});

// order:two-block scope (live diagnosis 2026-12-05: 92 lists marked after one walk night). A list counts as two-block
// only when a walk could stop before its undated block: the first undated row of the stream sits on a page index of at
// least confirmPages (a walk stops only after confirmPages old pages in a row, all dated).
const TWO_BLOCK = 'order:two-block';
const stored = (ctx, streams, confirmPages = 1) => ({ ...ctx, workdayStoredPlan: { streams, confirmPages } });

test('two-block scope: an undated row on page 0 (Aptiv) never marks the list, on a walk or a full read', async () => {
  const rows = [...Array.from({ length: 5 }, () => usRow(0)), ...Array.from({ length: 3 }, () => usRow(null)),
    ...Array.from({ length: 12 }, () => usRow(1)), ...Array.from({ length: 80 }, () => usRow(9))];
  const walk = makeBoard(rows);
  const walked = await workday.fetch(ENTRY, incr(walk.ctx, 2, 1));
  assert.equal(walked.keywordSearch.mode, 'incremental');
  assert.ok(!walked.readPlan.streams.includes(TWO_BLOCK), 'walk: no mark');
  const full = makeBoard(rows);
  const read = await workday.fetch({ ...ENTRY, keywords: [] }, stored(full.ctx, [usStream], 1));
  assert.ok(!read.readPlan.streams.includes(TWO_BLOCK), 'full read: no mark');
});

test('two-block scope: page 0 fully dated (Bank of America, 31 dated rows), then undated, then dated marks the list with confirmPages 1', async () => {
  const rows = [...Array.from({ length: 31 }, () => usRow(0)), ...Array.from({ length: 10 }, () => usRow(null)),
    ...Array.from({ length: 5 }, () => usRow(0)), ...Array.from({ length: 80 }, () => usRow(9))];
  const walk = makeBoard(rows);
  const walked = await workday.fetch(ENTRY, incr(walk.ctx, 2, 1));
  assert.equal(walked.keywordSearch.mode, 'incremental');
  assert.ok(walked.readPlan.streams.includes(TWO_BLOCK), 'walk with confirmPages 1: marked');
  const full = makeBoard(rows);
  assert.ok((await workday.fetch({ ...ENTRY, keywords: [] }, stored(full.ctx, [usStream], 1))).readPlan.streams.includes(TWO_BLOCK), 'full read: marked');
  // With two confirm pages the walk needs pages 0 and 1 old; page 1 holds the undated rows, so it never stops before them.
  const walk2 = makeBoard(rows);
  assert.ok(!(await workday.fetch(ENTRY, incr(walk2.ctx, 2, 2))).readPlan.streams.includes(TWO_BLOCK), 'walk with confirmPages 2: no mark');
  const full2 = makeBoard(rows);
  assert.ok(!(await workday.fetch({ ...ENTRY, keywords: [] }, stored(full2.ctx, [usStream], 2))).readPlan.streams.includes(TWO_BLOCK), 'full read with confirmPages 2: no mark');
});

test('two-block scope: the unlocated walk over the unfiltered board follows the same rule', async () => {
  // The US slice is dated throughout; only the unfiltered board (walked for postings with no location) has undated rows.
  const board = (undatedAt) => {
    const rows = [];
    for (let i = 0; i < 20; i++) rows.push(i % 2 ? usRow(0) : { age: 0, us: false, located: false });
    const undated = Array.from({ length: 20 }, () => ({ age: null, us: false, located: true }));
    rows.splice(undatedAt, 0, ...undated);
    for (let i = 0; i < 20; i++) rows.push(i % 2 ? usRow(0) : { age: 0, us: false, located: false });
    for (let i = 0; i < 80; i++) rows.push(i % 2 ? usRow(9) : { age: 9, us: false, located: false });
    return makeBoard(rows);
  };
  const plan = [usStream, workdayStreamKey('', {}, 'unlocated'), US_MARK, 'unlocated:yes'];
  const onPage1 = board(20);
  const marked = await workday.fetch(ENTRY, withPlanConfirm(onPage1.ctx, plan, 1));
  assert.equal(marked.keywordSearch.mode, 'incremental');
  assert.ok(marked.readPlan.streams.includes(TWO_BLOCK), 'undated block on page 1 of the unfiltered board: marked');
  const onPage0 = board(5);
  const clean = await workday.fetch(ENTRY, withPlanConfirm(onPage0.ctx, plan, 1));
  assert.equal(clean.keywordSearch.mode, 'incremental');
  assert.ok(!clean.readPlan.streams.includes(TWO_BLOCK), 'undated rows on page 0 of the unfiltered board: no mark');
});

test('two-block scope: a full read that re-checks no stream carries a received mark forward; one that re-checks it drops it', async () => {
  // A large board read through its keyword queries only (no facet, no postings without a location): no stream
  // without search text is read, so the order is not checked and the stored mark stays.
  const big = [usRow(0, { title: 'Data Intern' }), ...Array.from({ length: 400 }, () => usRow(9))];
  const keywordOnly = { ...ENTRY, facet: false };
  const plan = [usStream, US_MARK, 'unlocated:no', TWO_BLOCK];
  const a = makeBoard(big);
  const kept = await workday.fetch(keywordOnly, stored(a.ctx, plan));
  assert.equal(kept.keywordSearch.mode, 'keywords');
  assert.equal(a.calls.filter((c) => !c.searchText && c.offset > 0).length, 0, 'no stream without search text was paged');
  assert.ok(kept.readPlan.streams.includes(TWO_BLOCK), 'mark carried forward');
  const b = makeBoard(big);
  assert.ok(!(await workday.fetch(keywordOnly, stored(b.ctx, plan.filter((s) => s !== TWO_BLOCK)))).readPlan.streams.includes(TWO_BLOCK), 'no mark received, none added');
  // A small board read whole checks the US slice to its end; dated throughout, the mark is dropped.
  const c = makeBoard(Array.from({ length: 30 }, () => usRow(3)));
  assert.ok(!(await workday.fetch(ENTRY, stored(c.ctx, plan))).readPlan.streams.includes(TWO_BLOCK), 'stream re-checked and clean: mark dropped');
  // A stored plan that lists no stream without search text says nothing about where the mark came from: kept.
  const d = makeBoard(Array.from({ length: 30 }, () => usRow(3)));
  const keywordPlan = [workdayStreamKey('intern', { [COUNTRY]: ['us'] }), US_MARK, 'unlocated:no', TWO_BLOCK];
  assert.ok((await workday.fetch(ENTRY, stored(d.ctx, keywordPlan))).readPlan.streams.includes(TWO_BLOCK), 'no planned stream to re-check: mark kept');
});
