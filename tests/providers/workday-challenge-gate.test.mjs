// Cloudflare challenges Workday's first request to a tenant (2026-12-04, 14 of 16 fresh tenants answered
// `429 cf-mitigated: challenge` and 200 on a second try ~5 s later; a tenant already contacted answered 20/20).
// Such a 429 retries only that request; it must not pause every tenant or halve the shared pace. Real throttling
// (a 429 without the challenge mark, a tenant that keeps failing after its retries, many tenants failing at once)
// still backs everyone off as before.
//
// Run: node --test tests/providers/workday-challenge-gate.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRateGate } from '../../providers/_rate-gate.mjs';
import { workdayRequestStats } from '../../providers/workday.mjs';

function fakeClock() {
  let t = 0;
  const timers = [];
  const flush = async () => { for (let i = 0; i < 5; i++) await Promise.resolve(); };
  return {
    now: () => t,
    sleep: (ms) => new Promise((resolve) => { timers.push({ at: t + Math.max(0, ms), resolve }); }),
    async run(limit = 100_000) {
      for (let i = 0; i < limit; i++) {
        await flush();
        if (!timers.length) return;
        timers.sort((a, b) => a.at - b.at);
        const next = timers.shift();
        t = Math.max(t, next.at);
        next.resolve();
      }
      throw new Error('fake clock: step limit reached');
    },
  };
}
async function settle(clock, promises) {
  const all = Promise.allSettled(promises);
  await clock.run();
  return all;
}
const challenge = () => Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429, retryAfter: null, cfMitigated: 'challenge' });
const throttle = () => Object.assign(new Error('HTTP 429 Too Many Requests'), { status: 429, retryAfter: null });
const tenantUrl = (name) => `https://${name}.wd5.myworkdayjobs.com/wday/cxs/${name}/Site/jobs`;

/** fetchJson stub answering from a per-URL script of 'cf' | '429' | 'ok' (last entry repeats). */
function scripted(clock, scripts, log) {
  const seen = new Map();
  return async (url) => {
    const i = seen.get(url) ?? 0;
    seen.set(url, i + 1);
    const plan = scripts[url];
    const step = plan[Math.min(i, plan.length - 1)];
    log.push([clock.now(), url, step]);
    if (step === 'cf') throw challenge();
    if (step === '429') throw throttle();
    return { ok: true };
  };
}

test('first-contact challenge: only that request is retried after ~5 s; no global pause, pace unchanged', async () => {
  const clock = fakeClock();
  const gate = createRateGate({ rpm: 120, now: clock.now, label: 'workday' });
  const log = [];
  const a = tenantUrl('alpha');
  const b = tenantUrl('beta');
  const ctx = gate.wrap({ sleep: clock.sleep, fetchJson: scripted(clock, { [a]: ['cf', 'ok'], [b]: ['ok'] }, log) });
  const results = await settle(clock, [ctx.fetchJson(a), ctx.fetchJson(b), ctx.fetchJson(b)]);
  assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled']);
  const retry = log.filter(([, url]) => url === a)[1];
  assert.ok(retry[0] >= 5_000 && retry[0] <= 7_000, `retry at ${retry[0]} ms`);
  // beta was not held for a 60 s cooldown.
  const betaTimes = log.filter(([, url]) => url === b).map(([t]) => t);
  assert.ok(Math.max(...betaTimes) < 5_000, `beta requests at ${betaTimes}`);
  assert.equal(gate.currentRpm(), 120);
  assert.equal(gate.state.challengeRetries, 1);
  assert.equal(gate.state.challengeRecovered, 1);
  assert.equal(gate.state.globalBackoffs, 0);
  assert.equal(gate.state.consecutive429, 0);
});

test('challenge retries count toward the shared pace', async () => {
  const clock = fakeClock();
  const gate = createRateGate({ rpm: 120, now: clock.now, label: 'workday' });
  const before = gate.state.dispatched;
  const log = [];
  const a = tenantUrl('alpha');
  const ctx = gate.wrap({ sleep: clock.sleep, fetchJson: scripted(clock, { [a]: ['cf', 'cf', 'ok'] }, log) });
  await settle(clock, [ctx.fetchJson(a)]);
  assert.equal(gate.state.dispatched - before, 3);
  assert.equal(gate.state.challengeRetries, 2);
});

test('a plain 429 (no challenge mark) still pauses everyone and halves the pace', async () => {
  const clock = fakeClock();
  const gate = createRateGate({ rpm: 120, now: clock.now, label: 'workday' });
  const log = [];
  const a = tenantUrl('alpha');
  const ctx = gate.wrap({ sleep: clock.sleep, fetchJson: scripted(clock, { [a]: ['429', 'ok'] }, log) });
  const orig = console.error; console.error = () => {};
  try {
    const results = await settle(clock, [ctx.fetchJson(a), ctx.fetchJson(a)]);
    assert.equal(results[0].status, 'rejected');
  } finally { console.error = orig; }
  assert.ok(log[1][0] >= 60_000, `second request at ${log[1][0]}`);
  assert.equal(gate.currentRpm(), 60);
  assert.equal(gate.state.globalBackoffs, 1);
  assert.equal(gate.state.challengeRetries, 0);
});

test('a tenant still challenged after 3 retries fails that request; the second time it does, everyone backs off', async () => {
  const clock = fakeClock();
  const gate = createRateGate({ rpm: 120, now: clock.now, label: 'workday' });
  const log = [];
  const a = tenantUrl('alpha');
  const ctx = gate.wrap({ sleep: clock.sleep, fetchJson: scripted(clock, { [a]: ['cf'] }, log) });
  const orig = console.error; console.error = () => {};
  try {
    const [first] = await settle(clock, [ctx.fetchJson(a)]);
    assert.equal(first.status, 'rejected');
    assert.equal(first.reason.status, 429);
    assert.equal(log.length, 4); // the request + 3 retries
    assert.equal(gate.state.globalBackoffs, 0);
    assert.equal(gate.currentRpm(), 120);
    const [second] = await settle(clock, [ctx.fetchJson(a)]);
    assert.equal(second.status, 'rejected');
  } finally { console.error = orig; }
  assert.equal(gate.state.globalBackoffs, 1);
  assert.equal(gate.currentRpm(), 60);
});

test('5 distinct tenants exhausting their challenge retries within 2 minutes back everyone off', async () => {
  const clock = fakeClock();
  const gate = createRateGate({ rpm: 120, now: clock.now, label: 'workday' });
  const log = [];
  const names = ['t1', 't2', 't3', 't4', 't5'];
  const scripts = Object.fromEntries(names.map((n) => [tenantUrl(n), ['cf']]));
  const ctx = gate.wrap({ sleep: clock.sleep, fetchJson: scripted(clock, scripts, log) });
  const orig = console.error; console.error = () => {};
  try {
    await settle(clock, names.slice(0, 4).map((n) => ctx.fetchJson(tenantUrl(n))));
    assert.equal(gate.state.globalBackoffs, 0);
    await settle(clock, [ctx.fetchJson(tenantUrl('t5'))]);
  } finally { console.error = orig; }
  assert.equal(gate.state.globalBackoffs, 1);
  assert.equal(gate.currentRpm(), 60);
});

test('requestStats exposes challengeRetries, challengeRecovered, globalBackoffs', () => {
  const stats = workdayRequestStats();
  for (const key of ['challengeRetries', 'challengeRecovered', 'globalBackoffs']) assert.ok(key in stats, key);
});
