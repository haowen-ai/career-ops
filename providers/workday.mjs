// @ts-check
/** @typedef {import('./_types.js').Provider} Provider */

// Workday provider — hits the public CXS jobs endpoint (POST, paginated).
// Auto-detects from careers_url pattern
// `https://<tenant>.<instance>.myworkdayjobs.com[/<locale>]/<site>`,
// e.g. https://23andme.wd5.myworkdayjobs.com/23 →
//      POST https://23andme.wd5.myworkdayjobs.com/wday/cxs/23andme/23/jobs
//
// Workday only exposes a relative "postedOn" label ("Posted Today",
// "Posted 5 Days Ago", "Posted 30+ Days Ago"); postedAt is derived from it
// and omitted for the unbounded "30+ Days Ago" form.

import { BROWSER_LIKE_USER_AGENT, fetchJsonWithRetry, sleep } from './_http.mjs';
import { BREAKER_OPEN_CODE, createRateGate, resolveRpm } from './_rate-gate.mjs';
import { markCollection } from './_early-stop.mjs';

// Why one paginated pass (the unfaceted root crawl, or one facet-split slice)
// stopped. COMPLETE covers both "ran out of pages" and "hit the offset
// ceiling" — `clamped` (derived separately) tells those two apart.
const STOP_REASON = {
  COMPLETE: 'complete',
  EARLY_STOP: 'early-stop',
  NO_DATE_SKIP: 'no-date-skip',
  FETCH_ERROR: 'fetch-error',
  CAP: 'cap',
  // An incremental caller's bound (ctx.earlyStopBeforeMs + ctx.isKnownListing, providers/_early-stop.mjs): a page of
  // listings the caller already has, all older than its last complete read, in a list whose dates never went up.
  KNOWN_STOP: 'known-stop',
};

// jobs.workdayTruncated: whether the board is worth a second attempt.
// TRANSIENT is a fetch failure that a plain retry can plausibly clear;
// STRUCTURAL is a fixed bound (facet-split depth/slice/page budget, or a
// split facet that materially under-covers the board) that a repeat run
// reaches again for the same result. Exported so scan-ats-full.mjs's retry
// gate reads the same values rather than its own copy of the strings.
export const WORKDAY_TRUNCATED_REASON = {
  TRANSIENT: 'transient',
  STRUCTURAL: 'structural',
};

// One request pace for every Workday tenant in this process (career-journal plan 2026-11-14 v8). Workday
// throttles per client IP across all clusters, so the per-tenant spacing below is not enough on its own when
// hundreds of tenants run in parallel lanes. CAREER_OPS_WORKDAY_RPM overrides the requests-per-minute cap
// ('off' = no shared gate). 120/min is about a third of a normal nightly's average Workday rate (200-370/min)
// and a fifth of its 12-lane peak (~600/min). See providers/_rate-gate.mjs for the 429 cooldown and breaker.
const DEFAULT_WORKDAY_RPM = 120;
const SHARED_GATE_KEY = Symbol.for('career-ops.workday.rate-gate');
const DETAIL_STATS_KEY = Symbol.for('career-ops.workday.detail-stats');

/** Detail-request counters of this process, shared like the gate so a second module copy adds to the same ones. */
function detailStats() {
  const store = /** @type {any} */ (globalThis);
  store[DETAIL_STATS_KEY] ??= { detailRequests: 0, detailSkippedKnown: 0, detailSkippedNotWanted: 0, usFacetBoards: 0, usFacetAbsent: 0,
    unlocatedBoards: 0, unlocatedFound: 0 };
  return store[DETAIL_STATS_KEY];
}

/**
 * What this process has spent on Workday, for a caller's run receipt. `requests` counts every request that went
 * through the shared gate (pages, queries, detail GETs and each retry); `rateLimited` the 429 answers among them.
 * `gate` is 'on', 'off' (CAREER_OPS_WORKDAY_RPM=off, nothing is counted) or 'unused' (no Workday list was read).
 */
export function workdayRequestStats() {
  const store = /** @type {any} */ (globalThis);
  const gate = store[SHARED_GATE_KEY] ?? null;
  return {
    gate: gate ? 'on' : SHARED_GATE_KEY in store ? 'off' : 'unused',
    rpm: gate?.rpm ?? null,
    finalRpm: gate ? gate.currentRpm() : null,
    requests: gate?.state.dispatched ?? null,
    rateLimited: gate?.state.rateLimited ?? null,
    paceRecovered: gate?.state.recovered ?? null,
    breakerOpen: gate?.state.breakerOpen ?? false,
    challengeRetries: gate?.state.challengeRetries ?? 0,
    challengeRecovered: gate?.state.challengeRecovered ?? 0,
    globalBackoffs: gate?.state.globalBackoffs ?? 0,
    ...detailStats(),
  };
}

/**
 * The rate gate a workday.fetch() call goes through: `ctx.workdayGate` when the caller sets that key (null =
 * none; tests inject a gate on a fake clock), otherwise the process-wide gate for the real HTTP transport.
 * Kept on globalThis so a second copy of this module still shares the one gate.
 *
 * @param {any} ctx
 * @returns {ReturnType<typeof createRateGate> | null}
 */
export function workdayGateFor(ctx) {
  if (ctx && Object.prototype.hasOwnProperty.call(ctx, 'workdayGate')) return ctx.workdayGate ?? null;
  if (ctx?.transport !== 'http') return null;
  const store = /** @type {any} */ (globalThis);
  if (!(SHARED_GATE_KEY in store)) {
    const rpm = resolveRpm(process.env.CAREER_OPS_WORKDAY_RPM, DEFAULT_WORKDAY_RPM, 'CAREER_OPS_WORKDAY_RPM');
    store[SHARED_GATE_KEY] = rpm === null ? null : createRateGate({ rpm, label: 'workday', recoverAfterMs: workdayRecoverAfterMs() });
  }
  return store[SHARED_GATE_KEY];
}

// After a 429 halves the shared pace, each quiet stretch this long (no new 429) doubles it back one step, never
// above CAREER_OPS_WORKDAY_RPM. CAREER_OPS_WORKDAY_RECOVER_MS sets the stretch in ms; "off" keeps the old
// behaviour (the slower pace holds for the rest of the run).
const DEFAULT_WORKDAY_RECOVER_MS = 600_000;
export function workdayRecoverAfterMs(raw = process.env.CAREER_OPS_WORKDAY_RECOVER_MS) {
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_WORKDAY_RECOVER_MS;
  const text = String(raw).trim().toLowerCase();
  if (text === 'off') return null;
  const value = Number(text);
  if (Number.isFinite(value) && value > 0) return value;
  console.error(`⚠️  CAREER_OPS_WORKDAY_RECOVER_MS=${JSON.stringify(raw)} is not a positive number or "off"; using ${DEFAULT_WORKDAY_RECOVER_MS} ms`);
  return DEFAULT_WORKDAY_RECOVER_MS;
}

const PAGE_SIZE = 20;

// Safety cap on pagination — applied regardless of what the upstream reports
// as `total` (or, when `total` is absent, regardless of how many full pages
// keep coming back), so a misbehaving/compromised API can't drive this into
// fetching an unbounded number of pages. Override with `max_pages` on the
// portal entry for a tenant that genuinely exceeds it.
const DEFAULT_MAX_PAGES = 100;
// Hard ceiling even for an explicit override. 1500 pages (30,000 postings)
// covers known large tenants (dollartree: 23,609; oreillyauto: 17,061;
// cvshealth: ~16,800) with headroom — not a completeness guarantee, since a
// company directory this size has no fixed upper bound.
const MAX_PAGES_CAP = 1500;

// Retry policy for transient page failures (429 rate-limit, 5xx, timeouts/aborts),
// via providers/_http.mjs's shared fetchJsonWithRetry. Workday's CXS API is
// fronted by a WAF that rate-limits in bursts; without retry, a single 429
// silently truncates an entire tenant (e.g. a 3,383-posting tenant reduced to
// 20 jobs on page 2). Non-transient errors (4xx other than 429) are not
// retried — retrying a malformed request just wastes the budget.
const RETRY_POLICY = { retries: 3 };

// Transport for every Workday request. Workday's Cloudflare front challenges
// undici (429 + cf-mitigated: challenge on the first request) while node:https
// gets 200 for the same request — see providers/_node-https-fetch.mjs.
// CAREER_OPS_WORKDAY_TRANSPORT=fetch restores the shared undici/fetch path
// (rollback switch; also what tests that stub globalThis.fetch set).
function workdayUsesNodeHttps() {
  return String(process.env.CAREER_OPS_WORKDAY_TRANSPORT || '').trim().toLowerCase() !== 'fetch';
}

// Delay between successive pages *within one tenant's own pagination loop*
// (not between tenants — that's scan-ats-full.mjs's concurrency, a separate
// knob). A burst of same-host requests with zero delay risks Workday's
// WAF-level rate limiting on any tenant that paginates several pages deep
// (large boards like rollsroyce, sec, roche). Only tenants that loop past
// page 1 pay this; no-date-skip and early-stopped tenants never do.
const INTER_PAGE_DELAY_MS = 250;

// Offset past which some tenants' CXS backend stops paginating: it reports
// `total` as exactly 2000 and answers offset=2000/4000 with the same postings
// as offset=0. Raising max_pages buys duplicates, not coverage — see the facet
// split below for the way around it.
const WORKDAY_OFFSET_CEILING = 2000;

// Pages past page 0 an extra query may cost before it is left out: the first term read beside the job-type facet
// and the unfiltered unlocated pass. "intern" matches "internal" / "international" in descriptions, so on a big
// board it reads thousands of postings to find a handful; every untagged intern the 2026-12-04 validation found
// sat under a term costing ≤ 9 pages. Per entry: `extra_query_max_pages`.
const EXTRA_QUERY_MAX_PAGES = 10;

// How many times a slice may itself be split. Two levels turn a clamped board
// into (values of facet A) x (values of facet B) queries, which cleared every
// clamped tenant observed; the bound exists because a tenant that reports a
// clamp at every level would otherwise recurse until it runs out of facets.
const MAX_SPLIT_DEPTH = 2;

// Total slice queries one tenant may spend. A pathological facet (hundreds of
// values, each still clamped) must not turn one board into an unbounded crawl.
const MAX_SPLIT_SLICES = 100;

// Page budget for a whole tenant, as a multiple of max_pages. A clamped board
// is crawled once unfaceted and then once per slice, and slices overlap, so the
// page count is not bounded by the board size — this is what stops one
// pathological tenant from eating a sweep.
const SPLIT_PAGE_BUDGET_FACTOR = 5;

// Workday returns postings newest-first, so pagination can stop once a
// page's oldest *dated* posting is well past --since — no point paying for
// (and rate-limit-risking) pages that are entirely stale. Only unambiguous
// numeric ages ("Posted N Days Ago", N < 30) count for this; the unbounded
// "30+ Days Ago" bucket never triggers it, so a wide --since (>=30 days)
// simply never early-stops rather than risk a false stop.
//
// The sort isn't perfectly monotonic day-to-day — some tenants (e.g. Adobe)
// return day-labels slightly out of order across consecutive postings ("27
// Days Ago | 26 Days Ago | 27 Days Ago"), roughly 1 day of jitter. The
// margin only needs to clear that; 2 is double it as a plain safety factor,
// not a second measurement.
const EARLY_STOP_MARGIN_MS = 2 * 86_400_000;

/**
 * Search terms from `entry.keywords` (trimmed, deduped, empties dropped).
 * Absent, empty, or `false` → [] — the full-board path, exactly as before.
 * The term list and threshold come only from the entry, never from here.
 */
export function resolveKeywords(entry) {
  const raw = entry?.keywords;
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const k of raw) {
    if (typeof k !== 'string') continue;
    const term = k.trim();
    if (!term || seen.has(term.toLowerCase())) continue;
    seen.add(term.toLowerCase());
    out.push(term);
  }
  return out;
}

/**
 * True when reading the rest of a board after page 0 costs no more requests
 * than the filtered read (`filteredQueries` queries of at least one page each:
 * 1 for a student facet, one per keyword term). The whole board then holds
 * every posting the filtered read would find, for fewer or as many requests.
 * Unknown total or a board at the offset clamp → false.
 * @param {number | null} boardTotal
 * @param {number} filteredQueries
 */
export function fullReadIsCheaper(boardTotal, filteredQueries, { pageInHand = true } = {}) {
  if (!Number.isInteger(boardTotal) || boardTotal < 0 || boardTotal >= WORKDAY_OFFSET_CEILING) return false;
  if (!Number.isInteger(filteredQueries) || filteredQueries < 1) return false;
  // Without the board's own page 0 in hand (a US-filtered board: the page read so far was unfiltered) the whole
  // read costs every page, and at least one request even when it is empty.
  const remainingPages = pageInHand
    ? Math.max(0, Math.ceil(boardTotal / PAGE_SIZE) - 1)
    : Math.max(1, Math.ceil(boardTotal / PAGE_SIZE));
  return remainingPages <= filteredQueries;
}

/**
 * The board's "United States" country value, or null. User ruling 2026-12-04: read US postings only, by country,
 * never by state. Walks every facet and nested group value (locationMainGroup → locationCountry), each nested
 * value carrying its own facetParameter. Only a facet named like a country (parameter or descriptor) counts: a
 * "United States" entry in a plain locations facet is one site, and filtering on it would drop the rest of the
 * US. Boards without one (Baker Hughes' "Country" group holds cities) keep today's unfiltered reads.
 * Returns { facetParameter, id, descriptor, count } (count null when the board reports none).
 * @param {any} facets
 */
export function chooseUsCountryFacet(facets) {
  let best = null;
  const walk = (list) => {
    for (const f of Array.isArray(list) ? list : []) {
      if (!f || typeof f !== 'object' || !Array.isArray(f.values)) continue;
      const isCountry = typeof f.facetParameter === 'string'
        && [facetWords(f.facetParameter), facetWords(f.descriptor)].some((n) => COUNTRY_FACET_RE.test(n));
      for (const v of f.values) {
        if (!v || typeof v !== 'object') continue;
        if (Array.isArray(v.values) && typeof v.facetParameter === 'string') { walk([v]); continue; }
        if (!isCountry || typeof v.id !== 'string' || !v.id || typeof v.descriptor !== 'string') continue;
        if (!US_COUNTRY_RE.test(v.descriptor.trim())) continue;
        if (Number.isInteger(v.count) && v.count <= 0) continue;
        const count = Number.isInteger(v.count) ? v.count : null;
        if (best === null || (count ?? -1) > (best.count ?? -1)) {
          best = { facetParameter: f.facetParameter, id: v.id, descriptor: v.descriptor, count };
        }
      }
    }
  };
  walk(facets);
  return best;
}
/** Every value id of the facet named `facetParameter` (top level or nested), for the "has any country" probe. */
export function facetValueIds(facets, facetParameter) {
  const ids = [];
  const walk = (list) => {
    for (const f of Array.isArray(list) ? list : []) {
      if (!f || typeof f !== 'object' || !Array.isArray(f.values)) continue;
      for (const v of f.values) {
        if (Array.isArray(v?.values) && typeof v.facetParameter === 'string') { walk([v]); continue; }
        if (f.facetParameter === facetParameter && typeof v?.id === 'string' && v.id) ids.push(v.id);
      }
    }
  };
  walk(facets);
  return ids;
}
const US_COUNTRY_RE = /^(?:united states(?: of america)?|usa|us)$/i;
const COUNTRY_FACET_RE = /\bcountr(?:y|ies)\b/;

/** Off for one entry with `us_facet: false`, for every board with CAREER_OPS_WORKDAY_US_FACET=off. */
function usFacetEnabled(entry) {
  if (entry?.us_facet === false) return false;
  const env = String(process.env.CAREER_OPS_WORKDAY_US_FACET ?? '').trim().toLowerCase();
  return !['off', 'false', '0', 'no'].includes(env);
}

/**
 * The identity of one Workday query stream: its search text and its applied facets (parameter and value ids, sorted).
 * Two reads of the same stream ask the board for the same list. The streams a read used are its read plan
 * (jobs.readPlan.streams): the whole board, a facet slice, a facet plus a term, the US slice, the unlocated pass.
 * `tag` marks a stream whose rows are kept only in part: the unlocated pass keeps only rows that list no location, so
 * its known ids never cover the same query read for every row.
 * @param {string} searchText
 * @param {Record<string, string[]>} [appliedFacets]
 * @param {string} [tag]
 */
export function workdayStreamKey(searchText, appliedFacets = {}, tag = '') {
  const facets = Object.entries(appliedFacets ?? {})
    .map(([name, values]) => [name, [...(Array.isArray(values) ? values : [values])].map(String).sort()])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return JSON.stringify(tag ? [String(searchText ?? ''), facets, tag] : [String(searchText ?? ''), facets]);
}

/** Pages in a row that must each prove themselves old and known before a walk stops (ctx.earlyStopConfirmPages). */
const EARLY_STOP_CONFIRM_PAGES = 2;

/**
 * The read-plan mark of a list whose no-search-text order has a dated block after its undated ("Posted 30+ Days
 * Ago") rows: BeOne Medicines, Solventum, 3M, POOLCORP, Haemonetics and PBF Energy list dated rows, then the 30+
 * rows, then a second newest-first block from Today (career-journal replay 2026-12-04). A nightly walk that stops in
 * the first block would never reach the second, so career-journal reads a list with this mark in full. Only a list
 * whose undated rows start at or after the walk's confirm pages is marked (createOrderWatch), and a read that does not
 * check the order of the stored plan's streams carries a received mark forward.
 */
export const WORKDAY_TWO_BLOCK_MARK = 'order:two-block';
// Read-plan entry (not a query stream): tonight's newest-first walk passed ctx.workdayIncremental.maxPostings (or the
// offset ceiling) before reaching rows older than its bound, so the list was read with its full plan. A caller skips
// the walk while the mark is in the stored plan; the next full read rewrites the plan without it.
export const WORKDAY_WALK_TOO_LONG_MARK = 'order:walk-too-long';
// Read-plan entries (not query streams) of what the US filter discovery learned: the board's US country value
// (`us-facet:<facetParameter>=<value id>`, or WORKDAY_US_FACET_NONE_MARK when the board has none and is read whole)
// and whether postings with no location exist (WORKDAY_UNLOCATED_YES_MARK / _NO_MARK, from the country probe). Every
// read that runs the discovery records them. A nightly walk handed the stored plan (ctx.workdayIncremental.streams)
// with a US value and an unlocated mark skips the unfiltered page 0 and the probe; a value that no longer answers
// sends the walk back to discovery in the same read.
export const WORKDAY_US_FACET_MARK_PREFIX = 'us-facet:';
export const WORKDAY_US_FACET_NONE_MARK = 'us-facet:none';
export const WORKDAY_UNLOCATED_YES_MARK = 'unlocated:yes';
export const WORKDAY_UNLOCATED_NO_MARK = 'unlocated:no';
/** The read-plan mark of a board's US country value. */
export function workdayUsFacetMark(facetParameter, id) {
  return `${WORKDAY_US_FACET_MARK_PREFIX}${facetParameter}=${id}`;
}
/**
 * The recorded US value and unlocated answer from a stored read plan, or null when the plan lacks either mark, records
 * no US value (us-facet:none) or is ambiguous. Returns { facetParameter, id, unlocated: boolean }.
 * @param {unknown} streams
 */
export function recordedUsFacet(streams) {
  if (!Array.isArray(streams)) return null;
  const facets = streams.filter((s) => typeof s === 'string' && s.startsWith(WORKDAY_US_FACET_MARK_PREFIX) && s !== WORKDAY_US_FACET_NONE_MARK);
  const yes = streams.includes(WORKDAY_UNLOCATED_YES_MARK);
  const no = streams.includes(WORKDAY_UNLOCATED_NO_MARK);
  if (facets.length !== 1 || yes === no || streams.includes(WORKDAY_US_FACET_NONE_MARK)) return null;
  const body = facets[0].slice(WORKDAY_US_FACET_MARK_PREFIX.length);
  const eq = body.indexOf('=');
  if (eq <= 0 || eq === body.length - 1) return null;
  return { facetParameter: body.slice(0, eq), id: body.slice(eq + 1), unlocated: yes };
}
/**
 * Tracks one no-search-text stream in list order, a page per call. `twoBlock` turns true at a dated row after an
 * undated one, but only when the stream's first undated row sits on a page index of at least `confirmPages`: a walk
 * stops only after that many old pages in a row, all of them dated, so a list whose undated rows start earlier is
 * always read through them (Aptiv: undated rows on page 0). Bank of America (31 dated rows, then the 30+ block, then
 * dated rows) is the case that counts with one confirm page: a quiet night stops on page 0 and never reaches the
 * second block. Live diagnosis 2026-12-05: without the page rule 92 lists were marked after one walk night.
 * @param {number} confirmPages
 */
function createOrderWatch(confirmPages) {
  let pageIndex = 0;
  let firstUndatedPage = null;
  const watch = {
    twoBlock: false,
    /** @param {Array<{postedAt?: number}>} jobs */
    page(jobs) {
      for (const job of jobs) {
        if (typeof job?.postedAt !== 'number') firstUndatedPage ??= pageIndex;
        else if (firstUndatedPage !== null && firstUndatedPage >= confirmPages) watch.twoBlock = true;
      }
      pageIndex++;
    },
  };
  return watch;
}
/** True for a stored read-plan entry that is a query stream without search text (workdayStreamKey). */
function isNoSearchTextStream(key) {
  if (typeof key !== 'string' || !key.startsWith('[')) return false;
  try {
    const parsed = JSON.parse(key);
    return Array.isArray(parsed) && parsed[0] === '';
  } catch {
    return false;
  }
}

/**
 * Early stop for one Workday query that has no search text (the whole board or a facet slice), for an incremental
 * caller: ctx.earlyStopBeforeMs (its last complete read minus a margin), ctx.isKnownListing, and ctx.earlyStopStreams,
 * the streams of the read that set that bound and the known ids (career-journal field finding 2026-12-04). A stream
 * that read did not use may stop nowhere: its known ids came from another list (a student facet, older terms), so a
 * known page can sit above rows the caller never saw. Workday lists newest first by day label, but not strictly: a
 * "Yesterday" row can sit among "Today" rows, "3 Days Ago" among "2 Days Ago" (Baker Hughes, 2026-12-04). So the
 * order check allows EARLY_STOP_MARGIN_MS of jitter: a row may be at most that much newer than the oldest dated row
 * seen so far, or the list counts as unordered and never stops. A page counts toward a stop when every row on it is
 * known, dated and older than the bound by more than that jitter; an undated row ("Posted 30+ Days Ago") never
 * counts as older. The walk stops after ctx.earlyStopConfirmPages (default 2) such pages in a row.
 * @param {any} ctx
 * @param {string} streamKey workdayStreamKey of the query being walked
 */
export function createWorkdayEarlyStop(ctx, streamKey) {
  const before = Number(ctx?.earlyStopBeforeMs);
  const isKnown = typeof ctx?.isKnownListing === 'function' ? ctx.isKnownListing : null;
  if (!Number.isFinite(before) || !isKnown) return null;
  if (!Array.isArray(ctx?.earlyStopStreams) || !ctx.earlyStopStreams.includes(streamKey)) return null;
  const confirm = Number.isInteger(ctx?.earlyStopConfirmPages) && ctx.earlyStopConfirmPages >= 1 ? ctx.earlyStopConfirmPages : EARLY_STOP_CONFIRM_PAGES;
  let oldest = Infinity;
  let ordered = true;
  let run = 0;
  return {
    /** @param {Array<{postedAt?: number}>} jobs one page in list order @returns {boolean} stop after this page */
    page(jobs) {
      for (const job of jobs) {
        if (typeof job?.postedAt !== 'number') continue;
        if (job.postedAt > oldest + EARLY_STOP_MARGIN_MS) ordered = false;
        oldest = Math.min(oldest, job.postedAt);
      }
      const old = ordered && jobs.length > 0 && jobs.every((job) => typeof job?.postedAt === 'number'
        && job.postedAt < before - EARLY_STOP_MARGIN_MS && isKnown(job));
      run = old ? run + 1 : 0;
      return run >= confirm;
    },
  };
}

/**
 * True when an incremental caller can skip a whole board: on page 0 of the unfiltered board (newest first), even
 * the newest dated row is older than the bound by more than the day-label jitter, and the dates keep that order
 * (see createWorkdayEarlyStop). Anything posted later would sit near the top of page 0. Undated rows ("Posted
 * 30+ Days Ago") are old and ignored; a page 0 with no dated row proves nothing.
 * @param {Array<{postedAt?: number}>} pageJobs - Parsed page 0 of the whole board, in list order.
 * @param {any} ctx
 */
export function boardIsUnchangedSince(pageJobs, ctx) {
  const before = Number(ctx?.earlyStopBeforeMs);
  if (!Number.isFinite(before) || typeof ctx?.isKnownListing !== 'function') return false;
  if (!Array.isArray(pageJobs) || pageJobs.length === 0) return false;
  let oldest = Infinity;
  let newest = -Infinity;
  for (const job of pageJobs) {
    if (typeof job?.postedAt !== 'number') continue;
    if (job.postedAt > oldest + EARLY_STOP_MARGIN_MS) return false;
    oldest = Math.min(oldest, job.postedAt);
    newest = Math.max(newest, job.postedAt);
  }
  return newest !== -Infinity && newest < before - EARLY_STOP_MARGIN_MS;
}

/** `entry.keyword_min_total` when it is a positive integer, else null (= always search). */
function resolveKeywordMinTotal(entry) {
  const v = entry?.keyword_min_total;
  return Number.isInteger(v) && v > 0 ? v : null;
}

/** Resolve the page cap: a positive integer `max_pages` on the entry, capped. */
function resolveMaxPages(entry) {
  const v = entry?.max_pages;
  if (Number.isInteger(v) && v > 0) return Math.min(v, MAX_PAGES_CAP);
  return DEFAULT_MAX_PAGES;
}

// ── Dead-tenant detection ────────────────────────────────────────
//
// The CXS API's 422/401/403 bodies carry no marker of their own (a bare
// `{"errorCode":"HTTP_422",...}`, identical whether the board is genuinely
// gone or just hit a transient WAF blip), so raw status alone isn't safe to
// hand to dead-boards.mjs — a spread sample of 1200 tenants (2026-09) found
// HTTP 500 failures whose careers page loads fine (live tenant, unrelated
// hiccup), and even 2 of 614 raw-422 tenants with a clean careers page.
// Two signals held across a repeat pass days later, always the same result:
// - 422, careers page bounces to `community.workday.com/maintenance-page`
//   (612 of 614 raw 422s, ~99.7%).
// - 401/403, careers page redirects to `*.myworkday.com/wday/drs/outage`
//   ("Workday is currently unavailable") — this is a per-board signal, not a
//   per-tenant one: a restricted/retired board on an otherwise-live tenant
//   (other boards on the same tenant answering normally) still redirects here
//   every time it's checked.
// Only page-0's request is checked — a tenant that fails mid-pagination
// already has this file's own transient/structural handling and isn't
// touched here.
const WORKDAY_MAINTENANCE_MARKER = 'community.workday.com/maintenance-page';
const WORKDAY_OUTAGE_REDIRECT_RE = /^https:\/\/[a-z0-9.-]+\.myworkday\.com\/wday\/drs\/outage(?:[/?]|$)/i;
const CONFIRMED_DEAD_API_STATUSES = new Set([422, 401, 403]);

/**
 * A page-0 CXS failure with one of these statuses is worth the one extra
 * careers-page fetch to check for Workday's own dead-board signals. Errors
 * are swallowed here (a failed probe proves nothing) — the caller rethrows
 * the original error either way, this only decides whether to relabel it as
 * a synthetic 404 so dead-boards.mjs's existing 404 path (shared with every
 * other provider) picks it up.
 */
async function confirmDeadViaCareersPage(ep, ctx) {
  try {
    const body = await ctx.fetchText(ep.jobBase, {
      redirect: 'manual',
      nodeHttps: workdayUsesNodeHttps(),
      headers: { 'user-agent': BROWSER_LIKE_USER_AGENT, 'accept-language': 'en-US,en;q=0.9' },
    });
    // Every confirmed case so far reaches the marker through the catch below
    // (a non-2xx status) — this only guards the shape where a tenant serves
    // it on a 200 instead. Safe to check unconditionally: a known-live tenant
    // (tempus, 2026-09) does NOT carry this string on its 200 response, unlike
    // the outage-page URL, which is boilerplate present on every Workday page
    // regardless of health and is deliberately never checked on a 200 body.
    return typeof body === 'string' && body.includes(WORKDAY_MAINTENANCE_MARKER);
  } catch (err) {
    if (err.status >= 300 && err.status < 400) return WORKDAY_OUTAGE_REDIRECT_RE.test(err.location || '');
    return typeof err.body === 'string' && err.body.includes(WORKDAY_MAINTENANCE_MARKER);
  }
}

// ── Facet split ───────────────────────────────────────────────────
//
// Workday's CXS backend refuses to paginate past offset 2000 on some tenants,
// and reports `total` as exactly 2000 while doing it (dickssportinggoods: says
// 2000, its own facet counts add up to ~8,400, the public site lists 7,120+).
// Offsets 2000 and 4000 then return the same postings as offset 0, so raising
// `max_pages` buys duplicates, not coverage.
//
// The facet counts in the same response are not clamped, which gives both the
// detector and the way out: re-issue the query once per facet value, so a slice
// that fits under the ceiling paginates honestly.
//
// This recovers coverage; it does not guarantee completeness. Real boards are
// skewed — dickssportinggoods puts 6,564 of its 8,423 postings in one jobFamily
// value, and *inside that slice* every other facet is skewed the same way
// (Brand 6562/6564, timeType 6483/6499), so the dominant mass never splits
// below the ceiling. The split is therefore strictly additive on top of the
// unfaceted crawl, and a board it could not finish keeps the workdayTruncated
// tag rather than being reported as complete.

/**
 * Sum one facet's value counts; null when none of its values carry a count.
 *
 * Reads a facet's own `values` only. Nested children are deliberately not
 * summed — see the trap documented on `chooseSplitFacet()` (#3875).
 */
function facetCoverage(facet) {
  const values = Array.isArray(facet?.values) ? facet.values : [];
  let sum = 0;
  let counted = 0;
  for (const v of values) {
    if (!Number.isInteger(v?.count) || v.count < 0) continue;
    sum += v.count;
    counted++;
  }
  return counted > 0 ? sum : null;
}

/**
 * Board size according to the facets, or null when no facet carries counts.
 *
 * Each facet partitions the same board, so any one of them should sum to the
 * true total; they disagree slightly in practice (a posting missing a facet
 * value is absent from that facet's counts), so take the largest — the reading
 * that under-reports least. Compared against the response's own `total` by the
 * caller: facets materially higher means `total` is clamped.
 *
 * Exported for the test suite, which pins the DSG numbers.
 */
export function trueTotalFromFacets(facets, { exclude = [] } = {}) {
  const skip = new Set(exclude);
  let best = null;
  for (const facet of Array.isArray(facets) ? facets : []) {
    // Workday counts facets disjunctively: each facet's values are counted
    // with every OTHER applied filter but not its own, so a multi-select UI can
    // show the alternatives (Algolia "disjunctive faceting"; Elasticsearch
    // `post_filter`). An applied facet's counts therefore describe the board
    // WITHOUT that filter, not this slice. Nvidia, 2026-11-07: slice
    // jobFamilyGroup=X & workerSubType=Regular reported total 1594 while its
    // own jobFamilyGroup facet summed to 2308 (the whole Regular board), which
    // read as an offset clamp on a slice that was already complete.
    if (skip.has(facet?.facetParameter)) continue;
    const coverage = facetCoverage(facet);
    if (coverage === null) continue;
    if (best === null || coverage > best) best = coverage;
  }
  return best;
}

/**
 * Pick the facet to split a clamped board on, or null when none can.
 *
 * Chooses the facet with the smallest largest-slice, since that slice is the
 * one at risk of still being clamped and needing another split. Facets whose
 * values lack an `id` are unusable as a filter (live tenants ship id-less group
 * headers like `locationMainGroup`), and a facet with fewer than two usable
 * values is not a partition at all — applying it just re-fetches the same board
 * under a filter, which turns the split into a spin.
 *
 * `exclude` carries the facet parameters already applied further up the split,
 * without which re-splitting a slice would keep re-deriving the same partition.
 *
 * Descending into those id-less headers' nested children looks like a free
 * improvement — more values, a finer partition — and is a trap. On
 * dickssportinggoods|wd1|dsg (measured 2026-08-28) `locationMainGroup` carries
 * 2 group parents whose 938 nested children sum to 16,732 against a board of
 * ~8,366: almost exactly 2.00x, because a requisition open in several locations
 * is counted once per location. Every other counted facet on that board agrees
 * within 0.9% and errs downward. Since `trueTotalFromFacets()` takes the
 * maximum, recursing would double the true total, make every healthy board
 * compare its honest `total` against it and read as offset-clamped, and hand
 * `workdayTruncated` to boards that were complete — a silent failure that looks
 * like success. The `id` filter below is what keeps that shut; it is
 * load-bearing, not tidiness. See #3875; pinned by the nested-shape fixture in
 * tests/providers/workday-facet-split.test.mjs.
 *
 * Exported for the test suite.
 */
// Student-type facet values ("Intern", "Intern (Fixed Term)", "Students", a
// jobFamilyGroup like "Internships and Devlpmt Pgms"). Plain words, matched
// whole-word and case-insensitively with an optional plural / 's suffix.
// Overridden per entry by `facet_values` (an array of words/phrases — never a
// regular expression; configuration is data, not code).
const DEFAULT_FACET_VALUES = ['intern', 'internship', 'co-op', 'coop', 'student', 'contract', 'master', 'graduate', 'early career', 'early talent', 'campus', 'university', 'apprentice'];
// Descriptors are matched on their first 200 characters only.
const MAX_DESCRIPTOR_CHARS = 200;
// A facet this wide is a place list or a requisition list, not a job-type tag.
const MAX_STUDENT_FACET_VALUES = 200;
// Shared facet-selection rule (same for every provider): facets naming places,
// stores, sites, titles, brands or department codes are never job-type tags
// ("Store → University Park" must not beat "workerSubType → Intern").
const EXCLUDED_FACET_RE = /\b(?:locations?|cit(?:y|ies)|states?|countr(?:y|ies)|regions?|zip|postal|stores?|sites?|titles?|job titles?|brands?|department codes?)\b/i;
// Facets that look like a worker/job type win over any other qualifying facet.
const PREFERRED_FACET_RE = /\b(?:worker (?:sub )?types?|time types?|job types?|employment types?|job famil(?:y|ies)(?: groups?)?|categor(?:y|ies)|(?:experience|career) levels?|tags?)\b/i;
/** "workerSubType" / "jobFamilyGroup" → "worker sub type" / "job family group", so word rules apply. */
const facetWords = (s) => String(s ?? '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/[_-]+/g, ' ').toLowerCase();
// "Internal Audit" / "International Tax" are never student tags, whatever the
// word list says — blanked before matching, unconditionally.
const INTERNAL_WORDS_RE = /\b(?:internal|international)\w*/gi;

/** The word list for an entry: non-empty strings of `facet_values`, else the default list. */
export function resolveFacetValues(entry) {
  const raw = entry?.facet_values;
  const words = Array.isArray(raw) ? raw.filter((w) => typeof w === 'string' && w.trim()).map((w) => w.trim()) : [];
  return words.length > 0 ? words : [...DEFAULT_FACET_VALUES];
}

const escapeRegExp = (str) => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * Build the descriptor matcher from plain words: each word escaped (so
 * "co-op" or "c++" is literal), spaces inside a phrase match any whitespace or
 * hyphen run, optional plural / possessive suffix ("Students", "Master's",
 * "Internships"), whole-word, case-insensitive. Exported for the test suite.
 */
export function buildFacetValuesMatcher(words) {
  const parts = words.map((w) => escapeRegExp(w).replace(/\s+/g, "[\\s-]+") + "(?:'?s)?");
  const re = new RegExp(`(?<![\\p{L}\\p{N}])(?:${parts.join('|')})(?![\\p{L}\\p{N}])`, 'iu');
  return (descriptor) => {
    const text = String(descriptor).slice(0, MAX_DESCRIPTOR_CHARS).replace(INTERNAL_WORDS_RE, ' ');
    return re.test(text);
  };
}

/** Every facet in a CXS response, including ones nested under a group value (locationMainGroup → locations). */
function flattenFacets(facets) {
  const out = [];
  const walk = (list) => {
    for (const f of Array.isArray(list) ? list : []) {
      if (!f || typeof f !== 'object') continue;
      if (typeof f.facetParameter === 'string') out.push(f);
      for (const v of Array.isArray(f.values) ? f.values : []) {
        if (v && typeof v.facetParameter === 'string' && Array.isArray(v.values)) walk([v]);
      }
    }
  };
  walk(facets);
  return out;
}

/**
 * Pick the facet that tags student postings, and its matching values.
 *
 * Generic over tenants: a facet qualifies when some of its value descriptors
 * satisfy `matches` (see buildFacetValuesMatcher), it is not an excluded
 * facet, and it has at most MAX_STUDENT_FACET_VALUES values. Values need an id
 * to be applied, and a reported count of 0 is dropped.
 *
 * Excluded: place/store/site/title/brand/department-code facets
 * (EXCLUDED_FACET_RE). Several qualifying facets → worker/job-type-like ones
 * (PREFERRED_FACET_RE) first, then the one whose matching values add up to the
 * FEWEST jobs (but more than zero). Facets whose counts are all missing rank
 * after counted ones. Only that one facet is used; facets are never merged.
 *
 * Returns { facetParameter, values: [{ id, descriptor, count }], total } or null.
 * Exported for the test suite.
 */
export function chooseStudentFacet(facets, matches) {
  let best = null;
  for (const f of flattenFacets(facets)) {
    const values = Array.isArray(f.values) ? f.values : [];
    if (values.length === 0 || values.length > MAX_STUDENT_FACET_VALUES) continue;
    const names = [facetWords(f.facetParameter), facetWords(f.descriptor)];
    if (names.some((n) => EXCLUDED_FACET_RE.test(n))) continue;
    const preferred = names.some((n) => PREFERRED_FACET_RE.test(n));
    const matching = values.filter((v) => {
      if (typeof v?.id !== 'string' || !v.id || typeof v.descriptor !== 'string') return false;
      if (Number.isInteger(v.count) && v.count <= 0) return false;
      return matches(v.descriptor);
    });
    if (matching.length === 0) continue;
    const counted = matching.filter((v) => Number.isInteger(v.count));
    const total = counted.length ? counted.reduce((a, v) => a + v.count, 0) : null;
    // Preferred (worker/job-type-like) facets first; then fewest matching jobs > 0.
    const rank = [preferred ? 0 : 1, total === null ? Infinity : total];
    if (best === null || rank[0] < best.rank[0] || (rank[0] === best.rank[0] && rank[1] < best.rank[1])) {
      best = {
        facetParameter: f.facetParameter,
        values: matching.map((v) => ({ id: v.id, descriptor: v.descriptor, count: Number.isInteger(v.count) ? v.count : null })),
        total,
        rank,
      };
    }
  }
  if (!best) return null;
  const { rank: _rank, ...out } = best;
  return out;
}


function normalizedHintValues(values) {
  return (Array.isArray(values) ? values : [])
    .filter((value) => typeof value === 'string' && value.trim())
    .map((value) => value.trim().toLowerCase());
}

function facetLooksLikeLocation(facet) {
  const identity = `${facet?.facetParameter || ''} ${facet?.descriptor || ''}`.toLowerCase();
  return /location|country|region|state|province|city|remote|geography|geo/.test(identity);
}

function locationValueScore(value, hints) {
  const text = String(value?.descriptor || '').trim().toLowerCase();
  if (!text) return -1;
  const alwaysAllow = normalizedHintValues(hints?.always_allow);
  const allow = normalizedHintValues([...(hints?.allow || []), ...(hints?.positive || [])]);
  const block = normalizedHintValues([...(hints?.block || []), ...(hints?.block_hard || [])]);
  if (block.some((term) => text.includes(term)) && !alwaysAllow.some((term) => text.includes(term))) return -1;
  if (alwaysAllow.some((term) => text.includes(term))) return 3;
  if (allow.some((term) => text.includes(term))) return 2;
  return 0;
}

/**
 * Pick a facet to split a clamped board on, preferring user-configured
 * locations when the caller supplies location_filter hints. A matching
 * location value may be the only useful slice (for example, Toronto among
 * dozens of US cities), so the location-aware path may return one value while
 * the generic fallback retains the historical two-value partition rule.
 */
export function chooseSplitFacet(facets, { exclude = [], locationHints } = {}) {
  const skip = new Set(exclude);
  const candidates = [];
  let best = null;
  for (const facet of Array.isArray(facets) ? facets : []) {
    const facetParameter = facet?.facetParameter;
    if (typeof facetParameter !== 'string' || !facetParameter || skip.has(facetParameter)) continue;
    const values = (Array.isArray(facet.values) ? facet.values : []).filter(
      (v) => typeof v?.id === 'string' && v.id && Number.isInteger(v?.count) && v.count >= 0,
    );
    if (values.length < 2) continue;
    candidates.push({ facet, values });
    const largest = Math.max(...values.map((v) => v.count));
    // Tie-break on value count: a finer partition leaves less to re-split.
    if (best === null || largest < best.largest || (largest === best.largest && values.length > best.values.length)) {
      best = { facetParameter, values, largest };
    }
  }

  if (locationHints && typeof locationHints === 'object') {
    const locationCandidates = candidates
      .filter(({ facet }) => facetLooksLikeLocation(facet))
      .map(({ facet, values }) => ({
        facetParameter: facet.facetParameter,
        values: values
          .map((value) => ({ value, score: locationValueScore(value, locationHints) }))
          .filter(({ score }) => score > 0)
          .sort((a, b) => b.score - a.score || b.value.count - a.value.count)
          .map(({ value }) => value),
      }))
      .filter(({ values }) => values.length > 0);
    if (locationCandidates.length > 0) {
      locationCandidates.sort((a, b) => b.values.length - a.values.length);
      return locationCandidates[0];
    }
  }

  return best ? { facetParameter: best.facetParameter, values: best.values } : null;
}

/**
 * True once a page's oldest unambiguously-dated posting is past the --since window.
 *
 * Undated postings are invisible here. A page of nothing but undated postings
 * never stops pagination (the `dated.length === 0` guard), but a page that
 * mixes stale dated postings with undated ones does — and the undated ones on
 * later pages are then never fetched, even though scan.mjs's date filters
 * would have accepted them. Exported for test-all.mjs, which pins that
 * behaviour so it can't drift without the docs drifting too.
 */
export function pageIsPastWindow(pageJobs, sinceMs) {
  if (typeof sinceMs !== 'number') return false;
  const dated = pageJobs.map((j) => j.postedAt).filter((v) => typeof v === 'number');
  if (dated.length === 0) return false;
  return Math.min(...dated) < sinceMs - EARLY_STOP_MARGIN_MS;
}

// A careers page: `https://{tenant}.{instance}.myworkdayjobs.com[/{locale}]/{site}`.
const CAREERS_RE = /^https:\/\/([\w-]+)\.(wd[\w-]*)\.myworkdayjobs\.com\/(?:[a-z]{2}-[A-Z]{2}\/)?([^/?#]+)/;
// The CXS endpoint itself: `https://{host}.{instance}.myworkdayjobs.com/wday/cxs/{tenant}/{site}[/jobs|/job/...]`.
// This is the *resolved* form, not a careers page — it already carries the
// tenant and site in its path. It also passes CAREERS_RE (same host shape),
// where `([^/?#]+)` captures the literal `wday` as the site and yields a
// nonexistent `/wday/cxs/{tenant}/wday/jobs` endpoint: a live board silently
// reports zero jobs and then reads as unreachable (#3498). Matched first so a
// hand-verified CXS `api:` is honored as written instead of corrupting the entry.
const CXS_RE = /^https:\/\/([\w-]+)\.(wd[\w-]*)\.myworkdayjobs\.com\/wday\/cxs\/([\w-]+)\/([^/?#]+)(?:\/jobs)?(?:[/?#]|$)/;
// A myworkdaysite tenant: `https://{instance}.myworkdaysite.com/recruiting/{tenant}/{site}`.
// Same Workday product, but the tenant lives in the PATH, not the hostname —
// so neither CAREERS_RE nor CXS_RE matches it and every such board silently
// threw "cannot derive CXS endpoint".
const SITE_RE = /^https:\/\/([\w-]+)\.myworkdaysite\.com\/recruiting\/([\w-]+)\/([^/?#]+)/;

function makeEndpoint(origin, tenant, site) {
  return {
    api: `${origin}/wday/cxs/${tenant}/${site}/jobs`,
    // externalPath is relative to the site, not the host root — without the
    // site segment the URL 404s.
    jobBase: `${origin}/${site}`,
    // Same externalPath against the CXS host instead of the careers host
    // returns the posting's DETAIL document (GET, no body). That is the only
    // place a multi-location posting's real places exist — see
    // MULTI_LOCATION_PLACEHOLDER_RE.
    cxsBase: `${origin}/wday/cxs/${tenant}/${site}`,
    origin,
  };
}

// myworkdaysite's public posting path is /recruiting/{tenant}/{site}{externalPath},
// unlike myworkdayjobs' /{site}{externalPath} — so jobBase differs even though
// the CXS shape is identical.
function makeSiteEndpoint(host, tenant, site) {
  const origin = `https://${host}`;
  return {
    api: `${origin}/wday/cxs/${tenant}/${site}/jobs`,
    jobBase: `${origin}/recruiting/${tenant}/${site}`,
    cxsBase: `${origin}/wday/cxs/${tenant}/${site}`,
    origin,
  };
}

function resolveEndpoint(entry) {
  // Try api: first, then careers_url (mirrors greenhouse/ashby), returning the
  // first that matches the Workday tenant pattern. This lets a branded page
  // (e.g. https://www.ptc.com/en/careers) stay as careers_url while the Workday
  // tenant URL is pinned via api: — and, because we fall through on a non-match,
  // a non-Workday api: value doesn't shadow a valid careers_url.
  //
  // Either candidate may be given in either form; whichever matches resolves to
  // the same endpoint, so adding a correct api: never changes what careers_url
  // alone would have produced.
  for (const url of [entry.api, entry.careers_url]) {
    if (typeof url !== 'string' || !url) continue;
    const cxs = url.match(CXS_RE);
    if (cxs) {
      const [, host, instance, tenant, site] = cxs;
      return makeEndpoint(`https://${host}.${instance}.myworkdayjobs.com`, tenant, site);
    }
    const siteMatch = url.match(SITE_RE);
    if (siteMatch) {
      const [, instance, tenant, siteName] = siteMatch;
      return makeSiteEndpoint(`${instance}.myworkdaysite.com`, tenant, siteName);
    }
    const m = url.match(CAREERS_RE);
    if (!m) continue;
    const [, tenant, instance, site] = m;
    return makeEndpoint(`https://${tenant}.${instance}.myworkdayjobs.com`, tenant, site);
  }
  return null;
}

// Workday externalPath is `/job/{Location}/{Title-slug}_{REQ}(-{n})?`. The req token
// is the ANCHORED trailing segment — that anchoring is the whole point.
//
// An earlier version corroborated bulletFields with `externalPath.includes(v)`, which
// is unanchored, and externalPath always embeds the location slug — so bulletFields
// ["Burbank"] against /job/Burbank/Sr-Analyst_10154966 was "corroborated" and returned
// "Burbank" as the requisition id. Two unrelated Burbank reqs then shared an id. The
// check certified exactly the value it was written to exclude.
//
// The token is everything after the FIRST underscore of that segment, the
// boundary workdayDedupKey() uses: Workday title slugs use hyphens, never
// underscores, so an id like "JR_2024_00123" stays whole (taking the LAST
// underscore read it as "00123" while the dedup key read "jr_2024_00123" —
// CodeRabbit, #4076). Hyphens stay in the token too: Walmart posts
// "R-2593225", which an earlier `(?:-\d+)?$` tail cut to "R". Workday's own
// cross-site "-N" repost suffix is stripped by the dedup key's rule. Both
// callers go through reqTokenFromSegment(), so the captured requisitionId and
// the key cannot disagree; the id keeps the ATS's casing, only the key lowercases.
const REQ_TOKEN_CHARS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function reqTokenFromSegment(segment) {
  const underscoreIdx = segment.indexOf('_');
  if (underscoreIdx === -1) return '';
  return stripRepostSuffixKeepCase(segment.slice(underscoreIdx + 1));
}

// Position alone does not identify a req. A segment with no requisition after
// its underscore — `/job/Remote/Data_Scientist` — leaves the word "Scientist",
// and two unrelated postings ending in the same word would share an id and a
// dedup key: the same collision the location slug used to cause, one layer along.
//
// A Workday req id always carries at least one digit (R167982, 10154966, JR113711);
// a title word never does. Validating the token's SHAPE is what separates them, and
// it is why bulletFields corroboration is not needed: the format check is stronger
// than a free-text match against a field with no guaranteed slot. The captured id
// and workdayDedupKey() both go through this check, so neither keys on a word.
const REQ_SHAPE_RE = /\d/;

/** @param {string} segment @returns {string} the validated token, or '' */
function validReqToken(segment) {
  const token = reqTokenFromSegment(segment);
  if (token.length < 3 || !REQ_TOKEN_CHARS_RE.test(token)) return '';
  return REQ_SHAPE_RE.test(token) ? token : '';
}

function reqTokenFromPath(externalPath) {
  if (typeof externalPath !== 'string') return undefined;
  return validReqToken(externalPath.split('/').filter(Boolean).pop() || '') || undefined;
}

// The posting's own token: the same anchored trailing segment, but WITH Workday's
// "-N" repost suffix, because a cross-site repost is a different listing. Used as
// `listingId`, the per-listing key an incremental caller (career-journal) uses to
// recognise a listing it has already processed: the same posting found by two
// keyword searches of one tenant has the same URL and so the same token. Same
// shape check as validReqToken, so a title word is never a key.
function postingTokenFromPath(externalPath) {
  if (typeof externalPath !== 'string') return undefined;
  const segment = externalPath.split('/').filter(Boolean).pop() || '';
  const underscoreIdx = segment.indexOf('_');
  if (underscoreIdx === -1) return undefined;
  const token = segment.slice(underscoreIdx + 1);
  if (token.length < 3 || !REQ_TOKEN_CHARS_RE.test(token) || !REQ_SHAPE_RE.test(token)) return undefined;
  return token;
}

// bulletFields is deliberately NOT consulted. It is tenant-configurable free text
// (location, job family, req number, …) with no guaranteed slot, so it cannot
// identify a req on its own — and as corroboration it added nothing the anchored
// path match had not already established.
function reqFromWorkday(j) {
  return reqTokenFromPath(j.externalPath);
}

// `now`: one reference time for a whole read, so two "Posted Today" rows on different pages get the same date and a
// newest-first list stays in order across pages (the early-stop order check compares them).
function parsePostedOn(label, now = Date.now()) {
  if (!label) return undefined;
  if (/posted\s+today/i.test(label)) return now;
  if (/posted\s+yesterday/i.test(label)) return now - 86_400_000;
  const m = label.match(/posted\s+(\d+)(\+?)\s*day/i);
  if (!m || m[2] === '+') return undefined; // "30+ Days Ago" — unbounded, no usable date
  return now - Number(m[1]) * 86_400_000;
}

// Workday URL path encodes location as /job/{Location-Slug}/{title-slug}.
// Use it as fallback when locationsText is absent (common on some tenants).
function locationFromPath(externalPath) {
  const m = String(externalPath || '').match(/\/job\/([^/]+)\//);
  if (!m) return '';
  let segment;
  try { segment = decodeURIComponent(m[1]); } catch { segment = m[1]; }
  return segment.replace(/-/g, ' ');
}

// A Workday tenant can publish the same requisition under several sites
// (careers page, Indeed feed, Glassdoor feed, ...) — same tenant/instance
// host, different `site` path segment, so normalizeUrlForDedup's per-URL
// comparison never recognizes them as the same posting (#3439). The
// requisition ID is the authoritative identifier, and it's the last
// underscore-delimited segment of the URL's last path component: Workday's
// own title slug uses HYPHENS for spaces ("Staff-Engineer"), never
// underscores, so the FIRST underscore in that segment is always the
// title/requisition-ID boundary — everything after it is the requisition ID
// even when the ID itself contains further underscores (e.g. "JR_2024_00123").
//
// Scoped by hostname, not just the tenant subdomain: hostname already
// encodes both tenant AND instance (tenant.instance.myworkdayjobs.com), and
// two different tenants/instances coincidentally sharing a requisition ID
// string must never collapse to the same key.
//
// Workday appends its own `-2` / `-3` disambiguator to the requisition tail
// when the SAME requisition is the one being republished on a second or
// third site (credit: ronanime-arch, PR #3446 — measured live, one
// requisition filled 3 of 7 results in a sweep). Left un-stripped, that
// disambiguator defeats the entire point of this function: the three sites'
// URLs would each key to a different requisition ID and never collapse.
/**
 * Lowercase a raw requisition token and drop Workday's cross-site repost
 * disambiguator, a trailing `-N`. The suffix is a disambiguator only when two
 * things hold (credit: ronanime-arch, PR #3446):
 *   - N is one or two digits. This is what keeps Walmart's "R-2593225" whole:
 *     a seven-digit tail never splits, so the base check never runs.
 *   - What precedes it is requisition-ID-shaped on its own: a digit, then 2+
 *     trailing digits, underscores allowed. This is what keeps a short "R-25"
 *     whole — its base "r" has no digit.
 *
 * A hyphenated base ("req-271559-1", "jr-017459-2") is admitted too (#3882),
 * but only with a single-digit 1-9 counter, the only values Workday was seen
 * to emit. A tenant numbering its own IDs "req-2026-01".."-12" must not start
 * folding into one key: "-01".."-09" are zero-padded and "-10".."-12" are two
 * digits, so all twelve stay distinct. An unpadded "req-2026-1".."-9" sibling
 * set cannot be told apart from a republish by the ID string alone and does
 * fold — an accepted limitation, see #3882. Bases without a hyphen keep
 * exactly the rule they had, so no key they produced before moves (scan
 * history is re-keyed through workdayDedupKey).
 *
 * Shared with scan.mjs's `requisitionIdForDedup` so that a tracker note which
 * copied the URL tail (`req JR25919-1`) and the URL itself name the same
 * requisition: without one rule for both, the note read as `259191` while the
 * URL read as `25919`, and the already-applied posting was re-queued as a new
 * requisition (PR #4267 review).
 *
 * @param {unknown} raw - Token as found after the URL's `_` or a note's label.
 * @returns {string} Lowercased requisition ID ('' when `raw` is empty).
 */
export function stripWorkdayRepostSuffix(raw) {
  const token = raw == null ? '' : String(raw).toLowerCase();
  return stripRepostSuffixKeepCase(token);
}

// The same rule without the lowercasing, for the captured requisitionId,
// which keeps the ATS's own casing ("R-2593225"). Only the
// dedup key is lowercased.
function stripRepostSuffixKeepCase(token) {
  const m = token.match(/^(.*?)-(\d{1,2})$/);
  if (!m) return token;
  const base = m[1];
  // Case-insensitive: the captured requisitionId keeps the ATS's casing
  // ("R-2593225-1"), so a lowercase-only class would leave its suffix on and
  // the id would disagree with the base posting's (CodeRabbit, #4076). The
  // dedup key arrives lowercased already, so /i changes nothing for it.
  const isDisambiguator = base.includes('-')
    ? /^[a-z-]*\d[a-z0-9_-]*\d{2,}$/i.test(base) && /^[1-9]$/.test(m[2])
    : /^[a-z]*\d[a-z0-9_]*\d{2,}$/i.test(base);
  return isDisambiguator ? base : token;
}

/**
 * Whether a URL points at a Workday-hosted posting.
 *
 * @param {unknown} url
 * @returns {boolean|null} `true`/`false` for a parseable URL, `null` when
 *   `url` is absent or unparseable (no evidence either way).
 */
export function isWorkdayJobUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  return /\.myworkday(jobs|site)\.com$/.test(parsed.hostname.toLowerCase());
}

export function workdayDedupKey(job) {
  // Non-Workday URLs must fall back to normalized-URL dedup, not produce a
  // bogus workday: key just because their last path segment happens to
  // contain an underscore (e.g. a Lever/Greenhouse job whose slug does) —
  // reported by CodeRabbit against this exact function.
  if (!isWorkdayJobUrl(job?.url)) return null;
  const parsed = new URL(job.url);
  const segments = parsed.pathname.split('/').filter(Boolean);
  const lastSegment = segments[segments.length - 1];
  if (!lastSegment) return null;
  // Same validated token as the captured requisitionId; only the key is
  // lowercased. No requisition-shaped token (no underscore, or only a title
  // word after it) means nothing to key on, and URL dedup takes over.
  const reqId = validReqToken(lastSegment).toLowerCase();
  if (!reqId) return null;
  let scope = parsed.hostname.toLowerCase();
  // One myworkdaysite.com host serves many tenants (/recruiting/{tenant}/{site}):
  // scope by the path tenant but not {site}, so one tenant's cross-site reposts
  // still collapse. Colon-free: scan.mjs reads the ID after the second colon.
  if (scope.endsWith('.myworkdaysite.com')) {
    const tenant = parsed.pathname.match(/^\/recruiting\/([\w-]+)\//)?.[1];
    if (!tenant) return null;
    scope += `/recruiting/${tenant.toLowerCase()}`;
  }
  return `workday:${scope}:${reqId}`;
}

// Workday's LIST endpoint answers a posting attached to more than one location
// with a COUNT where every other posting carries a place: `"53 Locations"`. It
// is not a location, and `buildLocationFilter` matches locations by
// case-insensitive substring, so the string contributes nothing to any tier —
// the posting is then judged on `locationHintFromUrl` alone, which carries only
// the posting's PRIMARY location (`/job/USA---Sunnyvale-CA/…`). A role open in
// Sunnyvale AND Austin is therefore invisible to an `allow: [austin]` config
// (#3860).
//
// Measured live on three tenants (60 page-0/1/2 postings each, 2026-09-07):
// placeholders are 53 of 291 postings — crowdstrike 23, nvidia 29, cvshealth 1
// — so this is an ordinary case, not an edge one. Against `allow:
// [united states, usa, remote]`, 23 of those 53 were rejected while a real
// location would have passed; against `allow: [austin, new york]`, 17.
//
// Anchored, and `Locations?` singular-tolerant: it must not fire on a real
// place that merely contains a digit and the word ("100 Locations Plaza").
const MULTI_LOCATION_PLACEHOLDER_RE = /^\s*\d+\s+locations?\s*$/i;
// The " · Remote" withFullyRemote appends. Both the placeholder check and the
// detail enrichment read it with this one pattern so they agree on spacing.
const REMOTE_SUFFIX_RE = /\s*·\s*remote\s*$/i;

/**
 * True when a Workday list location is the count-placeholder rather than a place.
 * Exported for tests/providers/workday-multi-location.test.mjs, which pins the boundary cases.
 *
 * @param {unknown} location - `locationsText` as the list endpoint returned it.
 * @returns {boolean}
 */
export function isMultiLocationPlaceholder(location) {
  if (typeof location !== 'string') return false;
  // A fully-remote count is still a count. The marker is appended before this
  // check; leave it on and the detail GET never runs.
  const bare = location.replace(REMOTE_SUFFIX_RE, '');
  return MULTI_LOCATION_PLACEHOLDER_RE.test(bare);
}

/** Keep the list endpoint's "Fully Remote" on the location string.
 *  Partially Remote is hybrid and stays the city. A place that already says
 *  remote is not doubled.
 *  @param {string} location
 *  @param {unknown} remoteType */
function withFullyRemote(location, remoteType) {
  const fully = typeof remoteType === 'string' && remoteType.trim().toLowerCase() === 'fully remote';
  if (!fully || /remote/i.test(location)) return location;
  return location ? `${location} · Remote` : 'Remote';
}

// How many detail GETs one entry may spend to resolve placeholders — every
// request the tenant sees, retries included, not one per posting. The
// enrichment is one extra GET per placeholder posting, and nvidia ran 29
// placeholders in 60 postings — a 2,000-posting tenant at that rate would add
// ~1,000 requests, which is a different kind of scan than the one the caller
// asked for. The cap bounds that; it is deliberately loud rather than silent
// (see the console.error below), because a silent cap reads as "all locations
// resolved" when it isn't.
const MAX_DETAIL_REQUESTS = 200;

/**
 * The real places behind a multi-location placeholder, from the detail document.
 *
 * Measured on cvshealth/crowdstrike/nvidia (7 of 7 probes, then 53 of 53):
 * `jobPostingInfo.location` holds the primary place and
 * `jobPostingInfo.additionalLocations` the rest, and
 * `1 + additionalLocations.length` equals the number the placeholder announced
 * every single time. `jobPostingInfo.locationsText` does not exist at this
 * level, so there is nothing else to read.
 *
 * Joined with `' · '` — the separator greenhouse/ashby/eightfold/gem/ibm/
 * echojobs already use for exactly this, and the one
 * `normalizeLocationForDedup` (scan.mjs) splits back into a sorted SET, so the
 * order Workday happens to return does not reach a dedupe key.
 *
 * @param {unknown} detail - Parsed detail document.
 * @returns {string} `' · '`-joined places, or '' when the document has none.
 */
export function locationsFromDetail(detail) {
  const info = detail?.jobPostingInfo;
  if (!info || typeof info !== 'object') return '';
  const extra = Array.isArray(info.additionalLocations) ? info.additionalLocations : [];
  const places = [info.location, ...extra]
    .filter((p) => typeof p === 'string' && p.trim() !== '')
    .map((p) => p.trim());
  // Deduped: a tenant that repeats the primary place inside additionalLocations
  // would otherwise ship it twice into a user-visible field.
  return [...new Set(places)].join(' · ');
}

/**
 * The posting's real publication date, from the detail document.
 *
 * The list endpoint offers only `postedOn`, relative prose that `parsePostedOn`
 * turns into a coarse timestamp and that tops out at an unbounded "30+ Days
 * Ago" (→ `undefined`). The detail document carries `jobPostingInfo.startDate`,
 * an absolute date — so a posting we already paid a GET for can be dated
 * exactly instead of approximately.
 *
 * Deliberately stricter than `Date.parse` alone: `Date.parse` falls back to an
 * implementation-defined parse for anything non-ISO, so a tenant emitting some
 * other date format could yield a plausible-looking timestamp on one Node build
 * and NaN on another. Measured on cvshealth/crowdstrike/nvidia, 11 of 11 detail
 * documents returned a bare `YYYY-MM-DD` and none carried a time — but 11 is a
 * small sample and three further tenants could not be measured (their list
 * endpoint answers HTTP 422), so anything that is not an ISO-8601 date is left
 * alone rather than guessed at. `postedAt` then keeps its `parsePostedOn`
 * value, which is the pre-existing behaviour.
 *
 * Note the granularity change this implies for a posting whose `postedOn` said
 * "Posted Today": `Date.now()` becomes that day's UTC midnight, i.e. slightly
 * EARLIER. That cannot cost a posting its place in a `--since` window —
 * `resolveEffectiveAfter` truncates the cutoff to a date and
 * `buildPostedDateFilter` parses it as UTC midnight too (scan.mjs), so both
 * sides of the comparison are day-aligned.
 *
 * A second direction applies to the "Posted 30+ Days Ago" bucket.
 * `parsePostedOn` returns `undefined` for that label, so without enrichment the
 * posting carries no `postedAt` and passes any age-based filter
 * ("don't penalize missing data"). Once `startDate` provides the real date, the
 * posting is accurately dated and a `max_posting_age_days: 30` window can now
 * legitimately exclude it. The "undated passes" rule is a fallback for
 * ignorance, not a policy of inclusion; once the real date is in hand the filter
 * decision is correct, not stricter.
 *
 * @param {unknown} detail - Parsed detail document.
 * @returns {number|undefined} Epoch ms, or undefined when there is no usable date.
 */
export function postedAtFromDetail(detail) {
  const raw = detail?.jobPostingInfo?.startDate;
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  // `YYYY-MM-DD`, or a time form that states its offset (`Z` / `±HH:MM`).
  //
  // The offset is REQUIRED once a time is present, and that is the whole point
  // of this branch: Date.parse resolves a date-only string as UTC, and a
  // date-time carrying Z or an offset as that offset, but a date-time WITHOUT
  // one as the local time of whatever machine is scanning (ECMAScript
  // §21.4.3.2). Measured: `2026-09-04T08:30:00` is 08:30Z on a UTC box, 12:30Z
  // in America/New_York and 2026-09-**03**T23:30Z in Asia/Tokyo — the day
  // itself moves. Since `--since` is compared day-against-day, that would make
  // the same posting eligible on one machine and not on another. Such a string
  // does not say which day it means, so it is left unparsed and `postedAt`
  // keeps its `parsePostedOn` value.
  const shape = /^(\d{4})-(\d{2})-(\d{2})(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2}))?$/.exec(trimmed);
  if (!shape) return undefined;
  // The shape above still admits a date that does not exist, and `Date.parse`
  // does NOT reject those — it rolls them over (`2026-02-30` parses as
  // 2026-03-02; measured on this Node, not assumed). A silently shifted date is
  // worse than no date, so the calendar is checked on the Y-M-D components
  // themselves. Doing it on the components rather than on the parsed timestamp
  // keeps a legitimate offset form like `...T23:00:00-05:00`, whose UTC day is
  // the NEXT one, from being thrown away as a rollover.
  const [, y, m, d] = shape;
  const asUtc = new Date(0);
  // setUTCFullYear, not Date.UTC: Date.UTC maps a year of 0..99 onto 19xx, so
  // Date.UTC(26, ...) is 1926 and the equality check below would reject the
  // perfectly real date `0026-05-05`. Irrelevant to any live job posting, but
  // this reads as a general ISO-8601 check and should not lie about one.
  asUtc.setUTCFullYear(Number(y), Number(m) - 1, Number(d));
  if (asUtc.getUTCFullYear() !== Number(y) || asUtc.getUTCMonth() !== Number(m) - 1 || asUtc.getUTCDate() !== Number(d)) {
    return undefined;
  }
  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : undefined;
}

const UNLOCATED = Symbol('workday.unlocated');
export function parseWorkdayResponse(json, entry, now = Date.now()) {
  const ep = resolveEndpoint(entry);
  const jobBase = ep?.jobBase || '';
  const postings = Array.isArray(json?.jobPostings) ? json.jobPostings : [];
  const jobs = [];
  for (const j of postings) {
    if (j == null) continue;
    if (!j.externalPath || !String(j.title || '').trim()) continue;
    jobs.push({
      title: j.title || '',
      url: jobBase + j.externalPath,
      company: entry.name,
      // The req token, NOT the whole externalPath. externalPath embeds the title
      // slug, so it changes on exactly the title drift this capture exists to survive
      // (Adobe: "Associate--Corporate-Strategy_R167982" -> "Sr-Associate--…_R167982-1"
      // — the path moved, R167982 did not). Abstain when no token is recoverable
      // rather than emitting an unstable key.
      //
      // No externalId: the list API exposes no posting id, and this token is a
      // REQUISITION — every site a req is cross-posted to carries the same one
      // (the "-1"/"-2" suffix stripped above), so it cannot be the per-posting key
      // externalId promises (CodeRabbit, #4297).
      requisitionId: reqFromWorkday(j),
      // Per-listing key for incremental callers (see postingTokenFromPath). Not
      // externalId: that field promises a posting id from the ATS API.
      ...(postingTokenFromPath(j.externalPath) ? { listingId: postingTokenFromPath(j.externalPath) } : {}),
      location: withFullyRemote(j.locationsText || locationFromPath(j.externalPath), j.remoteType),
      postedAt: parsePostedOn(j.postedOn, now),
    });
    // A row listing no location carries no country either, so a country filter never returns it.
    if (!String(j.locationsText ?? '').trim()) Object.defineProperty(jobs[jobs.length - 1], UNLOCATED, { value: true });
  }
  return jobs;
}

/** @type {Provider} */
export default {
  id: 'workday',

  detect(entry) {
    const ep = resolveEndpoint(entry);
    return ep ? { url: ep.api } : null;
  },

  dedupKey: workdayDedupKey,

  requestStats: workdayRequestStats,

  /**
   * Fetch all job postings for a Workday-backed entry, paginating through
   * the tenant's CXS API.
   *
   * Some tenants front their CXS API with Cloudflare bot management (seen
   * live: geico) that 500s requests missing ordinary browser headers — the
   * default UA/accept-language-less request trips it even over plain HTTPS
   * with no other red flags. A real Chrome UA + accept-language + matching
   * origin/referer clears it without needing per-tenant config (same fix
   * as providers/glints.mjs's firewall).
   *
   * @param {{ name?: string, api?: string, careers_url?: string, max_pages?: number }} entry
   * @param {{ fetchJson: (url: string, opts?: object) => Promise<any>, sinceMs?: number, maxPages?: number, syntheticEntries?: boolean }} ctx
   * @returns {Promise<Array<{title: string, url: string, company: string, location: string, postedAt?: number}>>}
   */
  async fetch(entry, ctx) {
    // Every query stream this read walks (crawl below); a clean read reports them as jobs.readPlan.
    const streamsRead = new Set();
    // Queries that ended on an early stop anywhere in this read: a facet-split slice or the unlocated pass can stop
    // while the root query and the main read report complete (Codex review 2026-12-04).
    let knownStops = 0;
    // Set when any no-search-text stream read here shows a dated block after undated rows (WORKDAY_TWO_BLOCK_MARK).
    let twoBlock = false;
    // The list's stored read plan: a walk gets it in ctx.workdayIncremental.streams, any other read of a list with a
    // nightly walk in ctx.workdayStoredPlan = { streams, confirmPages } (career-journal). confirmPages is the walk's,
    // so a full read judges two-block the way a walk would stop; without one, 1 (the earliest a walk can stop).
    const storedPlan = Array.isArray(ctx?.workdayIncremental?.streams) ? ctx.workdayIncremental.streams
      : Array.isArray(ctx?.workdayStoredPlan?.streams) ? ctx.workdayStoredPlan.streams : null;
    const orderConfirmPages = [ctx?.workdayIncremental?.confirmPages, ctx?.workdayStoredPlan?.confirmPages]
      .find((v) => Number.isInteger(v) && v >= 1) ?? 1;
    // No-search-text streams whose order this read checked to their end; a stored two-block mark is dropped only when
    // the stored plan lists such streams and every one is among them.
    const orderChecked = new Set();
    // Set when a nightly walk passed its limit and the list fell back to its full plan (WORKDAY_WALK_TOO_LONG_MARK).
    let walkTooLong = false;
    // The US filter discovery marks of this read (WORKDAY_US_FACET_MARK_PREFIX ...), added to a clean read's plan.
    const usMarks = new Set();
    const jobs = await (async () => {
    const ep = resolveEndpoint(entry);
    if (!ep) throw new Error(`workday: cannot derive CXS endpoint for ${entry.name}`);
    // Every request below (pages, keyword and facet queries, detail GETs, the dead-board check) shares the
    // process-wide pace, 429 cooldown and breaker.
    const gate = workdayGateFor(ctx);
    if (gate) ctx = gate.wrap(ctx);
    const listedAt = Date.now(); // the reference time for every "Posted N Days Ago" label of this read

    const postOpts = {
      method: 'POST',
      redirect: 'error',
      nodeHttps: workdayUsesNodeHttps(),
      headers: {
        'content-type': 'application/json',
        accept: 'application/json',
        'user-agent': BROWSER_LIKE_USER_AGENT,
        'accept-language': 'en-US,en;q=0.9',
        origin: ep.origin,
        referer: `${ep.jobBase}/`,
      },
    };
    const makeBody = (offset, appliedFacets, searchText = '') => JSON.stringify({ limit: PAGE_SIZE, offset, searchText, appliedFacets });
    const sinceMs = typeof ctx?.sinceMs === 'number' ? ctx.sinceMs : null;
    const maxPages = resolveMaxPages(entry);
    const extraMaxPages = Number.isInteger(entry.extra_query_max_pages) && entry.extra_query_max_pages >= 0
      ? entry.extra_query_max_pages : EXTRA_QUERY_MAX_PAGES;

    // Honor a context page cap — verify-portals' liveness probe sets
    // `ctx.maxPages: 1` so it only needs to know a board is live, not its full
    // count. Without this we'd fetch page 0, then request page 1 and trip the
    // probe's second-request sentinel; fetchJsonWithRetry treats that abort as
    // transient and retries it RETRY_POLICY.retries times (with backoff) before giving up
    // — noisy in the logs and rude to the tenant. Capping here makes workday a
    // "cooperating provider" that stops after one page and reports an exact
    // first-page count. Kept separate from `maxPages` so the entry-cap warning
    // below (pagesToFetch === maxPages) stays quiet. No effect on real scans,
    // which don't set ctx.maxPages.
    const ctxCap = Number.isInteger(ctx?.maxPages) && ctx.maxPages > 0 ? ctx.maxPages : Infinity;

    // Shared across the unfaceted crawl and every slice of ONE query, so its
    // cost is bounded no matter how its facets fan out. Reset per keyword term
    // (each term is its own query with the same caps as the full board).
    const pageBudget = maxPages * SPLIT_PAGE_BUDGET_FACTOR;
    let pagesSpent = 0;
    let budgetExhausted = false;

    /**
     * True when this query hit the CXS offset clamp and can only be finished by
     * splitting it. The tell is the reported total sitting at (or under) the
     * ceiling while the facet counts — which are not clamped — describe a
     * bigger board. A probe (ctx.maxPages) never splits: it asked for one page.
     */
    const isClamped = (total, facets, appliedFacets = {}) => {
      if (ctxCap !== Infinity) return false;
      if (total === null || total > WORKDAY_OFFSET_CEILING) return false;
      const trueTotal = trueTotalFromFacets(facets, { exclude: Object.keys(appliedFacets || {}) });
      return trueTotal !== null && trueTotal > WORKDAY_OFFSET_CEILING;
    };

    /**
     * One paginated pass over a single query — the whole board when
     * `appliedFacets` is empty, otherwise one slice of it.
     *
     * Returns the facets alongside the jobs because the caller needs them to
     * decide whether this query was clamped and, if so, what to split it on.
     */
    const runQuery = async (appliedFacets, searchText = '', prefetched = undefined, streamKey = workdayStreamKey(searchText, appliedFacets)) => {
      pagesSpent++;
      // `prefetched` is the unfiltered page 0 the keyword path already read to
      // learn the board size; reusing it saves one request when the board turns
      // out small enough to fetch whole.
      const first = prefetched !== undefined
        ? prefetched
        : await fetchJsonWithRetry(ctx, ep.api, { ...postOpts, body: makeBody(0, appliedFacets, searchText) }, RETRY_POLICY);
      const jobs = parseWorkdayResponse(first, entry, listedAt);

      const total = typeof first?.total === 'number' ? first.total : null;
      const facets = Array.isArray(first?.facets) ? first.facets : [];
      const firstPostings = Array.isArray(first?.jobPostings) ? first.jobPostings : [];

      // How many pages to fetch in total (including the first, already-fetched
      // one): bounded by `total` when the server reports it, always capped at
      // maxPages. When `total` is absent, only probe further pages if the first
      // one was full — a short first page already means there's nothing more.
      let pagesToFetch = total !== null
        ? Math.min(Math.ceil(total / PAGE_SIZE), maxPages)
        : (firstPostings.length >= PAGE_SIZE ? maxPages : 1);
      pagesToFetch = Math.min(pagesToFetch, ctxCap);

      // Why pagination stopped — drives which warning (if any) fires below.
      // FETCH_ERROR must NOT produce the "raise max_pages" advice: that knob
      // does nothing for a tenant that died on a rate limit rather than hit the cap.
      let stopReason = STOP_REASON.COMPLETE;
      const order = searchText ? null : createOrderWatch(orderConfirmPages);
      order?.page(jobs);
      if (pageIsPastWindow(jobs, sinceMs)) stopReason = STOP_REASON.EARLY_STOP;
      // Only a query without search text can stop: Workday sorts the whole board and a facet slice newest
      // first, but a keyword query by relevance, where a stretch that happens to look ordered proves nothing
      // about the pages after it. The order is still checked, never assumed.
      const knownStop = ctxCap === Infinity && !searchText ? createWorkdayEarlyStop(ctx, streamKey) : null;
      if (stopReason === STOP_REASON.COMPLETE && knownStop?.page(jobs)) stopReason = STOP_REASON.KNOWN_STOP;
      // Some tenants' CXS responses never include postedOn at all (e.g.
      // adventhealth, on every page). Early-stop can't apply then — there's
      // no dated posting to recognize as "past the window".
      const sawAnyDatedPosting = jobs.some((j) => typeof j.postedAt === 'number');

      // Zero dated postings on page 0, --include-undated off, --since-bounded
      // scan: further pagination is pure waste — every posting from this
      // tenant will be dropped downstream as undated regardless of page count
      // (newest-first sort means if the *freshest* postings lack a date, older
      // ones will too). Return page 0's results instead of grinding to maxPages.
      if (stopReason === STOP_REASON.COMPLETE && sinceMs !== null && ctx?.includeUndated !== true
        && !sawAnyDatedPosting && jobs.length > 0) {
        stopReason = STOP_REASON.NO_DATE_SKIP;
      }

      // A clamped query is still worth paginating: everything up to the ceiling
      // is real and distinct, and it is the coverage floor the split builds on.
      // Only the pages *past* the ceiling are duplicates, and `total` being
      // clamped to the ceiling already stops pagination there.
      const clamped = stopReason === STOP_REASON.COMPLETE && isClamped(total, facets, appliedFacets);

      // Sequential, not concurrent (mirrors providers/4dayweek.mjs, thehub.mjs,
      // arbeitnow.mjs, jibeapply.mjs) — a single tenant's API has no reason to
      // receive a burst of parallel requests, and a mid-run failure stops
      // cleanly with whatever pages were already gathered instead of
      // discarding them (Promise.all would fail the whole batch on one error).
      let page = 1;
      // Raw row count of the last page read (before parsing drops rows): a
      // short page is the board's natural end, so it can never be a cap stop.
      let lastRawCount = firstPostings.length;
      // Set when the shared page budget ended pagination: the stopReason stays 'complete' but pages went unread.
      let budgetStop = false;
      if (stopReason === STOP_REASON.COMPLETE) {
        for (; page < pagesToFetch; page++) {
          if (pagesSpent >= pageBudget) { budgetExhausted = true; budgetStop = true; break; }
          await sleep(INTER_PAGE_DELAY_MS, ctx);
          pagesSpent++;
          let json;
          try {
            json = await fetchJsonWithRetry(ctx, ep.api, { ...postOpts, body: makeBody(page * PAGE_SIZE, appliedFacets, searchText) }, RETRY_POLICY);
          } catch (err) {
            const jobsSummary = `${jobs.length}${total !== null ? ` of ${total}` : ''} jobs`;
            // err.attempts (set by fetchJsonWithRetry) is the actual request count —
            // a non-retryable error can end the loop after just one attempt, well
            // short of RETRY_POLICY.retries + 1.
            const attempts = err.attempts ?? RETRY_POLICY.retries + 1;
            console.error(`⚠️  workday: ${entry.name} truncated at ${page + 1} of ${pagesToFetch} pages after ${attempts} attempts (${jobsSummary}): ${err.message}`);
            stopReason = STOP_REASON.FETCH_ERROR;
            break;
          }
          const pageJobs = parseWorkdayResponse(json, entry, listedAt);
          jobs.push(...pageJobs);
          order?.page(pageJobs);
          lastRawCount = Array.isArray(json?.jobPostings) ? json.jobPostings.length : 0;
          if (total === null && lastRawCount < PAGE_SIZE) break; // short page → last page reached
          if (pageIsPastWindow(pageJobs, sinceMs)) { stopReason = STOP_REASON.EARLY_STOP; break; }
          if (knownStop?.page(pageJobs)) { stopReason = STOP_REASON.KNOWN_STOP; break; }
        }
        // A cap stop needs a full last page and the entry's own cap, not a
        // probe's ctx.maxPages (verify-portals/discover-ats probe with 1).
        if (stopReason === STOP_REASON.COMPLETE && page === pagesToFetch && pagesToFetch === maxPages
          && lastRawCount >= PAGE_SIZE && ctxCap === Infinity) {
          stopReason = STOP_REASON.CAP;
        }
      }

      if (order?.twoBlock) twoBlock = true;
      // Order checked to the stream's end: not a probe (ctx.maxPages), not cut by the page budget, and not a clamped
      // query (its pages end at the offset ceiling, short of the list's end).
      if (order && ctxCap === Infinity && stopReason === STOP_REASON.COMPLETE && !budgetStop && !clamped) orderChecked.add(streamKey);
      if (stopReason === STOP_REASON.KNOWN_STOP) knownStops++;
      return { jobs, total, facets, stopReason, clamped };
    };

    /**
     * One complete query: the unfaceted pass plus, when it comes back clamped,
     * the facet split. `searchText` '' is the whole board; a keyword term runs
     * the identical path, so a clamped keyword result is split the same way.
     */
    const crawl = async (searchText, prefetched, baseFacets = {}, streamTag = '') => {
      pagesSpent = 0;
      budgetExhausted = false;
      // A facet-split slice is part of this stream: its rows are a subset of the stream's list.
      const streamKey = workdayStreamKey(searchText, baseFacets, streamTag);
      streamsRead.add(streamKey);
      const root = await runRoot(() => runQuery(baseFacets, searchText, prefetched, streamKey));
      const label = searchText ? `${entry.name} [searchText=${JSON.stringify(searchText)}]` : entry.name;

      // Set when the split ran out of depth, slices, or splittable facets with
      // part of the board still unreached — the difference between "this is the
      // whole board" and "this is as much of it as we could get".
      let splitIncomplete = false;
      // Distinguishes the two ways a split can stay incomplete: a fixed bound
      // (slice/depth/facet budget) versus a transient fetch failure. Retrying a
      // structural exhaustion just re-runs the same slices into the same wall —
      // only a transient one is worth scan-ats-full.mjs's sequential retry pass.
      let splitStructural = false;
      let slicesSpent = 0;
      let jobs = root.jobs;

      if (root.clamped) {
        // Slices overlap wherever a posting carries several values of the split
        // facet, and every slice re-includes what the unfaceted page 0 already
        // returned, so the union is deduped on the posting URL. Only the split
        // path dedups: an unclamped tenant returns exactly what it paginated.
        const seen = new Set();
        const out = [];
        const absorb = (pageJobs) => {
          for (const job of pageJobs) {
            if (seen.has(job.url)) continue;
            seen.add(job.url);
            out.push(job);
          }
        };

        /**
         * Absorb one query's jobs and, when it came back clamped, recurse into a
         * facet that partitions it. `applied` accumulates the filters, `excluded`
         * the facet parameters already spent — without which the next level would
         * keep re-deriving the same partition.
         */
        const split = async (result, applied, depth, excluded) => {
          absorb(result.jobs);
          // A slice that stopped early is not a slice that finished. `clamped` is
          // only ever true for stopReason 'complete', so without this the
          // `!result.clamped` return below absorbs a slice's partial jobs and
          // reports the board recovered — the one thing this path exists to
          // avoid. 'early-stop' (and 'no-date-skip', which only drops postings
          // the sweep would discard anyway) stay exempt: those slices are
          // genuinely done for this sweep's purposes.
          //
          // 'cap' only counts against an UNCLAMPED query, matching the entry-cap
          // warning below. A clamped query reports total at the ceiling, which is
          // exactly maxPages * PAGE_SIZE, so it always ends at the cap — that is
          // the clamp being detected, not pages going unread, and it is what the
          // split then recovers. Tagging it would put "(still incomplete)" on
          // every clamped board and say nothing.
          if (result.stopReason === STOP_REASON.FETCH_ERROR) {
            splitIncomplete = true; // transient — worth a retry
          } else if (result.stopReason === STOP_REASON.CAP && !result.clamped) {
            splitIncomplete = true;
            splitStructural = true; // a fixed bound (max_pages), retrying reaches it again
          }
          if (!result.clamped) return;

          if (depth >= MAX_SPLIT_DEPTH) { splitIncomplete = true; splitStructural = true; return; }
          const facet = chooseSplitFacet(result.facets, {
            exclude: excluded,
            locationHints: ctx?.locationHints,
          });
          if (!facet) { splitIncomplete = true; splitStructural = true; return; }

          // Upstream (#3875 follow-up): a chosen facet that covers materially
          // less than the board leaves postings no slice requests. The bar is
          // the spread across the other counted facets (ordinary disagreement).
          const chosenCoverage = facet.values.reduce((sum, v) => sum + v.count, 0);
          const trueTotal = trueTotalFromFacets(result.facets, { exclude: Object.keys(applied) });
          if (trueTotal !== null) {
            const others = [];
            for (const f of Array.isArray(result.facets) ? result.facets : []) {
              if (f?.facetParameter === facet.facetParameter) continue;
              if (Object.prototype.hasOwnProperty.call(applied, f?.facetParameter)) continue;
              const coverage = facetCoverage(f);
              if (coverage !== null) others.push(coverage);
            }
            const spread = others.length > 0 ? Math.max(...others) - Math.min(...others) : 0;
            if (trueTotal - chosenCoverage > spread) { splitIncomplete = true; splitStructural = true; }
          }

          for (const value of facet.values) {
            if (slicesSpent >= MAX_SPLIT_SLICES) { splitIncomplete = true; splitStructural = true; break; }
            if (pagesSpent >= pageBudget) { splitIncomplete = true; splitStructural = true; break; }
            slicesSpent++;
            await sleep(INTER_PAGE_DELAY_MS, ctx);
            const nextApplied = { ...applied, [facet.facetParameter]: [value.id] };
            // runQuery()'s page-0 fetch is unguarded — fine for the one page-0 of
            // an ordinary board, but here it runs once per slice against a tenant
            // that is by definition large, which is where a WAF or rate limiter
            // lives. Letting it throw would abandon the whole tenant including
            // the unfaceted crawl already absorbed into `out`, so a dead slice
            // becomes an incomplete split and the rest of the partition is still
            // tried. Same accounting as a slice that died mid-pagination.
            let sliceResult;
            try {
              sliceResult = await runQuery(nextApplied, searchText, undefined, streamKey);
            } catch (err) {
              const attempts = err.attempts ?? RETRY_POLICY.retries + 1;
              console.error(`⚠️  workday: ${label} slice ${facet.facetParameter}=${value.id} failed on its first page after ${attempts} attempts: ${err.message}`);
              splitIncomplete = true;
              continue;
            }
            await split(
              sliceResult,
              nextApplied,
              depth + 1,
              [...excluded, facet.facetParameter],
            );
          }
        };

        await split(root, baseFacets, 0, Object.keys(baseFacets));
        jobs = out;

        // Distinct from the cap warning below: nothing about this tenant's entry
        // can be edited to fix it, and the count that matters is what the split
        // recovered on top of the ceiling.
        const short = splitIncomplete || budgetExhausted ? ' (still incomplete)' : '';
        console.error(`⚠️  workday: ${label} offset-clamped at ${WORKDAY_OFFSET_CEILING} — recovered ${jobs.length} jobs via ${slicesSpent} facet slices${short}`);
      }
      return { root, jobs, splitIncomplete, splitStructural, budgetExhausted };
    };

    /**
     * Upstream's dead-board check on the unfiltered page 0: a 422/401/403 from
     * the CXS API plus a maintenance careers page means the tenant is gone, so
     * it is reported as 404 rather than as a transient failure.
     */
    async function runRoot(fn) {
      try {
        return await fn();
      } catch (err) {
        if (CONFIRMED_DEAD_API_STATUSES.has(err.status) && await confirmDeadViaCareersPage(ep, ctx)) {
          const notFound = new Error(`workday: ${entry.name} confirmed dead (maintenance page)`);
          notFound.status = 404;
          throw notFound;
        }
        throw err;
      }
    }

    /**
     * The nightly incremental read (ctx.workdayIncremental = { beforeMs, confirmPages }, career-journal plan
     * 2026-12-04): walks one no-search-text query newest first from offset 0 and stops after `confirmPages` pages in
     * a row on which every row is dated older than `beforeMs`. Order and known ids are not needed: a page counts as
     * old only when all of its rows are, so an old pinned row cannot end the walk and a new row anywhere on a page
     * keeps it going. A row without a usable date ("Posted 30+ Days Ago", or no label) never counts as old: some
     * lists start a second newest-first block after the 30+ block (BeOne Medicines, 2026-12-04). Every row read is
     * returned (filtered by `keep`); titles are judged downstream like a whole-board read. Returns null when the walk
     * cannot finish (failed page, or too long: past `walkLimit` rows, the offset ceiling or the page cap, which also
     * sets `walkTooLong`): the caller then runs its full plan.
     * @param {Record<string, string[]>} applied
     * @param {any} prefetched unfiltered page 0 already in hand, for a walk over the whole board
     * @param {(job: any) => boolean} keep
     */
    const walkNewest = async (applied, prefetched, keep = () => true) => {
      const before = Number(incremental.beforeMs);
      const confirm = Number.isInteger(incremental.confirmPages) && incremental.confirmPages >= 1 ? incremental.confirmPages : EARLY_STOP_CONFIRM_PAGES;
      const rows = [];
      let total = null;
      let run = 0;
      let walked = 0;
      // A walk that reads more than walkLimit rows of its stream before it ends is too long, even mid-page.
      const tooLong = () => { walkTooLong = true; return null; };
      const order = createOrderWatch(confirm);
      for (let page = 0; ; page++) {
        if (page >= maxPages || walked >= walkLimit) return tooLong();
        let json;
        if (page === 0 && prefetched !== undefined) json = prefetched;
        else {
          await sleep(INTER_PAGE_DELAY_MS, ctx);
          try {
            json = await fetchJsonWithRetry(ctx, ep.api, { ...postOpts, body: makeBody(page * PAGE_SIZE, applied) }, RETRY_POLICY);
          } catch (err) {
            console.error(`⚠️  workday: ${entry.name} incremental walk failed at page ${page + 1} (${err.message}); reading the full plan`);
            return null;
          }
        }
        if (page === 0 && typeof json?.total === 'number' && json.total > 0) total = json.total;
        const pageJobs = parseWorkdayResponse(json, entry, listedAt);
        order.page(pageJobs);
        if (order.twoBlock) twoBlock = true;
        for (const job of pageJobs) if (keep(job)) rows.push(job);
        const raw = Array.isArray(json?.jobPostings) ? json.jobPostings.length : 0;
        walked += raw;
        if (raw < PAGE_SIZE || (total !== null && (page + 1) * PAGE_SIZE >= total)) {
          // A list that ends at the offset ceiling may be clamped (Workday reports total 2000 for a bigger list):
          // the walk did not reach its end, so the full plan (with its facet split) reads it.
          if ((page + 1) * PAGE_SIZE >= WORKDAY_OFFSET_CEILING || walked > walkLimit) return tooLong();
          return { rows, pages: page + 1 };
        }
        const old = pageJobs.length > 0 && pageJobs.every((job) => typeof job?.postedAt === 'number' && job.postedAt < before);
        run = old ? run + 1 : 0;
        if (run >= confirm) return walked > walkLimit ? tooLong() : { rows, pages: page + 1 };
      }
    };
    /** Rows of several walks, deduped, enriched and marked as an incremental (early_stopped) read of `streams`. */
    const finishIncremental = async (walks, streams, extra = {}) => {
      const seen = new Set();
      const out = [];
      for (const walk of walks) for (const job of walk.rows) {
        const key = workdayDedupKey(job) ?? job.url;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(job);
      }
      await enrichPlaceholders(out);
      for (const key of streams) streamsRead.add(key);
      out.keywordSearch = { mode: 'incremental', pages: walks.reduce((sum, walk) => sum + walk.pages, 0), ...extra };
      markCollection(out, 'early_stopped');
      return out;
    };
    const incremental = ctxCap === Infinity && Number.isFinite(Number(ctx?.workdayIncremental?.beforeMs)) ? ctx.workdayIncremental : null;
    /**
     * The nightly walk on a recorded US value (recordedUsFacet): the US slice newest first from its own page 0, plus
     * the unlocated walk over the whole board when the plan says the board has such postings. Returns { out } when
     * the walk finished, { stale: true } when the value no longer answers (non-transient error, total 0, value gone
     * from the response's facets) and { stale: false } when a walk could not finish (failed page or too long).
     * @param {{ facetParameter: string, id: string, unlocated: boolean }} rec
     */
    async function walkRecordedUs(rec) {
      const applied = { [rec.facetParameter]: [rec.id] };
      let page0;
      try {
        page0 = await fetchJsonWithRetry(ctx, ep.api, { ...postOpts, body: makeBody(0, applied) }, RETRY_POLICY);
      } catch (err) {
        const status = err?.status;
        const stale = typeof status === 'number' && status >= 400 && status < 500 && status !== 429;
        console.error(`ℹ️  workday: ${entry.name} recorded US filter ${rec.facetParameter}=${rec.id} failed (${err.message}); ${stale ? 'finding it again' : 'reading the full plan'}`);
        return { stale };
      }
      const total = typeof page0?.total === 'number' ? page0.total : null;
      if (!(total > 0) || !facetValueIds(page0?.facets, rec.facetParameter).includes(rec.id)) {
        console.error(`ℹ️  workday: ${entry.name} recorded US filter ${rec.facetParameter}=${rec.id} no longer answers (total ${total ?? '?'}); finding it again`);
        return { stale: true };
      }
      const main = await walkNewest(applied, page0);
      const unlocated = main && rec.unlocated ? await walkNewest({}, undefined, (job) => job[UNLOCATED] === true) : null;
      if (!main || (rec.unlocated && !unlocated)) {
        console.error(`ℹ️  workday: ${entry.name} incremental walk could not finish${walkTooLong ? ` within ${walkLimit} postings` : ''}; reading the full plan`);
        return { stale: false };
      }
      const stats = detailStats();
      stats.usFacetBoards++;
      if (rec.unlocated) stats.unlocatedBoards++;
      usMarks.add(workdayUsFacetMark(rec.facetParameter, rec.id));
      usMarks.add(rec.unlocated ? WORKDAY_UNLOCATED_YES_MARK : WORKDAY_UNLOCATED_NO_MARK);
      const streams = [workdayStreamKey('', applied), ...(unlocated ? [workdayStreamKey('', {}, 'unlocated')] : [])];
      const out = await finishIncremental([main, ...(unlocated ? [unlocated] : [])], streams, { boardTotal: total });
      const usFacet = { name: rec.facetParameter, value: chooseUsCountryFacet(page0.facets)?.id === rec.id ? chooseUsCountryFacet(page0.facets).descriptor : rec.id,
        count: total, unlocatedOnBoard: rec.unlocated ? null : 0, unlocatedFound: unlocated ? unlocated.rows.length : 0, recorded: true };
      out.usFacet = usFacet;
      out.keywordSearch = { ...out.keywordSearch, usFacet };
      return { out };
    }
    // How far a walk may go, in rows of the walked stream (ctx.workdayIncremental.maxPostings, capped at the offset
    // ceiling). Every list is walked whatever its size (newest first even at 4000+ postings, PACS Group 2026-12-04);
    // only a list that adds more than this between reads (O'Reilly, Dollar Tree, CVS, ...: hundreds a day) stops
    // there and reads its full plan, marked WORKDAY_WALK_TOO_LONG_MARK.
    const walkLimit = Number.isInteger(incremental?.maxPostings) && incremental.maxPostings > 0
      ? Math.min(incremental.maxPostings, WORKDAY_OFFSET_CEILING) : WORKDAY_OFFSET_CEILING;

    const keywords = ctxCap === Infinity ? resolveKeywords(entry) : [];
    if (keywords.length > 0) {
      const minTotal = resolveKeywordMinTotal(entry);
      // A nightly walk whose stored plan records the board's US value and its unlocated answer starts on the US
      // slice: no unfiltered page 0, no country probe. A value that no longer answers (a 4xx, total 0, or the value
      // missing from the response's facets) sends the read to the discovery below, which walks and records fresh
      // marks; a walk that fails or runs too long reads the full plan after the discovery, as the walk below does.
      const recorded = incremental && usFacetEnabled(entry) ? recordedUsFacet(incremental.streams) : null;
      let walkDone = false;
      if (recorded) {
        const outcome = await walkRecordedUs(recorded);
        if (outcome.out) return outcome.out;
        walkDone = !outcome.stale;
      }
      // Learn the board size from the unfiltered page 0 (reported in the
      // keywordSearch marker even when no threshold is set).
      const firstPage = await runRoot(() => fetchJsonWithRetry(ctx, ep.api, { ...postOpts, body: makeBody(0, {}) }, RETRY_POLICY));
      let boardTotal = typeof firstPage?.total === 'number' ? firstPage.total : null;
      // A clamped total (2000 with bigger facet sums) understates the board.
      const facetTotal = trueTotalFromFacets(Array.isArray(firstPage?.facets) ? firstPage.facets : []);
      if (boardTotal !== null && facetTotal !== null && facetTotal > boardTotal) boardTotal = facetTotal;
      // The board's US country value, when it has one: every query below carries it (CXS ANDs facet parameters),
      // and the board is then the US slice, sized by that value's count. Page 0 in hand is unfiltered, so a whole
      // read of the US slice starts again from its own page 0.
      const us = usFacetEnabled(entry) ? chooseUsCountryFacet(firstPage?.facets) : null;
      const baseFacets = us ? { [us.facetParameter]: [us.id] } : {};
      const wholeBoardTotal = boardTotal;
      if (us) boardTotal = us.count;
      const usFacet = us ? { name: us.facetParameter, value: us.descriptor, count: us.count, unlocatedOnBoard: 0, unlocatedFound: 0 } : null;
      const stats = detailStats();
      // Postings that list no location carry no country, so the US filter never returns them. One probe counts
      // the postings carrying ANY country (every value of the facet, ORed); the difference to the whole board is
      // how many list none. A probe that fails or reports no usable total counts as "some": never a silent loss.
      let unlocatedOnBoard = 0;
      let probeFailed = false;
      if (us) {
        stats.usFacetBoards++;
        const allIds = facetValueIds(firstPage?.facets, us.facetParameter);
        await sleep(INTER_PAGE_DELAY_MS, ctx);
        let probe = null;
        try {
          probe = await fetchJsonWithRetry(ctx, ep.api, { ...postOpts, body: makeBody(0, { [us.facetParameter]: allIds }) }, RETRY_POLICY);
        } catch (err) {
          probeFailed = true;
          console.error(`⚠️  workday: ${entry.name} country probe failed (${err.message}); reading unlocated postings anyway`);
        }
        let located = typeof probe?.total === 'number' ? probe.total : null;
        const probeFacetTotal = trueTotalFromFacets(Array.isArray(probe?.facets) ? probe.facets : [], { exclude: [us.facetParameter] });
        if (located !== null && probeFacetTotal !== null && probeFacetTotal > located) located = probeFacetTotal;
        unlocatedOnBoard = Number.isInteger(wholeBoardTotal) && located !== null ? Math.max(0, wholeBoardTotal - located) : 1;
        usFacet.unlocatedOnBoard = unlocatedOnBoard;
        if (unlocatedOnBoard > 0) stats.unlocatedBoards++;
        console.error(`ℹ️  workday: ${entry.name} US filter ${us.facetParameter}=${JSON.stringify(us.descriptor)} (${us.count ?? '?'} of ${firstPage?.total ?? '?'} jobs, ${unlocatedOnBoard} without a location)`);
      } else stats.usFacetAbsent++;
      // What the discovery learned, for the next nightly walk (a failed probe records no unlocated answer, so that
      // walk runs the discovery again).
      if (us) {
        usMarks.add(workdayUsFacetMark(us.facetParameter, us.id));
        if (!probeFailed) usMarks.add(unlocatedOnBoard > 0 ? WORKDAY_UNLOCATED_YES_MARK : WORKDAY_UNLOCATED_NO_MARK);
      } else if (usFacetEnabled(entry)) usMarks.add(WORKDAY_US_FACET_NONE_MARK);
      // Nightly incremental read: the US slice (or the whole board) newest first, plus the unlocated postings from
      // the whole board when the board has any. The student facet and keyword passes run only on full-read nights.
      // A walk that passes walkLimit stops there and the full plan runs (see walkNewest).
      if (incremental && !walkDone) {
        const main = await walkNewest(baseFacets, us ? undefined : firstPage);
        const unlocated = main && us && unlocatedOnBoard > 0 ? await walkNewest({}, firstPage, (job) => job[UNLOCATED] === true) : null;
        if (main && (!us || unlocatedOnBoard === 0 || unlocated)) {
          const streams = [workdayStreamKey('', baseFacets), ...(unlocated ? [workdayStreamKey('', {}, 'unlocated')] : [])];
          const out = await finishIncremental([main, ...(unlocated ? [unlocated] : [])], streams, { boardTotal });
          if (usFacet) {
            usFacet.unlocatedFound = unlocated ? unlocated.rows.length : 0;
            out.usFacet = usFacet;
            out.keywordSearch = { ...out.keywordSearch, usFacet };
          }
          return out;
        }
        console.error(`ℹ️  workday: ${entry.name} incremental walk could not finish${walkTooLong ? ` within ${walkLimit} postings` : ''}; reading the full plan`);
      }
      /**
       * The same student queries without the country filter, keeping only rows that list no location, added to
       * `jobs` (deduped). Only on a US board that has such postings. A failed pass marks the read cut short.
       */
      /**
       * Reads each item's page 0 under its own filter, for two decisions. (1) Bound: a keyword item marked `bounded`
       * whose page 0 says it costs more than `extraMaxPages` more pages is left out (listed in `skipped`); these are
       * the extra queries (the term beside the facet, the unfiltered unlocated pass), never a board's main reads.
       * (2) Whole read: once the pages the kept items still cost (plus one per item not yet read) reach
       * `wholePages`, stops and says so: the caller reads the whole board instead, which holds every posting the
       * items would find. `wholePages` null = no whole read possible. The pages read are returned for runQueries,
       * so none is read twice. A failed page or a missing total keeps the item and stops the whole-read weighing.
       */
      const prefetchOrWhole = async (items, wholePages) => {
        const prefetched = new Map();
        const skipped = [];
        let weigh = wholePages !== null && entry.keyword_full_read_when_cheaper !== false;
        if (!weigh && !items.some((item) => item.bounded)) return { prefetched, whole: false, skipped };
        let pagesLeft = 0;
        for (const [index, item] of items.entries()) {
          await sleep(INTER_PAGE_DELAY_MS, ctx);
          let first;
          try {
            first = await fetchJsonWithRetry(ctx, ep.api, { ...postOpts, body: makeBody(0, item.applied, item.searchText) }, RETRY_POLICY);
          } catch {
            weigh = false;
            continue;
          }
          prefetched.set(item.key, first);
          const total = typeof first?.total === 'number' ? first.total : null;
          if (total === null) { weigh = false; continue; }
          const more = Math.max(0, Math.ceil(total / PAGE_SIZE) - 1);
          if (item.bounded && item.searchText && more > extraMaxPages) {
            skipped.push(item.key);
            continue;
          }
          pagesLeft += more;
          if (weigh && pagesLeft + items.length - index - 1 >= wholePages) return { prefetched, whole: true, item, skipped };
        }
        return { prefetched, whole: false, skipped };
      };
      /** Pages a whole read of a board of `total` postings costs (page 0 in hand or not); null when it cannot be read whole. */
      const wholeReadPages = (total, pageInHand) => (Number.isInteger(total) && total < WORKDAY_OFFSET_CEILING
        && Math.ceil(total / PAGE_SIZE) <= maxPages
        ? (pageInHand ? Math.max(0, Math.ceil(total / PAGE_SIZE) - 1) : Math.max(1, Math.ceil(total / PAGE_SIZE)))
        : null);
      const addUnlocated = async (jobs, items) => {
        if (!us) return jobs;
        let failed = probeFailed;
        if (unlocatedOnBoard > 0) {
          const plain = items.map((item) => ({ ...item, key: `unlocated:${item.key}`, applied: withoutCountry(item.applied), prefetched: undefined, bounded: true, streamTag: 'unlocated' }));
          // The unfiltered queries can be broad ("intern" matches "internal" worldwide); the unfiltered board, whose
          // page 0 is in hand, holds every unlocated posting they would find.
          const pre = await prefetchOrWhole(plain, wholeReadPages(wholeBoardTotal, true));
          const res = pre.whole
            ? await runQueries([{ key: 'unlocated:board', searchText: '', applied: {}, prefetched: firstPage, streamTag: 'unlocated' }])
            : await runQueries(plain.filter((item) => !pre.skipped.includes(item.key)).map((item) => ({ ...item, prefetched: pre.prefetched.get(item.key) })));
          if (pre.skipped.length > 0) {
            usFacet.skippedBroad = pre.skipped.map((key) => key.replace(/^unlocated:/, ''));
            console.error(`ℹ️  workday: ${entry.name} unlocated pass left out ${JSON.stringify(usFacet.skippedBroad)} (over ${extraMaxPages} more pages unfiltered)`);
          }
          const seen = new Set(jobs.map((job) => workdayDedupKey(job) ?? job.url));
          for (const job of res.out) {
            if (!job[UNLOCATED]) continue;
            const key = workdayDedupKey(job) ?? job.url;
            if (seen.has(key)) continue;
            seen.add(key);
            jobs.push(job);
            usFacet.unlocatedFound++;
            stats.unlocatedFound++;
          }
          if (res.fetchFailed || res.truncated) failed = true;
          // The list total describes the US slice only; with rows from outside it, it no longer matches the count.
          if (usFacet.unlocatedFound > 0) delete jobs.boardTotal;
        }
        if (failed) {
          jobs.workdayTruncated = jobs.workdayTruncated ?? WORKDAY_TRUNCATED_REASON.TRANSIENT;
          jobs.truncated = jobs.truncated ?? { reason: 'incomplete', fetched: jobs.length };
          delete jobs.collection;
          delete jobs.boardTotal;
        }
        jobs.usFacet = usFacet;
        if (jobs.keywordSearch) jobs.keywordSearch = { ...jobs.keywordSearch, usFacet };
        return jobs;
      };
      const withoutCountry = (applied) => {
        const out = { ...applied };
        if (us) delete out[us.facetParameter];
        return out;
      };
      const wholeRead = async () => {
        const full = await finishFull(await crawl('', us ? undefined : firstPage, baseFacets));
        return addUnlocated(full, studentItems(baseFacets));
      };
      // The site's own job-type tag first; keyword search only when no facet
      // value looks like a student tag, or the tag holds nothing.
      const facet = entry.facet !== false
        ? chooseStudentFacet(firstPage?.facets, buildFacetValuesMatcher(resolveFacetValues(entry)))
        : null;
      // No page-0 board skip: the request sets no date sort, so an old-looking page 0 cannot prove that a fresh
      // posting is not on a later page (Codex review 2026-12-04). Early stop happens only while walking pages.
      // A whole-board read replaces the filtered read only when the whole board fits under max_pages; a capped
      // board read would lose postings the filtered read finds (Codex review 2026-12-04).
      const boardFitsCap = Number.isInteger(boardTotal) && Math.ceil(boardTotal / PAGE_SIZE) <= maxPages;
      // Unknown total counts as big. Small board → the full fetch below, from
      // the page already in hand. So does a board whose remaining pages cost no
      // more requests than the filtered read would: the whole board holds every
      // posting the facet or the terms would find (Workday throttles per IP).
      // A job-type tag is not applied to every student posting: the 2026-12-04 validation found 23 intern postings
      // on 14 facet-read boards (The Hartford, Graco, TTM, Martin Marietta, …) tagged with another value, all with
      // "Intern" in the title. So the facet query always runs with the first term beside it, merged. Measured on
      // those 14 boards: one term found all 23 at 141 requests where every term cost 200.
      const filteredQueries = facet ? 2 : keywords.length;
      /** The board's student queries under `applied`: the facet query plus the first term, else one per term. */
      function studentItems(applied) {
        return facet
          ? [{ key: facet.facetParameter, searchText: '', applied: { ...applied, [facet.facetParameter]: facet.values.map((v) => v.id) } },
            { key: keywords[0], searchText: keywords[0], applied }]
          : keywords.map((term) => ({ key: term, searchText: term, applied }));
      }
      const cheaperFull = boardFitsCap && entry.keyword_full_read_when_cheaper !== false
        && fullReadIsCheaper(boardTotal, filteredQueries, { pageInHand: !us });
      if (!cheaperFull && (minTotal === null || boardTotal === null || boardTotal > minTotal)) {
        if (facet) {
          // CXS ORs the ids listed under one facetParameter, so one query
          // covers every matching value (verified live: CVS workerSubType
          // [56, 3929] → total 3985).
          // The term beside the facet can be broad: when facet + term cost at least the whole board, read that.
          const items = studentItems(baseFacets).map((item) => (item.searchText ? { ...item, bounded: true } : item));
          const pre = await prefetchOrWhole(items, boardFitsCap ? wholeReadPages(boardTotal, !us) : null);
          if (pre.whole) {
            const full = await wholeRead();
            if (pre.item.searchText) full.broadTerm = pre.item.searchText;
            return full;
          }
          const res = await runQueries(items.filter((item) => !pre.skipped.includes(item.key))
            .map((item) => ({ ...item, prefetched: pre.prefetched.get(item.key) })));
          if (res.perKey[facet.facetParameter] > 0) {
            const descriptors = facet.values.map((v) => v.descriptor);
            if (pre.skipped.length > 0) console.error(`ℹ️  workday: ${entry.name} left out ${JSON.stringify(pre.skipped)} beside the facet (over ${extraMaxPages} more pages)`);
            const marked = await mark(res, { mode: 'facet', terms: 1, boardTotal, perTerm: { [keywords[0]]: res.perKey[keywords[0]] ?? 0 },
              facet: { name: facet.facetParameter, values: descriptors }, ...(pre.skipped.length > 0 ? { skippedBroad: pre.skipped } : {}) });
            return addUnlocated(marked, studentItems(baseFacets));
          }
          console.error(`⚠️  workday: ${entry.name} facet ${facet.facetParameter} returned nothing — falling back to keyword search`);
          // The first term already ran beside the facet: read the other terms and merge.
          // A first term left out as broad is a main read now: read it with the others.
          const restTerms = pre.skipped.includes(keywords[0]) ? keywords : keywords.slice(1);
          const rest = await runQueries(restTerms.map((term) => ({ key: term, searchText: term, applied: baseFacets, prefetched: pre.prefetched.get(term) })));
          const seen = new Set(res.out.map((job) => workdayDedupKey(job) ?? job.url));
          for (const job of rest.out) {
            const key = workdayDedupKey(job) ?? job.url;
            if (!seen.has(key)) { seen.add(key); res.out.push(job); }
          }
          const merged = {
            out: res.out,
            truncated: res.truncated || rest.truncated,
            fetchFailed: res.fetchFailed || rest.fetchFailed,
            structural: res.structural || rest.structural,
            knownStopped: res.knownStopped || rest.knownStopped,
          };
          const perTerm = { [keywords[0]]: res.perKey[keywords[0]] ?? 0, ...rest.perKey };
          return addUnlocated(await mark(merged, { mode: 'keywords', terms: keywords.length, boardTotal, perTerm }),
            keywords.map((term) => ({ key: term, searchText: term, applied: baseFacets })));
        }
        // Workday's search is full text and loose ("intern" also finds "internal" / "international"), so one
        // term can match most of the board. Each term's first page says how many pages it will cost; once the
        // terms still to read would cost at least the rest of the board, the board is read whole instead: it
        // holds every posting the terms would find, it is sorted newest first, and it can stop early.
        const prefetched = new Map();
        const fullRemaining = boardFitsCap && entry.keyword_full_read_when_cheaper !== false && Number.isInteger(boardTotal)
          && boardTotal < WORKDAY_OFFSET_CEILING
          ? (us ? Math.max(1, Math.ceil(boardTotal / PAGE_SIZE)) : Math.max(0, Math.ceil(boardTotal / PAGE_SIZE) - 1))
          : null;
        if (fullRemaining !== null) {
          let termPagesLeft = 0;
          for (const [index, term] of keywords.entries()) {
            await sleep(INTER_PAGE_DELAY_MS, ctx);
            let first;
            try {
              first = await fetchJsonWithRetry(ctx, ep.api, { ...postOpts, body: makeBody(0, baseFacets, term) }, RETRY_POLICY);
            } catch {
              break; // runQueries asks again and reports the failure the usual way
            }
            prefetched.set(term, first);
            const termTotal = typeof first?.total === 'number' ? first.total : null;
            if (termTotal === null) break;
            termPagesLeft += Math.max(0, Math.ceil(termTotal / PAGE_SIZE) - 1);
            const unprobed = keywords.length - index - 1;
            if (termPagesLeft + unprobed >= fullRemaining) {
              const full = await wholeRead();
              full.broadTerm = term;
              return full;
            }
          }
        }
        const res = await runQueries(keywords.map((term) => ({ key: term, searchText: term, applied: baseFacets, prefetched: prefetched.get(term) })));
        return addUnlocated(await mark(res, { mode: 'keywords', terms: keywords.length, boardTotal, perTerm: res.perKey }),
          keywords.map((term) => ({ key: term, searchText: term, applied: baseFacets })));
      }
      return wholeRead();
    }
    if (incremental) {
      const page0 = await runRoot(() => fetchJsonWithRetry(ctx, ep.api, { ...postOpts, body: makeBody(0, {}) }, RETRY_POLICY));
      const main = await walkNewest({}, page0);
      if (main) return finishIncremental([main], [workdayStreamKey('', {})]);
      return finishFull(await crawl('', page0));
    }
    return finishFull(await crawl(''));

    /**
     * Run the normal query once per item (keyword term or facet filter) and
     * merge, deduped on the requisition key (URL when the URL has none), in
     * item order then page order.
     */
    async function runQueries(items) {
      const seen = new Set();
      const out = [];
      const perKey = {};
      let truncated = false;
      let fetchFailed = false;
      let structural = false;
      let knownStopped = false;
      for (const item of items) {
        const what = `${item.searchText ? 'keyword' : 'facet'} ${JSON.stringify(item.key)}`;
        await sleep(INTER_PAGE_DELAY_MS, ctx);
        let res;
        try {
          res = await crawl(item.searchText, item.prefetched, item.applied, item.streamTag);
        } catch (err) {
          const attempts = err.attempts ?? RETRY_POLICY.retries + 1;
          console.error(`⚠️  workday: ${entry.name} ${what} failed on its first page after ${attempts} attempts: ${err.message}`);
          perKey[item.key] = 0;
          fetchFailed = true;
          continue;
        }
        perKey[item.key] = res.jobs.length;
        const sr = res.root.stopReason;
        if ((sr === STOP_REASON.CAP && !res.root.clamped) || res.splitIncomplete || res.budgetExhausted) truncated = true;
        if (sr === STOP_REASON.CAP && !res.root.clamped) {
          console.error(`⚠️  workday: ${entry.name} ${what} truncated at max_pages=${maxPages} (${res.jobs.length}${res.root.total !== null ? ` of ${res.root.total}` : ''} jobs)`);
        }
        if (sr === STOP_REASON.FETCH_ERROR || res.splitIncomplete || res.budgetExhausted) fetchFailed = true;
        if (res.splitStructural || res.budgetExhausted) structural = true;
        if (sr === STOP_REASON.KNOWN_STOP) knownStopped = true;
        for (const job of res.jobs) {
          const key = workdayDedupKey(job) ?? job.url;
          if (seen.has(key)) continue;
          seen.add(key);
          out.push(job);
        }
      }
      return { out, perKey, truncated, fetchFailed, structural, knownStopped };
    }

    async function mark({ out, truncated, fetchFailed, structural, knownStopped }, keywordSearch) {
      await enrichPlaceholders(out);
      out.keywordSearch = keywordSearch;
      if (truncated) out.truncated = { reason: 'incomplete', fetched: out.length };
      if (fetchFailed) {
        out.workdayTruncated = structural ? WORKDAY_TRUNCATED_REASON.STRUCTURAL : WORKDAY_TRUNCATED_REASON.TRANSIENT;
      }
      // Only a clean read is reported, so an incremental caller moves its watermark only then; any cut-short
      // read keeps the signals above and no collection status.
      if (!truncated && !fetchFailed) markCollection(out, knownStopped ? 'early_stopped' : 'complete');
      return out;
    }

    async function finishFull({ root, jobs, splitIncomplete, splitStructural, budgetExhausted }) {
      const { total, stopReason } = root;
      await enrichPlaceholders(jobs);

      // The cap is a safety net, not a working limit — silent by design, but a
      // tenant that actually hits it needs to be surfaced, in one short line
      // (a full-directory scan can hit this on dozens of tenants).
      //
      // "raise max_pages" only applies when `entry` is a real portals.yml
      // tracked_companies entry — there is something to edit. scan-ats-full.mjs's
      // reverse scan synthesizes entries from the external dataset, so there's no
      // portal entry to point at, and no fixed cap can guarantee full coverage of
      // an unbounded company directory anyway; nothing else to suggest there.
      //
      // The branch below used to key on `sinceMs === null` as a proxy for that
      // distinction, which held only because scan-ats-full.mjs was the sole
      // caller setting it. #2418 broke the proxy — `scan.mjs --since` sets
      // ctx.sinceMs too, so a tracked entry lost the actionable half of the
      // message on every --since run (#2495). Provenance is now stated by the
      // caller instead of inferred from an unrelated flag, so a future caller
      // that starts setting sinceMs cannot re-couple the two concerns.
      //
      // Absence means "tracked": scan-ats-full.mjs is the only caller that
      // synthesizes entries AND can reach the cap (discover-ats.mjs and
      // verify-portals.mjs both probe with ctx.maxPages: 1, which never sets
      // stopReason to 'cap'), so it is the one place that opts out.
      const syntheticEntries = ctx?.syntheticEntries === true;
      if (stopReason === STOP_REASON.CAP && !root.clamped) {
        const jobsSummary = `${jobs.length}${total !== null ? ` of ${total}` : ''} jobs`;
        if (!syntheticEntries) {
          console.error(`⚠️  workday: ${entry.name} truncated at max_pages=${maxPages} (${jobsSummary}) — raise max_pages on this entry for more`);
        } else {
          // Workday's CXS backend can report `total` as exactly
          // maxPages*PAGE_SIZE when the real count is far higher (e.g.
          // dickssportinggoods: total=2000, public site lists 7,120; requests
          // at offset 2000/4000 return the same first posting as offset 0).
          // Flag it, don't explain it here. A tenant whose facets prove the
          // clamp takes the facet-split path above instead of this warning.
          const suspectTag = total !== null && total === maxPages * PAGE_SIZE ? ' (total may be Workday-capped, not real)' : '';
          console.error(`⚠️  workday: ${entry.name} truncated at ${maxPages} pages (${jobsSummary})${suspectTag}`);
        }
        // Canonical partial-read signal for scan.mjs (lib/board-truncation.mjs).
        // workdayTruncated is left alone: scan-ats-full.mjs reads its values to
        // decide retries, and a page cap is neither of them. CAP already excludes
        // probes and short last pages (runQuery). A reported total of exactly
        // max_pages x PAGE_SIZE is NOT proof of completion: it is the value
        // Workday's server clamp reports (suspectTag above), so it stays marked,
        // matching the warning.
        if (ctxCap === Infinity) {
          /** @type {any} */ (jobs).truncated = { reason: 'page-cap', fetched: jobs.length, ...(total !== null ? { total } : {}) };
        }
      }
      // 'no-date-skip' hits many tenants in a full-directory scan (a company
      // with several Workday sites, like a1group or ashealthnet, triggers it
      // once per site) — a console.error per hit would repeat thousands of
      // times, so tag the array instead; scan-ats-full.mjs aggregates it into
      // one summary line.
      if (stopReason === STOP_REASON.NO_DATE_SKIP) jobs.workdayNoDateSkip = true;
      // The site's own count for a whole board read to its end, so a caller can
      // tell a board that really shrank from a read that lost rows. A clamped
      // total understates the board, any other stop did not reach the end, and
      // a repeated posting means pages overlapped, so some others were never seen.
      if (total !== null && stopReason === STOP_REASON.COMPLETE && !root.clamped && !splitIncomplete && !budgetExhausted
        && new Set(jobs.map((job) => job.url)).size === jobs.length) {
        jobs.boardTotal = total;
      }
      // 'fetch-error' means retries were exhausted mid-pagination while 19
      // other tenants were hammering the same uplink. scan-ats-full.mjs
      // collects tenants tagged 'transient' and retries them sequentially after
      // the parallel sweep, when the line is quiet — same array-tag pattern as
      // workdayNoDateSkip (no extra per-tenant logging here).
      if (stopReason === STOP_REASON.FETCH_ERROR) jobs.workdayTruncated = WORKDAY_TRUNCATED_REASON.TRANSIENT;
      // A split that could not reach the whole board is the same kind of partial
      // result. Structural causes (slice/depth/facet/page budget exhausted) win
      // over a transient one in the mix — a board that hit MAX_SPLIT_SLICES
      // *and* had one slice die mid-fetch is still a wall a retry can't clear,
      // so scan-ats-full.mjs must not spend a second full split on it.
      if (splitIncomplete || budgetExhausted) {
        jobs.workdayTruncated = (splitStructural || budgetExhausted)
          ? WORKDAY_TRUNCATED_REASON.STRUCTURAL
          : WORKDAY_TRUNCATED_REASON.TRANSIENT;
      }
      // A clean read for an incremental caller (see mark()): the whole board, or the newest part of it down to
      // a page of known listings older than the caller's last complete read.
      if (!splitIncomplete && !budgetExhausted && ctxCap === Infinity) {
        if (stopReason === STOP_REASON.KNOWN_STOP) markCollection(jobs, 'early_stopped');
        else if (stopReason === STOP_REASON.COMPLETE) markCollection(jobs, 'complete');
      }

      return jobs;
    }

      // Resolve `"53 Locations"` placeholders into the real places (#3860). Runs
      // on the FINAL job list, after the facet split has deduped its overlapping
      // slices — enriching before that would pay for the same posting once per
      // slice it appears in.
      //
      // Skipped for a probe (`ctx.maxPages`): verify-portals/discover-ats only
      // need to know the board answers and how many postings page 0 has, and
      // charging a liveness check one GET per multi-location posting would make
      // the probe cost scale with the board instead of staying at one request.
    async function enrichPlaceholders(jobs) {
      if (ctxCap === Infinity) {
        const detailOpts = {
          redirect: 'error',
          nodeHttps: workdayUsesNodeHttps(),
          headers: {
            accept: 'application/json',
            'user-agent': BROWSER_LIKE_USER_AGENT,
            'accept-language': 'en-US,en;q=0.9',
            referer: `${ep.jobBase}/`,
          },
        };
        // A caller that will drop postings on their title (scan.mjs passes its
        // title_filter as ctx.titleWanted) gets no detail GET spent on them: on a
        // large tenant most placeholders belong to titles the scan discards. The
        // whole row is passed too, for a caller whose decision reads more than the title.
        const titleWanted = typeof ctx.titleWanted === 'function' ? ctx.titleWanted : null;
        // An incremental caller (career-journal) passes ctx.isKnownListing: a
        // listing it already processed gets no detail GET. It is still returned,
        // as listed, so the caller's list count stays whole.
        const isKnown = typeof ctx.isKnownListing === 'function' ? ctx.isKnownListing : null;
        const allPlaceholders = jobs.filter((j) => isMultiLocationPlaceholder(j.location));
        const unknownPlaceholders = isKnown ? allPlaceholders.filter((j) => !isKnown(j)) : allPlaceholders;
        const skippedKnown = allPlaceholders.length - unknownPlaceholders.length;
        const placeholders = titleWanted ? unknownPlaceholders.filter((j) => titleWanted(j.title, j)) : unknownPlaceholders;
        const skippedByTitle = unknownPlaceholders.length - placeholders.length;
        const stats = detailStats();
        stats.detailSkippedKnown += skippedKnown;
        stats.detailSkippedNotWanted += skippedByTitle;
        // The detail document lives at the same externalPath under the CXS host.
        // `job.url` is `jobBase + externalPath` (parseWorkdayResponse), so the
        // path is recovered by removing the prefix rather than by re-parsing a
        // URL whose site segment can itself contain slashes. A posting whose URL
        // is not jobBase-relative has no recoverable path and is filtered out
        // HERE rather than skipped inside the loop, so that the "left unresolved
        // by the cap" count below cannot absorb it and report the wrong reason.
        const pending = placeholders.filter((j) => j.url.startsWith(`${ep.jobBase}/`));
        const unaddressable = placeholders.length - pending.length;
        let resolved = 0;
        let redated = 0;
        let failed = 0;
        // Two counters, because a retry is a request the tenant sees but not a
        // posting the caller gets. `requests` is what MAX_DETAIL_REQUESTS bounds
        // — every attempt, retries included — and `attempted` is how far down
        // `pending` the loop reached, which is what "left unresolved" reports.
        // Counting only postings made the cap a per-posting count wearing a
        // request cap's name: with RETRY_POLICY at 3 retries, a tenant answering
        // 503 turned a promised 200 GETs into 800 (measured, not reasoned) —
        // and a failing tenant is exactly where restraint matters most.
        let requests = 0;
        let attempted = 0;
        // Meters the transport itself rather than trusting a post-hoc count:
        // withRetry calls ctx.fetchJson once per attempt, and on a SUCCESSFUL
        // call after a transient failure it reports no attempt count anywhere
        // (`err.attempts` only exists on the error it rethrows). Object.create
        // rather than a spread so anything the caller's ctx carries — including
        // accessors and prototype methods — stays reachable.
        const meteredCtx = Object.create(ctx);
        meteredCtx.fetchJson = (url, opts) => { requests++; stats.detailRequests++; return ctx.fetchJson(url, opts); };
        for (const job of pending) {
          if (requests >= MAX_DETAIL_REQUESTS) break;
          const externalPath = job.url.slice(ep.jobBase.length);
          attempted++;
          // Same politeness as the pagination loop: one tenant, one request at a
          // time, spaced. A burst of same-host GETs is what its WAF watches for.
          if (attempted > 1) await sleep(INTER_PAGE_DELAY_MS, ctx);
          // The last postings under the cap get fewer retries rather than the cap
          // getting more requests: `remaining` is at least 1 (the loop broke
          // otherwise), so this posting spends at most what is left and the
          // documented ceiling holds for every tenant, not just healthy ones.
          const remaining = MAX_DETAIL_REQUESTS - requests;
          const policy = { ...RETRY_POLICY, retries: Math.min(RETRY_POLICY.retries, remaining - 1) };
          // Fetched once and parsed twice: the location and the date both live in
          // this one document, and a second GET for the date would double the
          // cost of the enrichment for a field that is already in hand.
          let detail;
          try {
            detail = await fetchJsonWithRetry(meteredCtx, `${ep.cxsBase}${externalPath}`, detailOpts, policy);
          } catch (err) {
            // Fail soft, per posting. A detail document that 404s, rate-limits or
            // returns something unexpected leaves the placeholder exactly as it
            // was, which is the pre-#3860 behaviour — never a dropped posting and
            // never an empty location, which reads as "location unknown"
            // downstream and would be a worse lie than the count.
            failed++;
            // The shared breaker is open: every further detail GET would be refused the same way.
            if (/** @type {any} */ (err)?.code === BREAKER_OPEN_CODE) break;
            continue;
          }
          const places = locationsFromDetail(detail);
          if (places === '') { failed++; continue; }
          // The list row may already say "5 Locations · Remote". Replacing it
          // with the city would drop the only signal a Remote allow-list sees.
          const wasFullyRemote = typeof job.location === 'string' && REMOTE_SUFFIX_RE.test(job.location);
          job.location = places;
          if (wasFullyRemote && !/remote/i.test(places)) job.location = `${places} · Remote`;
          resolved++;
          // Only on a posting whose location actually resolved: the date is a
          // by-product of a request made for the location, never a reason to make
          // one. A document with no usable startDate leaves postedAt as
          // parsePostedOn left it — an absent date must not erase a present one.
          const started = postedAtFromDetail(detail);
          if (started !== undefined) {
            job.postedAt = started;
            redated++;
          }
        }
        if (allPlaceholders.length > 0) {
          const capped = pending.length > attempted ? `, ${pending.length - attempted} left unresolved by the ${MAX_DETAIL_REQUESTS}-request cap` : '';
          const unreadable = failed > 0 ? `, ${failed} detail document(s) unreadable` : '';
          const unroutable = unaddressable > 0 ? `, ${unaddressable} with no site-relative path` : '';
          // Reported separately from `resolved` because the two can differ: a
          // detail document can carry places but no parseable startDate. Folding
          // them into one number would hide that.
          const dated = redated > 0 ? `, ${redated} dated exactly from the detail document` : '';
          const notWanted = skippedByTitle > 0 ? `, ${skippedByTitle} skipped by the title filter` : '';
          const known = skippedKnown > 0 ? `, ${skippedKnown} already known to the caller` : '';
          console.error(`ℹ️  workday: ${entry.name} resolved ${resolved} of ${placeholders.length} multi-location placeholder(s)${unreadable}${unroutable}${capped}${dated}${notWanted}${known}`);
        }
      }
    }
    })();
    // The plan of a clean read: an incremental caller stores it with the read's watermark and passes it back as
    // ctx.earlyStopStreams, so the next read stops early only on a stream this one read.
    // A read with any early-stopped query is early_stopped, never complete: a caller's last full read moves only on
    // a read that reached the end of every query.
    if (jobs?.collection?.status === 'complete' && knownStops > 0) markCollection(jobs, 'early_stopped');
    // A received mark is dropped only when the stored plan lists no-search-text streams and this read checked the
    // order of every one of them to its end; any other read (a keyword-only plan checks none) carries it forward, so
    // the list does not go back to walking.
    if (!twoBlock && storedPlan?.includes(WORKDAY_TWO_BLOCK_MARK)) {
      const planned = storedPlan.filter(isNoSearchTextStream);
      if (planned.length === 0 || planned.some((key) => !orderChecked.has(key))) twoBlock = true;
    }
    if (twoBlock) streamsRead.add(WORKDAY_TWO_BLOCK_MARK);
    if (walkTooLong) streamsRead.add(WORKDAY_WALK_TOO_LONG_MARK);
    for (const usMark of usMarks) streamsRead.add(usMark);
    if (jobs?.collection) Object.defineProperty(jobs, 'readPlan', { value: { streams: [...streamsRead].sort() }, enumerable: false, configurable: true, writable: true });
    return jobs;
  },
};
