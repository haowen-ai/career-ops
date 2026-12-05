// tests/providers/workday-us-facet.test.mjs — every query on a Workday board
// that has a "United States" country value carries that country filter
// (user ruling 2026-12-04: US + intern, no per-state filter).
// No network — ctx.fetchJson is an in-memory stub keyed on the POST body.
//
// Run:  node --test tests/providers/workday-us-facet.test.mjs

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const mod = await import(pathToFileURL(join(ROOT, 'providers/workday.mjs')).href);
const workday = mod.default;
const { chooseUsCountryFacet, fullReadIsCheaper, workdayRequestStats } = mod;

const ENTRY = { name: 'Acme', careers_url: 'https://acme.wd1.myworkdayjobs.com/acme' };
const PAGE = 20;
const SF_PARAM = 'CF_-_REC_-_LRV_-_Job_Posting_Anchor_-_Country_from_Job_Posting_Location_Extended';
const US_ID = 'bc33aa3152ec42d4995f4791a106ed09';
const US = `${SF_PARAM}=${US_ID}`;
// The probe that counts postings carrying any country (every value of the country facet, ORed).
const SF_ALL = `|${SF_PARAM}=ca1,${US_ID},in1`;

// Salesforce-shaped facets (live 2026-12-04): a custom country facet plus a job-type facet.
const SF_FACETS = [
  { facetParameter: 'workerSubType', descriptor: 'Job Type', values: [
    { descriptor: 'Full time', id: 'ft', count: 1500 },
    { descriptor: 'Intern', id: 'int1', count: 46 },
  ] },
  { facetParameter: SF_PARAM, descriptor: 'Country', values: [
    { descriptor: 'Canada', id: 'ca1', count: 80 },
    { descriptor: 'United States of America', id: US_ID, count: 576 },
    { descriptor: 'India', id: 'in1', count: 400 },
  ] },
];

// Baker Hughes-shaped facets: locationMainGroup → "Country" whose children are cities, and "State/Province".
const BH_FACETS = [
  { facetParameter: 'locationMainGroup', values: [
    { facetParameter: 'locationHierarchy1', descriptor: 'Country', values: [
      { descriptor: 'Houston', id: 'h1', count: 120 },
      { descriptor: 'Florence', id: 'f1', count: 60 },
    ] },
    { facetParameter: 'locationHierarchy2', descriptor: 'State/Province', values: [
      { descriptor: 'Texas', id: 'tx', count: 150 },
    ] },
  ] },
];

// `noLoc(i)` marks rows that list no location at all (no locationsText, no place in the path).
const postings = (tag, offset, n = 20, noLoc = () => false) => Array.from({ length: n }, (_, i) => (noLoc(offset + i) ? {
  title: `${tag} job ${offset + i}`,
  externalPath: `/job/${tag}-${offset + i}_R${tag.toUpperCase()}${String(offset + i).padStart(4, '0')}`,
  postedOn: 'Posted Today',
} : {
  title: `${tag} job ${offset + i}`,
  externalPath: `/job/city/${tag}-${offset + i}_R${tag.toUpperCase()}${String(offset + i).padStart(4, '0')}`,
  locationsText: 'San Francisco, CA',
  postedOn: 'Posted Today',
}));

/** Stub CXS: `boards` maps `searchText|param=ids&…` (sorted) → { total, n, facets?, tag? }. */
function makeCtx(boards) {
  const calls = [];
  const ctx = {
    transport: 'http',
    workdayGate: null,
    fetchText: async () => { throw new Error('fetchText should not be called'); },
    sleep: async () => {},
    includeUndated: true,
    fetchJson: async (_url, opts) => {
      const body = JSON.parse(opts.body);
      calls.push(body);
      const facetKey = Object.entries(body.appliedFacets || {}).map(([k, v]) => `${k}=${v}`).sort().join('&');
      const key = facetKey ? `${body.searchText}|${facetKey}` : body.searchText;
      const b = boards[key];
      if (!b) throw new Error(`unexpected query ${key}`);
      const remain = Math.max(0, Math.min(PAGE, b.n - body.offset));
      const res = { facets: b.facets || [], jobPostings: postings(b.tag ?? (body.searchText || 'all'), body.offset, remain, b.noLoc) };
      if (b.total !== undefined) res.total = b.total;
      return res;
    },
  };
  return { ctx, calls };
}
const keyOf = (c) => {
  const f = Object.entries(c.appliedFacets || {}).map(([k, v]) => `${k}=${v}`).sort().join('&');
  return [f ? `${c.searchText}|${f}` : c.searchText, c.offset];
};
const quiet = async (fn) => {
  const orig = console.error;
  console.error = () => {};
  try { return await fn(); } finally { console.error = orig; }
};
const savedEnv = process.env.CAREER_OPS_WORKDAY_US_FACET;
afterEach(() => {
  if (savedEnv === undefined) delete process.env.CAREER_OPS_WORKDAY_US_FACET;
  else process.env.CAREER_OPS_WORKDAY_US_FACET = savedEnv;
});

test('chooseUsCountryFacet: finds the US value of a custom country facet, with its count', () => {
  assert.deepEqual(chooseUsCountryFacet(SF_FACETS), {
    facetParameter: SF_PARAM, id: US_ID, descriptor: 'United States of America', count: 576,
  });
});

test('chooseUsCountryFacet: nested country values use their own facetParameter; USA / US / United States match', () => {
  for (const name of ['United States', 'USA', 'US', 'united states of america']) {
    const facets = [{ facetParameter: 'locationMainGroup', values: [
      { facetParameter: 'locationCountry', descriptor: 'Country', values: [
        { descriptor: 'Mexico', id: 'mx', count: 5 },
        { descriptor: name, id: 'us', count: 50 },
      ] },
    ] }];
    assert.deepEqual(chooseUsCountryFacet(facets), { facetParameter: 'locationCountry', id: 'us', descriptor: name, count: 50 });
  }
});

test('chooseUsCountryFacet: none on boards with only cities/states, non-country facets, or no id', () => {
  assert.equal(chooseUsCountryFacet(BH_FACETS), null);
  assert.equal(chooseUsCountryFacet([]), null);
  assert.equal(chooseUsCountryFacet(undefined), null);
  // A "United States" location (one site) is not the country filter.
  assert.equal(chooseUsCountryFacet([{ facetParameter: 'locations', descriptor: 'Locations', values: [
    { descriptor: 'United States', id: 'loc-us', count: 3 },
  ] }]), null);
  // "United States Virgin Islands" / "US Remote" are not the US value.
  assert.equal(chooseUsCountryFacet([{ facetParameter: 'locationCountry', descriptor: 'Country', values: [
    { descriptor: 'United States Virgin Islands', id: 'vi', count: 1 },
    { descriptor: 'US Remote', id: 'r', count: 9 },
  ] }]), null);
  assert.equal(chooseUsCountryFacet([{ facetParameter: 'locationCountry', values: [{ descriptor: 'United States' }] }]), null);
  // A value with count 0 is not usable.
  assert.equal(chooseUsCountryFacet([{ facetParameter: 'locationCountry', values: [{ descriptor: 'United States', id: 'u', count: 0 }] }]), null);
});

test('fullReadIsCheaper: without the page in hand the whole read costs every page', () => {
  // 41 postings → 3 pages; with page 0 in hand 2 more ≤ 2 queries; without it 3 > 2.
  assert.equal(fullReadIsCheaper(41, 2), true);
  assert.equal(fullReadIsCheaper(41, 2, { pageInHand: false }), false);
  assert.equal(fullReadIsCheaper(41, 3, { pageInHand: false }), true);
  // An empty filtered board still costs one request.
  assert.equal(fullReadIsCheaper(0, 1, { pageInHand: false }), true);
});

test('student facet query also carries the US filter; US count drives the board size', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 1546, n: 1546, facets: SF_FACETS },
    [SF_ALL]: { total: 1546, n: 0 },
    [`|${US}&workerSubType=int1`]: { total: 30, n: 30, tag: 'usint' },
    [`intern|${US}`]: { total: 2, n: 2, tag: 'usintern' },
  });
  const before = workdayRequestStats().usFacetBoards;
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx);
  // Both first pages are read up front (to weigh a whole read), then the rest is paged.
  assert.deepEqual(calls.map(keyOf), [['', 0], [SF_ALL, 0], [`|${US}&workerSubType=int1`, 0], [`intern|${US}`, 0], [`|${US}&workerSubType=int1`, 20]]);
  assert.equal(jobs.length, 32);
  assert.equal(jobs.keywordSearch.mode, 'facet');
  assert.equal(jobs.keywordSearch.boardTotal, 576);
  assert.deepEqual(jobs.usFacet, { name: SF_PARAM, value: 'United States of America', count: 576, unlocatedOnBoard: 0, unlocatedFound: 0 });
  assert.equal(workdayRequestStats().usFacetBoards - before, 1);
});

test('keyword term queries carry the US filter', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 1546, n: 1546, facets: SF_FACETS },
    [SF_ALL]: { total: 1546, n: 0 },
    [`intern|${US}`]: { total: 25, n: 25, tag: 'intern' },
    [`student|${US}`]: { total: 3, n: 3, tag: 'student' },
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern', 'student'], keyword_min_total: 0, facet: false }, ctx);
  // Both terms' first pages are read up front (the board is small enough to weigh a whole read), then paged.
  assert.deepEqual(calls.map(keyOf), [['', 0], [SF_ALL, 0], [`intern|${US}`, 0], [`student|${US}`, 0], [`intern|${US}`, 20]]);
  assert.equal(jobs.length, 28);
  assert.equal(jobs.keywordSearch.mode, 'keywords');
  assert.equal(jobs.keywordSearch.boardTotal, 576);
  assert.deepEqual(jobs.usFacet, { name: SF_PARAM, value: 'United States of America', count: 576, unlocatedOnBoard: 0, unlocatedFound: 0 });
});

test('small US slice → whole US board read (page 0 not reused), early terms prefetched with the filter', async () => {
  const facets = [{ facetParameter: 'locationCountry', descriptor: 'Country', values: [
    { descriptor: 'United States', id: 'us', count: 30 },
    { descriptor: 'Germany', id: 'de', count: 900 },
  ] }];
  const { ctx, calls } = makeCtx({
    '': { total: 930, n: 930, facets },
    '|locationCountry=us,de': { total: 930, n: 0 },
    '|locationCountry=us': { total: 30, n: 30, tag: 'us' },
  });
  // 2 US pages ≤ 2 term queries → the US board is read whole.
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern', 'student'], keyword_min_total: 0, facet: false }, ctx);
  assert.deepEqual(calls.map(keyOf), [['', 0], ['|locationCountry=us,de', 0], ['|locationCountry=us', 0], ['|locationCountry=us', 20]]);
  assert.equal(jobs.length, 30);
  assert.deepEqual(jobs.usFacet, { name: 'locationCountry', value: 'United States', count: 30, unlocatedOnBoard: 0, unlocatedFound: 0 });
  assert.equal(jobs.collectionStatus ?? jobs.collection?.status ?? 'complete', 'complete');
});

test('broad term: prefetch uses the US filter and switches to the whole US board', async () => {
  const facets = [{ facetParameter: 'locationCountry', descriptor: 'Country', values: [
    { descriptor: 'United States', id: 'us', count: 100 },
    { descriptor: 'Germany', id: 'de', count: 900 },
  ] }];
  const { ctx, calls } = makeCtx({
    '': { total: 1000, n: 1000, facets },
    '|locationCountry=us,de': { total: 1000, n: 0 },
    'intern|locationCountry=us': { total: 100, n: 100, tag: 'intern' },
    '|locationCountry=us': { total: 100, n: 100, tag: 'us' },
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern', 'student'], keyword_min_total: 0, facet: false }, ctx);
  // intern costs 4 more pages + 1 unprobed term ≥ 5 US pages → whole US board.
  assert.deepEqual(calls.map(keyOf).slice(0, 3), [['', 0], ['|locationCountry=us,de', 0], ['intern|locationCountry=us', 0]]);
  assert.ok(calls.slice(2).every((c) => c.appliedFacets.locationCountry?.length === 1 && c.appliedFacets.locationCountry[0] === 'us'));
  assert.equal(calls.length, 3 + 5);
  assert.equal(jobs.length, 100);
  assert.equal(jobs.broadTerm, 'intern');
});

test('no US value (Baker Hughes shape) → requests exactly as before, no usFacet marker', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 3000, n: 3000, facets: BH_FACETS },
    intern: { total: 25, n: 25, tag: 'intern' },
  });
  const before = workdayRequestStats().usFacetBoards;
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx);
  assert.deepEqual(calls.map(keyOf), [['', 0], ['intern', 0], ['intern', 20]]);
  assert.equal(jobs.length, 25);
  assert.equal(jobs.usFacet, undefined);
  assert.equal(jobs.keywordSearch.usFacet, undefined);
  assert.equal(workdayRequestStats().usFacetBoards - before, 0);
});

test('us_facet: false on the entry → no country filter', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 1546, n: 1546, facets: SF_FACETS },
    '|workerSubType=int1': { total: 5, n: 5, tag: 'int' },
    intern: { total: 1, n: 1, tag: 'kw' },
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0, us_facet: false }, ctx);
  assert.deepEqual(calls.map(keyOf), [['', 0], ['|workerSubType=int1', 0], ['intern', 0]]);
  assert.equal(jobs.usFacet, undefined);
});

test('CAREER_OPS_WORKDAY_US_FACET=off → no country filter anywhere', async () => {
  process.env.CAREER_OPS_WORKDAY_US_FACET = 'off';
  const { ctx, calls } = makeCtx({
    '': { total: 1546, n: 1546, facets: SF_FACETS },
    '|workerSubType=int1': { total: 5, n: 5, tag: 'int' },
    intern: { total: 1, n: 1, tag: 'kw' },
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx);
  assert.deepEqual(calls.map(keyOf), [['', 0], ['|workerSubType=int1', 0], ['intern', 0]]);
  assert.equal(jobs.usFacet, undefined);
});

test('student facet empty under the US filter → keyword fallback keeps the US filter', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 1546, n: 1546, facets: SF_FACETS },
    [SF_ALL]: { total: 1546, n: 0 },
    [`|${US}&workerSubType=int1`]: { total: 0, n: 0 },
    [`intern|${US}`]: { total: 2, n: 2, tag: 'intern' },
  });
  const jobs = await quiet(() => workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx));
  // The first term already ran beside the facet; the fallback adds only the other terms (none here).
  assert.deepEqual(calls.map(keyOf), [['', 0], [SF_ALL, 0], [`|${US}&workerSubType=int1`, 0], [`intern|${US}`, 0]]);
  assert.equal(jobs.length, 2);
  assert.equal(jobs.keywordSearch.mode, 'keywords');
});

test('no keywords (full-board entry) → unchanged: no country filter', async () => {
  const { ctx, calls } = makeCtx({ '': { total: 25, n: 25, facets: SF_FACETS } });
  const jobs = await workday.fetch({ ...ENTRY, keywords: false }, ctx);
  assert.deepEqual(calls.map(keyOf), [['', 0], ['', 20]]);
  assert.equal(jobs.usFacet, undefined);
});

// ── postings that list no location: the country filter cannot see them (2026-12-04 validation: AutoNation,
// ABB, Aptiv, Qiagen intern rows with no location, found by the unfiltered read, lost by the US read) ──

test('board with unlocated postings: the student query runs once more unfiltered, keeping only unlocated rows', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 1546, n: 1546, facets: SF_FACETS },
    [SF_ALL]: { total: 1540, n: 0 }, // 6 postings carry no country
    [`|${US}&workerSubType=int1`]: { total: 3, n: 3, tag: 'usint' },
    [`intern|${US}`]: { total: 0, n: 0 },
    // Unfiltered: 25 intern postings, the ones at 2 and 21 list no location; the rest are abroad or already found.
    '|workerSubType=int1': { total: 25, n: 25, tag: 'allint', noLoc: (i) => i === 2 || i === 21 },
    intern: { total: 1, n: 1, tag: 'allkw', noLoc: () => true },
  });
  const before = workdayRequestStats();
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx);
  assert.deepEqual(calls.map(keyOf), [
    ['', 0], [SF_ALL, 0], [`|${US}&workerSubType=int1`, 0], [`intern|${US}`, 0],
    ['|workerSubType=int1', 0], ['intern', 0], ['|workerSubType=int1', 20],
  ]);
  assert.deepEqual(jobs.map((j) => j.title), ['usint job 0', 'usint job 1', 'usint job 2', 'allint job 2', 'allint job 21', 'allkw job 0']);
  assert.deepEqual(jobs.usFacet, { name: SF_PARAM, value: 'United States of America', count: 576, unlocatedOnBoard: 6, unlocatedFound: 3 });
  // The read plan names the unlocated pass apart: it keeps only rows with no location, so its known ids never stand
  // for the same query read in full (a later read of that query must not stop on them).
  const { workdayStreamKey } = mod;
  assert.deepEqual(jobs.readPlan.streams, [
    workdayStreamKey('', { [SF_PARAM]: [US_ID], workerSubType: ['int1'] }), workdayStreamKey('', { workerSubType: ['int1'] }, 'unlocated'),
    workdayStreamKey('intern', { [SF_PARAM]: [US_ID] }), workdayStreamKey('intern', {}, 'unlocated'),
    'unlocated:yes', mod.workdayUsFacetMark(SF_PARAM, US_ID),
  ].sort());
  assert.notEqual(workdayStreamKey('', { workerSubType: ['int1'] }, 'unlocated'), workdayStreamKey('', { workerSubType: ['int1'] }));
  const after = workdayRequestStats();
  assert.equal(after.unlocatedBoards - before.unlocatedBoards, 1);
  assert.equal(after.unlocatedFound - before.unlocatedFound, 3);
});

test('keyword board with unlocated postings: every term runs once more unfiltered', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 1546, n: 1546, facets: SF_FACETS },
    [SF_ALL]: { total: 1545, n: 0 },
    [`intern|${US}`]: { total: 1, n: 1, tag: 'intern' },
    [`student|${US}`]: { total: 1, n: 1, tag: 'student' },
    intern: { total: 2, n: 2, tag: 'allintern', noLoc: (i) => i === 1 },
    student: { total: 1, n: 1, tag: 'allstudent' },
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern', 'student'], keyword_min_total: 0, facet: false }, ctx);
  assert.deepEqual(calls.map(keyOf).slice(-2), [['intern', 0], ['student', 0]]);
  assert.deepEqual(jobs.map((j) => j.title), ['intern job 0', 'student job 0', 'allintern job 1']);
});

test('whole US board read + unlocated postings: the student query runs unfiltered for the unlocated rows', async () => {
  const facets = [
    { facetParameter: 'workerSubType', descriptor: 'Job Type', values: [{ descriptor: 'Intern', id: 'i', count: 5 }] },
    { facetParameter: 'locationCountry', descriptor: 'Country', values: [
      { descriptor: 'United States', id: 'us', count: 10 }, { descriptor: 'Germany', id: 'de', count: 900 },
    ] },
  ];
  const { ctx, calls } = makeCtx({
    '': { total: 911, n: 911, facets },
    '|locationCountry=de,us': { total: 910, n: 0 },
    '|locationCountry=us,de': { total: 910, n: 0 },
    '|locationCountry=us': { total: 10, n: 10, tag: 'us' },
    '|workerSubType=i': { total: 5, n: 5, tag: 'int', noLoc: (i) => i === 4 },
    intern: { total: 0, n: 0 },
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx);
  assert.deepEqual(calls.map(keyOf).slice(-2), [['|workerSubType=i', 0], ['intern', 0]]);
  assert.equal(jobs.length, 11);
  assert.equal(jobs.at(-1).title, 'int job 4');
});

test('probe without a usable total → treated as having unlocated postings (never a silent loss)', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 1546, n: 1546, facets: SF_FACETS },
    [SF_ALL]: { n: 0 },
    [`|${US}&workerSubType=int1`]: { total: 1, n: 1, tag: 'usint' },
    [`intern|${US}`]: { total: 0, n: 0 },
    '|workerSubType=int1': { total: 1, n: 1, tag: 'allint', noLoc: () => true },
    intern: { total: 0, n: 0 },
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx);
  assert.deepEqual(calls.map(keyOf).slice(-2), [['|workerSubType=int1', 0], ['intern', 0]]);
  assert.equal(jobs.length, 2);
});

test('a failed probe or unlocated pass marks the read incomplete instead of reporting it whole', async () => {
  const { ctx } = makeCtx({
    '': { total: 1546, n: 1546, facets: SF_FACETS },
    [SF_ALL]: { total: 1540, n: 0 },
    [`|${US}&workerSubType=int1`]: { total: 1, n: 1, tag: 'usint' },
    [`intern|${US}`]: { total: 0, n: 0 },
    // '|workerSubType=int1' missing → the stub throws
  });
  const jobs = await quiet(() => workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx));
  assert.equal(jobs.length, 1);
  assert.ok(jobs.workdayTruncated, 'cut-short signal set');
  assert.equal(jobs.collection, undefined);
});

// ── cost bounds (2026-12-04 validation: the first term beside the facet and the unfiltered unlocated pass doubled
// the requests on boards where "intern" also matches "internal"/"international"). Both bounds are lossless: the
// whole board holds every posting the queries would find, and is read only when it costs no more. ──

test('facet board: facet + first term pages ≥ the whole US board → the whole US board is read instead', async () => {
  const facets = [
    { facetParameter: 'workerSubType', descriptor: 'Job Type', values: [{ descriptor: 'Intern', id: 'i', count: 30 }] },
    { facetParameter: 'locationCountry', descriptor: 'Country', values: [
      { descriptor: 'United States', id: 'us', count: 100 }, { descriptor: 'Germany', id: 'de', count: 900 },
    ] },
  ];
  const { ctx, calls } = makeCtx({
    '': { total: 1000, n: 1000, facets },
    '|locationCountry=us,de': { total: 1000, n: 0 },
    '|locationCountry=us&workerSubType=i': { total: 30, n: 30, tag: 'int' },
    'intern|locationCountry=us': { total: 90, n: 90, tag: 'intern' },
    '|locationCountry=us': { total: 100, n: 100, tag: 'us' },
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx);
  // facet 1 more page + intern 4 more pages = 5 ≥ 5 US pages → whole US board, nothing else.
  assert.deepEqual(calls.map(keyOf), [
    ['', 0], ['|locationCountry=us,de', 0], ['|locationCountry=us&workerSubType=i', 0], ['intern|locationCountry=us', 0],
    ['|locationCountry=us', 0], ['|locationCountry=us', 20], ['|locationCountry=us', 40], ['|locationCountry=us', 60], ['|locationCountry=us', 80],
  ]);
  assert.equal(jobs.length, 100);
});

test('facet board: cheap facet + term → their first pages are reused, not read twice', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 1546, n: 1546, facets: SF_FACETS },
    [SF_ALL]: { total: 1546, n: 0 },
    [`|${US}&workerSubType=int1`]: { total: 30, n: 30, tag: 'usint' },
    [`intern|${US}`]: { total: 25, n: 25, tag: 'usintern' },
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx);
  assert.deepEqual(calls.map(keyOf), [['', 0], [SF_ALL, 0], [`|${US}&workerSubType=int1`, 0], [`intern|${US}`, 0],
    [`|${US}&workerSubType=int1`, 20], [`intern|${US}`, 20]]);
  assert.equal(jobs.length, 55);
});

test('unlocated pass: unfiltered queries costing ≥ the rest of the whole board → whole board read, unlocated rows kept', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 100, n: 100, facets: [
      { facetParameter: 'workerSubType', descriptor: 'Job Type', values: [{ descriptor: 'Full time', id: 'ft', count: 90 }, { descriptor: 'Intern', id: 'int1', count: 10 }] },
      { ...SF_FACETS[1], values: [{ descriptor: 'Canada', id: 'ca1', count: 28 }, { descriptor: 'United States of America', id: US_ID, count: 70 }, { descriptor: 'India', id: 'in1', count: 0 }] },
    ], noLoc: (i) => i === 5 || i === 77 },
    [SF_ALL]: { total: 98, n: 0 },
    [`|${US}&workerSubType=int1`]: { total: 3, n: 3, tag: 'usint' },
    [`intern|${US}`]: { total: 0, n: 0 },
    '|workerSubType=int1': { total: 30, n: 30, tag: 'allint' },
    intern: { total: 80, n: 80, tag: 'allintern' },
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx);
  // Unfiltered facet 1 more page + intern 3 more = 4 ≥ 4 more board pages (page 0 in hand) → the board is read whole.
  assert.deepEqual(calls.map(keyOf).slice(4), [['|workerSubType=int1', 0], ['intern', 0], ['', 20], ['', 40], ['', 60], ['', 80]]);
  assert.deepEqual(jobs.map((j) => j.title), ['usint job 0', 'usint job 1', 'usint job 2', 'all job 5', 'all job 77']);
  assert.equal(jobs.usFacet.unlocatedFound, 2);
});

// ── extra queries are bounded (2026-12-04 full run: the first term beside the facet and the unfiltered unlocated
// pass took requests from 6,488 to 18,844; "intern" matches "internal" / "international" in descriptions, so on
// big boards it reads thousands of postings to find a handful). Every untagged intern the validation found sat
// under a term costing ≤ 9 pages; a term costing more than EXTRA_QUERY_MAX_PAGES more pages is left out. ──

test('facet board: a first term costing more than the bound is left out (the facet result stands)', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 30000, n: 30000, facets: SF_FACETS },
    [SF_ALL]: { total: 30000, n: 0 },
    [`|${US}&workerSubType=int1`]: { total: 30, n: 30, tag: 'usint' },
    [`intern|${US}`]: { total: 1500, n: 1500, tag: 'broad' }, // 74 more pages
  });
  const jobs = await quiet(() => workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx));
  assert.deepEqual(calls.map(keyOf), [['', 0], [SF_ALL, 0], [`|${US}&workerSubType=int1`, 0], [`intern|${US}`, 0], [`|${US}&workerSubType=int1`, 20]]);
  assert.equal(jobs.length, 30);
  assert.equal(jobs.keywordSearch.mode, 'facet');
  assert.deepEqual(jobs.keywordSearch.skippedBroad, ['intern']);
  assert.ok(!jobs.workdayTruncated);
});

test('facet board: a first term within the bound is still read in full', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 30000, n: 30000, facets: SF_FACETS },
    [SF_ALL]: { total: 30000, n: 0 },
    [`|${US}&workerSubType=int1`]: { total: 3, n: 3, tag: 'usint' },
    [`intern|${US}`]: { total: 220, n: 220, tag: 'kw' }, // 10 more pages
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx);
  assert.equal(calls.filter((c) => c.searchText === 'intern').length, 11);
  assert.equal(jobs.length, 223);
});

test('unlocated pass: a broad unfiltered term is left out, the unfiltered facet query always runs', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 30000, n: 30000, facets: SF_FACETS },
    [SF_ALL]: { total: 29990, n: 0 },
    [`|${US}&workerSubType=int1`]: { total: 3, n: 3, tag: 'usint' },
    [`intern|${US}`]: { total: 0, n: 0 },
    '|workerSubType=int1': { total: 300, n: 300, tag: 'allint', noLoc: (i) => i === 250 }, // facet: never bounded
    intern: { total: 1500, n: 1500, tag: 'allkw', noLoc: () => true },
  });
  const jobs = await quiet(() => workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx));
  assert.equal(calls.filter((c) => c.searchText === 'intern' && !c.appliedFacets[SF_PARAM]).length, 1);
  assert.equal(calls.filter((c) => !c.searchText && c.appliedFacets.workerSubType && !c.appliedFacets[SF_PARAM]).length, 15);
  assert.deepEqual(jobs.map((j) => j.title), ['usint job 0', 'usint job 1', 'usint job 2', 'allint job 250']);
  assert.deepEqual(jobs.usFacet.skippedBroad, ['intern']);
});

test('keyword board: the main term reads stay unbounded (only the extra queries are bounded)', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 30000, n: 30000, facets: BH_FACETS },
    intern: { total: 400, n: 400, tag: 'intern' },
  });
  const jobs = await workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx);
  assert.equal(calls.length, 1 + 20);
  assert.equal(jobs.length, 400);
});

test('facet empty and the first term left out as broad → the keyword fallback reads that term in full', async () => {
  const { ctx, calls } = makeCtx({
    '': { total: 30000, n: 30000, facets: SF_FACETS },
    [SF_ALL]: { total: 30000, n: 0 },
    [`|${US}&workerSubType=int1`]: { total: 0, n: 0 },
    [`intern|${US}`]: { total: 300, n: 300, tag: 'kw' },
  });
  const jobs = await quiet(() => workday.fetch({ ...ENTRY, keywords: ['intern'], keyword_min_total: 0 }, ctx));
  assert.equal(calls.filter((c) => c.searchText === 'intern').length, 15); // page 0 reused, 14 more
  assert.equal(jobs.length, 300);
  assert.equal(jobs.keywordSearch.mode, 'keywords');
});
