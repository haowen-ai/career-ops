// What one scan process spent on Workday: the numbers a nightly receipt needs to judge the shared pace
// (requests sent, 429 answers, detail GETs), and the caller's per-row say over detail GETs.
//
// Run: node --test tests/providers/workday-request-stats.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import workday, { workdayRequestStats } from '../../providers/workday.mjs';
import { createRateGate } from '../../providers/_rate-gate.mjs';

const ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const MODULE = pathToFileURL(join(ROOT, 'providers', 'workday.mjs')).href;
const ENTRY = { name: 'Acme', careers_url: 'https://acme.wd5.myworkdayjobs.com/acmecareers' };
const posting = (title, id) => ({ title, externalPath: `/job/USA/${title.replace(/\W+/g, '-')}_R${id}`, locationsText: '3 Locations', postedOn: 'Posted Today' });
const DETAIL = { jobPostingInfo: { location: 'USA - Austin, TX', additionalLocations: ['USA - Remote'], startDate: '2026-10-15' } };

function fakeCtx(extra = {}) {
  const calls = { page: 0, detail: [] };
  return { calls, ctx: {
    workdayGate: null, sleep: async () => {},
    fetchJson: async (url, opts) => {
      if (opts?.method === 'POST') { calls.page += 1; return { total: 2, jobPostings: calls.page === 1 ? [posting('Plant Manager', 1), posting('Data Intern', 2)] : [] }; }
      calls.detail.push(url);
      return DETAIL;
    },
    ...extra,
  } };
}

test('ctx.titleWanted gets the whole row next to its title, skips only the detail GET, and every row is still returned', async () => {
  const seen = [];
  const { calls, ctx } = fakeCtx({ titleWanted: (title, job) => { seen.push([title, job?.url]); return job.title === 'Data Intern'; } });
  const before = workdayRequestStats();
  const jobs = await workday.fetch(ENTRY, ctx);
  const after = workdayRequestStats();
  assert.deepEqual(jobs.map((job) => job.title).sort(), ['Data Intern', 'Plant Manager']);
  assert.equal(seen.length, 2);
  assert.ok(seen.every(([title, url]) => title && url.includes('/job/USA/')));
  assert.equal(calls.detail.length, 1);
  assert.match(calls.detail[0], /Data-Intern/);
  assert.equal(jobs.find((job) => job.title === 'Plant Manager').location, '3 Locations');
  assert.match(jobs.find((job) => job.title === 'Data Intern').location, /Austin/);
  assert.equal(after.detailRequests - before.detailRequests, 1);
  assert.equal(after.detailSkippedNotWanted - before.detailSkippedNotWanted, 1);
});

test('a known listing is counted as skipped and costs no detail GET', async () => {
  const { calls, ctx } = fakeCtx({ isKnownListing: (job) => job.title === 'Plant Manager' });
  const before = workdayRequestStats();
  await workday.fetch(ENTRY, ctx);
  const after = workdayRequestStats();
  assert.equal(calls.detail.length, 1);
  assert.equal(after.detailSkippedKnown - before.detailSkippedKnown, 1);
});

test('a known listing never reaches titleWanted: the prefilter decides new rows only', async () => {
  const asked = [];
  const { calls, ctx } = fakeCtx({ isKnownListing: (job) => job.title === 'Data Intern', titleWanted: (title) => { asked.push(title); return false; } });
  const jobs = await workday.fetch(ENTRY, ctx);
  assert.deepEqual(asked, ['Plant Manager']);
  assert.equal(calls.detail.length, 0);
  assert.equal(jobs.length, 2);
});

test('the provider exposes the same numbers to a caller that only holds the provider object', () => {
  assert.deepEqual(workday.requestStats(), workdayRequestStats());
});

test('the rate gate reports its configured pace, its current pace and its 429 count', async () => {
  const gate = createRateGate({ rpm: 180, now: () => 0, label: 'workday', baseCooldownMs: 1 });
  assert.equal(gate.rpm, 180);
  await gate.take({ sleep: async () => {} });
  gate.on429(0, null);
  assert.equal(gate.state.dispatched, 1);
  assert.equal(gate.state.rateLimited, 1);
  assert.equal(gate.currentRpm(), 90);
});

// The gate is one per process, so what matters is that each new process reads the value it was started with.
function gateIn(env) {
  const script = `const m = await import(${JSON.stringify(MODULE)}); const g = m.workdayGateFor({ transport: 'http' });
    const s = m.workdayRequestStats(); console.log(JSON.stringify({ rpm: g?.rpm ?? null, stats: s }));`;
  const clean = { ...process.env }; delete clean.CAREER_OPS_WORKDAY_RPM;
  const run = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...clean, ...env }, encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test('each process reads its pace at start: unset stays 120, a configured value applies, a rollback applies to the next process', () => {
  assert.equal(gateIn({}).rpm, 120);
  const raised = gateIn({ CAREER_OPS_WORKDAY_RPM: '180' });
  assert.equal(raised.rpm, 180);
  assert.equal(raised.stats.gate, 'on');
  assert.equal(raised.stats.rpm, 180);
  assert.equal(gateIn({ CAREER_OPS_WORKDAY_RPM: '120' }).rpm, 120);
  const off = gateIn({ CAREER_OPS_WORKDAY_RPM: 'off' });
  assert.equal(off.rpm, null);
  assert.equal(off.stats.gate, 'off');
});

test('a whole board read to its end reports the site total; a read cut short does not', async () => {
  const whole = fakeCtx();
  assert.equal((await workday.fetch(ENTRY, whole.ctx)).boardTotal, 2);

  let pages = 0;
  const cut = await workday.fetch(ENTRY, { workdayGate: null, sleep: async () => {}, fetchJson: async (url, opts) => {
    if (opts?.method !== 'POST') return DETAIL;
    pages += 1;
    if (pages > 1) throw Object.assign(new Error('boom'), { status: 404 });
    return { total: 45, jobPostings: Array.from({ length: 20 }, (_, i) => posting(`Role ${i}`, i)) };
  } });
  assert.equal(cut.boardTotal, undefined);
  assert.ok(cut.length < 45);
});

test('pages that repeat the same postings earn no site total even when the row count matches it', async () => {
  const page = Array.from({ length: 20 }, (_, i) => posting(`Role ${i}`, i));
  const jobs = await workday.fetch(ENTRY, { workdayGate: null, sleep: async () => {}, fetchJson: async (url, opts) => (opts?.method === 'POST' ? { total: 40, jobPostings: page } : DETAIL) });
  assert.equal(jobs.length, 40);
  assert.equal(jobs.boardTotal, undefined);
});
