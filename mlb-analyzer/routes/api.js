// @deployed 2026-04-12T18:07:38.335Z
// File encoding: UTF-8 (do not save as Windows-1252)

/**
 * GAME_LOG FIELD SEMANTICS
 *
 * Primary odds (the price you'd actually bet at the venue):
 *   market_away_ml, market_home_ml — venue ML (kalshi if available, else next in priority)
 *   market_total, over_price, under_price — venue totals line + juice
 *   ml_source, total_source — which book provided primary
 *
 * xcheck odds (calibration / divergence detection — NOT used in edge calc as of PR #25):
 *   xcheck_away_ml, xcheck_home_ml — second-source ML for ML divergence flag
 *   xcheck_total, xcheck_over_price, xcheck_under_price — second-source totals
 *   xcheck_ml_source, xcheck_total_source — which book provided xcheck
 *   xcheck must be a DIFFERENT source than primary (PR #21 enforces skip-self).
 *
 * Model output (computed from settings + lineups + odds + park/weather):
 *   model_away_ml, model_home_ml — model's "fair" ML
 *   model_total — model's projected total runs
 *   model values are computed in services/model.js runModel().
 *
 * Provenance / data quality (PR #35):
 *   odds_quality, lineups_quality, weather_quality, scores_quality —
 *     'fresh' | 'stale_within_grace' | 'expired' | 'never_loaded' | 'locked'
 *   *_quality_at — ISO timestamp of last fresh write
 *   Computed lazily on read in GET /api/games/:date.
 *
 * Doubleheader handling (PR #36):
 *   game_id is base 'away-home' for single games, 'away-home-g2' for second leg.
 *   game_number: 1 or 2.
 *   game_pk: statsapi unique identifier; use this for cross-system lookups.
 *
 * Locking:
 *   odds_locked_at — set when game time approaches; price columns frozen after this.
 *   PR #22 introduced label-only refresh on locked rows: source labels and flag
 *   reasons still update; price columns do not.
 *
 * is_postponed: derived boolean (PR #18). True iff both lineup_json arrays are empty
 *   AND away_sp is non-null (game was scheduled and never received lineups).
 */

const express = require('express');
const multer = require('multer');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { parse } = require('csv-parse/sync');
const { q, db, DB_PATH } = require('../db/schema');
const { runParkFactorsJob, runLineupJob, runScoreJob, runOddsJob, getWobaIndex, getSettings, processGameSignals, runRosterJob, runFangraphsRolesJob, runCatcherFramingJob, runCatcherFramingHistJob, runFieldingFrvJob, runPitcherUsageBackfill, detectOpeners, runMorningCaptureJob, nowPtIso, cohortForGameDate } = require('../services/jobs');
const { legOf } = require('../utils/dh-leg');
const { runModel, getSignals, getBatterWoba, getPitcherWoba, buildSpStartIndex, forecastSpIP, buildRosterGatedIdx, getRosterGateStats, weightOr, BATTER_ACT_FULL_WEIGHT_PA } = require('../services/model');
const { parseLineupsHtml, parseScoresJson, makeGameId } = require('../services/scraper');
const { TEAM_SLUGS: FG_TEAM_SLUGS } = require('../services/fangraphs-roles');
const { listSnapshots, readSnapshot, findLatestSnapshot } = require('../services/snapshot');
const { normName, stripSfx, fuzzyLookup, hasTeamTag } = require('../utils/names');
// Display-only near-miss classifier for the batter wOBA-source badge.
// One definition, shared with its test -- see utils/near-miss.js.
// rosterPredicate is no longer used here: the badge's predicate moved to
// services/season-roster.js so it matches pricing. The helper stays in
// utils/near-miss.js for its own test.
const { nearMissFor } = require('../utils/near-miss');
const { seasonRosterSet, onTeamPredicate } = require('../services/season-roster');
const { calcCLV, clvForSignal } = require('../services/clv');
const { windBadge: _windBadge } = require('../utils/wind-badge');
const { pythagWinProb } = require('../utils/pythag-win-prob');
const router = express.Router();

// Shared admin-token middleware: utils/admin-auth.js (moved verbatim
// 2026-10-01 so the top-traders seed router can use the same gate without
// importing this file). Single implementation, imported here.
const { requireAdminToken } = require('../utils/admin-auth');

// Origin allowlist gate for the /upload/* routes the bookmarklet fires
// into. The bookmarklet runs on fangraphs.com; it has no natural path
// to X-Admin-Token in mlb-analyzer's localStorage (different origin).
// Same-origin UI drop-zone uploads also flow through /upload/*.
//
// !!! THIS IS A BAR-RAISER, NOT REAL AUTH. !!!
//
// The Origin header is set by the BROWSER for browser-originated
// requests. A Node.js client, curl with a `-H "Origin: ..."` flag, or
// any non-browser HTTP tool can send whatever Origin string it wants.
// So this middleware prevents:
//   - random cross-origin browser JS on evil.com from POSTing to /upload
//   - drive-by curls that don't set Origin at all
//   - accidental hits from staging/dev environments not on the list
// It does NOT prevent:
//   - a determined attacker with a Node/Python/etc. client sending a
//     forged Origin header
//
// The proper fix (option 2 in the API audit) is a per-session signed
// HMAC token baked into the bookmarklet source, refreshed by an
// owner-authenticated app endpoint. Design doc:
// docs/bookmarklet-signed-token-design.md. This middleware is the
// stopgap until that ships.
//
// Allowed origins:
//   - https://www.fangraphs.com  (bookmarklet, production)
//   - https://fangraphs.com      (bookmarklet, apex variant)
//   - Same-origin (Origin header matches the app's own scheme+host,
//     resolved from the Host header per request — this handles both
//     production render.com and any owner-run dev instance without
//     needing to enumerate them)
//
// The env var ORIGIN_ALLOWLIST_EXTRA can add comma-separated extras
// for one-off dev / staging origins without a code change.
const _BOOKMARKLET_ORIGINS = new Set([
  'https://www.fangraphs.com',
  'https://fangraphs.com',
]);
function requireOriginAllowlist(req, res, next) {
  const origin = req.get('Origin') || '';
  const host = req.get('Host') || '';
  const stamp = new Date().toISOString();
  const ip = req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
  const sameOrigin = origin === 'https://' + host || origin === 'http://' + host;
  const bookmarkletOrigin = _BOOKMARKLET_ORIGINS.has(origin);
  const extras = (process.env.ORIGIN_ALLOWLIST_EXTRA || '')
    .split(',').map(s => s.trim()).filter(Boolean);
  const extraOk = origin && extras.includes(origin);
  if (sameOrigin || bookmarkletOrigin || extraOk) {
    return next();
  }
  console.warn('[origin-allowlist] ' + stamp + ' ip=' + ip
    + ' path=' + req.path
    + ' origin=' + JSON.stringify(origin)
    + ' host=' + JSON.stringify(host)
    + ' result=rejected');
  return res.status(403).json({ error: 'Origin not allowed for this endpoint' });
}

// ── Bookmarklet signed-token machinery (2026-08-03) ──────────────────
//
// Replaces the origin-allowlist stopgap on /upload/{fg-json/:key,
// rr-roles, :key?} with a per-bookmark HMAC-SHA256 token baked into
// the bookmarklet source at mint time. See
// docs/bookmarklet-signed-token-design.md for the design and the
// 4 owner-approved parameters (30-day TTL, manual rotate only,
// pit-proj-ip → admin-token, UI on Model tab).
//
// Design summary:
//   - Token payload = base64url(JSON { iat, exp, kid, purpose })
//   - Signature = HMAC-SHA256(payload, BOOKMARKLET_HMAC_KEY)
//   - Token = payload + '.' + sig
//   - Verified by requireBookmarkletToken middleware. On failure,
//     returns 401 with a code (MISSING|MALFORMED|BAD_SIG|BAD_PURPOSE|
//     REVOKED|EXPIRED) so the bookmarklet's overlay can surface a
//     distinct message per failure mode.
//   - Revocation via bookmarklet_active_kid in app_settings.
//     Every mint bumps kid; any token with kid != current is
//     rejected as REVOKED. No blocklist to maintain.
//   - Origin allowlist stays as a fast-reject BEFORE the HMAC
//     compute — obvious junk requests never touch crypto.

const BOOKMARKLET_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days per owner (2026-08-03)

function _bookmarkletHmacKey() {
  const k = process.env.BOOKMARKLET_HMAC_KEY;
  if (!k || k.length < 32) return null;
  return k;
}
function _bookmarkletSign(payloadB64, key) {
  return crypto.createHmac('sha256', key).update(payloadB64).digest('base64url');
}
function _bookmarkletActiveKid() {
  const row = q.getSetting.get('bookmarklet_active_kid');
  if (!row || !row.value) return 0;
  const n = parseInt(row.value, 10);
  return Number.isFinite(n) ? n : 0;
}
function _bookmarkletLastExpiresAt() {
  const row = q.getSetting.get('bookmarklet_last_expires_at');
  if (!row || !row.value) return null;
  const n = parseInt(row.value, 10);
  return Number.isFinite(n) ? n : null;
}
function _bookmarkletMint(hmacKey) {
  // Bump kid on every mint — old bookmarks with the previous kid become
  // REVOKED immediately. Only one active bookmark at a time. Owner
  // ergonomic tradeoff: minting a fresh bookmark invalidates the one
  // still sitting in the bookmarks bar until it's re-dragged.
  const nextKid = _bookmarkletActiveKid() + 1;
  q.setSetting.run('bookmarklet_active_kid', String(nextKid));
  const now = Date.now();
  const exp = now + BOOKMARKLET_TOKEN_TTL_MS;
  const payload = Buffer.from(JSON.stringify({
    iat: Math.floor(now / 1000),
    exp: Math.floor(exp / 1000),
    kid: nextKid,
    purpose: 'fg-upload',
  })).toString('base64url');
  const sig = _bookmarkletSign(payload, hmacKey);
  q.setSetting.run('bookmarklet_last_expires_at', String(exp));
  return {
    token: payload + '.' + sig,
    expires_at_ms: exp,
    expires_at_iso: new Date(exp).toISOString(),
    kid: nextKid,
  };
}
function _bookmarkletVerify(token, hmacKey, currentKid) {
  if (!token || typeof token !== 'string') return { ok: false, code: 'MISSING' };
  const parts = token.split('.');
  if (parts.length !== 2) return { ok: false, code: 'MALFORMED' };
  const [payloadB64, sig] = parts;
  const expectedSig = _bookmarkletSign(payloadB64, hmacKey);
  const a = Buffer.from(sig);
  const b = Buffer.from(expectedSig);
  if (a.length !== b.length) return { ok: false, code: 'BAD_SIG' };
  try {
    if (!crypto.timingSafeEqual(a, b)) return { ok: false, code: 'BAD_SIG' };
  } catch (_) { return { ok: false, code: 'BAD_SIG' }; }
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (_) {
    return { ok: false, code: 'MALFORMED' };
  }
  if (payload.purpose !== 'fg-upload') return { ok: false, code: 'BAD_PURPOSE' };
  if (payload.kid !== currentKid) return { ok: false, code: 'REVOKED' };
  const nowSec = Math.floor(Date.now() / 1000);
  if (payload.exp < nowSec) return { ok: false, code: 'EXPIRED' };
  return { ok: true, payload };
}
function requireBookmarkletToken(req, res, next) {
  const hmacKey = _bookmarkletHmacKey();
  if (!hmacKey) {
    const msg = 'Bookmarklet auth not configured (set BOOKMARKLET_HMAC_KEY env var, 32+ chars)';
    console.warn('[bookmarklet-auth] ' + msg);
    return res.status(503).json({ error: msg, code: 'NOT_CONFIGURED' });
  }
  const token = req.get('X-Bookmarklet-Token') || '';
  const currentKid = _bookmarkletActiveKid();
  const stamp = new Date().toISOString();
  const ip = req.ip || (req.connection && req.connection.remoteAddress) || 'unknown';
  const result = _bookmarkletVerify(token, hmacKey, currentKid);
  if (!result.ok) {
    console.warn('[bookmarklet-auth] ' + stamp + ' ip=' + ip
      + ' path=' + req.path
      + ' code=' + result.code
      + ' active_kid=' + currentKid
      + '  result=rejected');
    return res.status(401).json({ error: result.code, code: result.code });
  }
  return next();
}

const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 20 * 1024 * 1024 } });

const FILE_KEY_TESTS = [
  { key: 'bat-proj-lhp', test: n => /bat/i.test(n) && /proj|steam/i.test(n) && /lhp|_lh/i.test(n) },
  { key: 'bat-proj-rhp', test: n => /bat/i.test(n) && /proj|steam/i.test(n) && /rhp|_rh/i.test(n) },
  { key: 'pit-proj-lhb', test: n => /pit/i.test(n) && /proj|steam/i.test(n) && /lhb|_lh/i.test(n) },
  { key: 'pit-proj-rhb', test: n => /pit/i.test(n) && /proj|steam/i.test(n) && /rhb|_rh/i.test(n) },
  { key: 'bat-act-lhp', test: n => /bat/i.test(n) && /act|actual/i.test(n) && /lhp|_lh/i.test(n) },
  { key: 'bat-act-rhp', test: n => /bat/i.test(n) && /act|actual/i.test(n) && /rhp|_rh/i.test(n) },
  { key: 'pit-act-lhb', test: n => /pit/i.test(n) && /act|actual/i.test(n) && /lhb|_lh/i.test(n) },
  { key: 'pit-act-rhb', test: n => /pit/i.test(n) && /act|actual/i.test(n) && /rhb|_rh/i.test(n) },
];

function detectKey(filename) {
  const n = filename.toLowerCase();
  for (const { key, test } of FILE_KEY_TESTS) if (test(n)) return key;
  return null;
}

// floors = { minWoba, minSample }. ALL admission policy is decided by the
// caller (ingestWobaCSV) and passed in, so this stays a pure filter and the
// rule lives in exactly one place. Omitted or partial, it falls back to the
// STRICT legacy values -- a caller that forgets an argument must keep the old
// behaviour, never silently acquire a looser one. That direction matters: the
// first attempt at this made the looser rule the default and #461 shipped a
// live pricing regression through it.
function parseCSV(buffer, isPitcher, floors) {
  const text = buffer.toString('utf-8').replace(/^\uFEFF/, '');
  const delim = text.includes('\t') ? '\t' : ',';
  const records = parse(text, { columns: true, skip_empty_lines: true, delimiter: delim, trim: true });
  if (!records.length) return [];
  const wobaCol = Object.keys(records[0]).find(h => h.toLowerCase() === 'woba');
  const nameCol = Object.keys(records[0]).find(h => ['name', 'player', 'playername'].includes(h.toLowerCase()));
  const sampleCols = isPitcher ? ['tbf', 'bf', 'batters faced'] : ['pa', 'plate appearances'];
  const sampleCol = Object.keys(records[0]).find(h => sampleCols.includes(h.toLowerCase()));
  // TEAM, INCLUDING THE ACTUALS SPELLING. (2026-09-22)
  //
  // Projections carry 'Team'; the splits API that feeds the four
  // actuals keys carries 'TeamNameAbb'. Matching only 'team' meant every
  // actuals row fell to expansion rule 1 -- "untagged, write the bare
  // name" -- so two different players with the same name became one row.
  //
  // That is not hypothetical: there are two Max Muncys (LAD 571970, ATH
  // 691777) and two Yunior Martes (CIN, SF) on current rosters. In
  // projections they coexist as "Max Muncy LAD" / "Max Muncy ATH"; in
  // actuals they collapsed, and one silently overwrote the other until
  // #435's duplicate guard turned the collapse into a rejected upload.
  //
  // Ordered preference, not a set-membership test: if a source ever
  // carries both columns, 'Team' wins because that is the one the
  // projection path has always used. Object.keys().find() over a set
  // would return whichever appeared first in the record, which is the
  // source's choice rather than ours.
  const TEAM_COLS = ['team', 'teamnameabb'];
  const teamCol = TEAM_COLS
    .map(want => Object.keys(records[0]).find(h => h.toLowerCase() === want))
    .find(Boolean);
  // THE PERIOD LABEL, carried so the duplicate guard can classify
  // STRUCTURALLY. (2026-09-22)
  //
  // FanGraphs' splits response labels every row with the period it
  // covers: 'Total' under strGroup:'career', a year under 'season'. That
  // label is the source telling us whether it split a player across
  // rows, and it is the only non-heuristic way to tell a PERIOD SPLIT
  // (two rows that are halves of one player) from a NAME COLLISION (two
  // rows that are different players).
  //
  // Projection CSVs have no such column by construction -- BAT_PROJ_COLS
  // and PIT_PROJ_COLS are fixed 74- and 28-column lists with no Season
  // -- so their duplicates are always collisions, which is correct.
  //
  // Dropped before this: parseCSV kept only name/woba/sample/team, so
  // the guard had nothing but the numbers to go on, and deciding from
  // the numbers is how a wrong merge would hide the next defect the way
  // the silent overwrite hid this one.
  const PERIOD_COLS = ['season', 'year', 'period'];
  const periodCol = PERIOD_COLS
    .map(want => Object.keys(records[0]).find(h => h.toLowerCase() === want))
    .find(Boolean);
  // PLAYER IDS (#473, 2026-10-02). FanGraphs sends both with every row --
  // projections as PlayerId / MLBAMID (services/fangraphs.js PIT_PROJ_COLS),
  // the splits API as playerId / xMLBAMID -- and they used to be dropped
  // right here, leaving name as the only identity. Exact header, case
  // folded, first spelling in this order wins.
  const _hdr = (wants) => wants.map(w => Object.keys(records[0]).find(h => h.toLowerCase() === w)).find(Boolean);
  const fgIdCol = _hdr(['playerid', 'idfg', 'fg_player_id']);
  const mlbamCol = _hdr(['mlbamid', 'xmlbamid', 'mlbam_id', 'mlbam']);
  if (!wobaCol || !nameCol) return [];
  // COUNTED, because the old floor's effect was unobservable after the fact:
  // rows died here, before any table, so "how many real hitters did it
  // discard" had no answer anywhere in the database and the question went
  // unasked for a season. A dropped row that is counted is a dropped row
  // somebody can argue about.
  const rejected = { bad: 0, belowFloor: 0, belowSample: 0, keptBelowOldFloor: 0 };
  // Resolved ONCE, outside the loop, so the log line reports the same numbers
  // the filter applied rather than recomputing them from a different branch.
  const minWoba = floors && floors.minWoba != null
    ? Number(floors.minWoba) : (isPitcher ? 0.05 : 0.210);
  const minSample = floors && floors.minSample != null ? Number(floors.minSample) : 0;
  const rows = [];
  for (const r of records) {
    const name = r[nameCol];
    const woba = parseFloat(r[wobaCol]);
    const sample = sampleCol ? parseFloat(r[sampleCol]) || 0 : 0;
    // BATTER-ACTUALS ADMISSION: A SAMPLE FLOOR, NOT A VALUE FLOOR.
    // (#461 -> reverted in #462 -> this. The history is the argument.)
    //
    // The 0.210 wOBA floor existed to "filter pitchers accidentally in batter
    // files". #461 removed it for the actuals files; the first upload after
    // that falsified the reasoning in two separate ways at once:
    //
    //   returned rows          266   (the estimate was ~35)
    //   pitchers ADMITTED        5   Trevor Rogers SP, Tyler Alexander RP,
    //                                Colin Rea SP, Jack Leiter SP,
    //                                Miles Mikolas RP, Randy Vasquez SP
    //                                -- every one wOBA 0.0000 on 1-2 PA
    //   lineup lookups GAINED  576
    //   lineup lookups LOST      81   <- the gate was LOST = 0
    //
    // (1) THE GUARD WAS CATCHING PITCHERS, and the evidence that it wasn't
    // had been counted on the FLOORED corpus -- the population the guard
    // itself produced -- so its target was absent because the guard had
    // removed it. Backtest blindness, per CLAUDE.md's guard-removal rule,
    // and the same shape as SIGNAL_EDGE_HARD_CAP_PP reading "0 of 1026,
    // inert" while production had suppressed 1283.
    //
    // (2) IT BROKE PRICING. `aramis garcia` returned at .0495 on 18 PA and
    // made fuzzyLookup's exactly-one abbrev gate ambiguous against
    // `adolis garcia` (.2750, 607 PA), so a regular lost his actuals term
    // across 79 slates.
    //
    // THE AIM WAS STILL RIGHT. The floor really was discarding weak platoon
    // splits of ordinary regulars -- Yoan Moncada .1966 vs LHP, Josh Lowe
    // .2021, Kyle Isbel .2074, Josh Smith .2038, Henry Davis .1981. What was
    // wrong is the INSTRUMENT. A wOBA threshold asks "is he a bad hitter?"
    // when the question is "is there enough data here to be a rate?"
    //
    // SWEPT OVER ALL 40,266 LINEUP SLOTS:
    //
    //     minSample   sub-floor rows kept   GAINED   LOST
    //             0                   266      576     81
    //             5                   200      565     81
    //            10                   162      550     81
    //            20                   108      467     11
    //            30                    76      393     11
    //            60                    32      206      0
    //
    // 60 is NOT read off that table. It is MIN_PA, the threshold blendWoba
    // already gates the actuals term on. A row below MIN_PA can never reach a
    // price -- its only possible effect is making the resolver ambiguous --
    // so admitting it is all cost and no benefit, and the ingest floor
    // belongs exactly at the consumer's floor. That is CLAUDE.md's
    // producer/consumer rule with the roles swapped: "a looser consumer does
    // not admit more good data, it admits exactly the rejected data."
    //
    // Against the three populations the last attempt produced:
    //   576 genuine recoveries  -> 206 kept; the 370 dropped are below
    //                              MIN_PA and could never have contributed
    //   266 hitless tiny-sample -> 234 excluded, 32 kept (those at >=60 PA,
    //                              which are legitimate weak splits)
    //     6 "pitchers"          -> all excluded. Five sit at 1-2 PA. The
    //                              sixth, Jose Fermin, is a roster mislabel
    //                              with 263 PA and was never a pitcher.
    //
    // MIN_PA is READ from settings, not written here as a second literal, so
    // the ingest floor and blendWoba's gate cannot drift apart. Lower MIN_PA
    // and this follows on the next upload -- and the ambiguity cost returns
    // with it, which is the honest coupling rather than a hidden one.
    //
    // THE PROJECTION FLOOR IS UNCHANGED at 0.210. Density above the cut is
    // FLAT at ~135 rows per 0.005 of wOBA there, against 4-8 in the actuals
    // files, so removing it would pour hundreds to thousands of deep-minors
    // rows into an index where 3359 of 3384 entries are already on no MLB
    // roster. The pitchers in THAT file sit above 0.210 anyway (Jared Jones
    // PIT .2688, Jose Alvarez .2767, Ryan Johnson .2513), so a value floor
    // misses them either way and the right instrument there is role.
    //
    // Re-run all of it: node scripts/verify-woba-floor-change.js
    if (!name || isNaN(woba) || woba > 0.8 || woba < 0) { rejected.bad++; continue; }
    if (woba < minWoba) { rejected.belowFloor++; continue; }
    if (sample < minSample) { rejected.belowSample++; continue; }
    if (woba < 0.210 && !isPitcher) rejected.keptBelowOldFloor++;
    // Normalize FanGraphs team abbr (KCR->KC, SDP->SD, etc.)
    const fgTeam = teamCol ? (r[teamCol]||'').trim().toUpperCase() : null;
    // ONE definition, shared with the batted-ball id resolver
    // (utils/fg-pitcher-id.js). This was a local copy until 2026-09-13.
    const { FG_TEAM_MAP: FG_MAP } = require('../utils/fg-pitcher-id');
    const team = fgTeam ? (FG_MAP[fgTeam]||fgTeam) : null;
    // period: the source's own label for what this row covers, or null
    // when the source does not label rows at all. Never derived.
    const period = periodCol ? String(r[periodCol] == null ? '' : r[periodCol]).trim() : null;
    const { cleanFgId, cleanMlbam } = require('../utils/player-identity');
    const fg_player_id = fgIdCol ? cleanFgId(r[fgIdCol]) : null;
    const mlbam_id = mlbamCol ? cleanMlbam(r[mlbamCol]) : null;
    rows.push({ name, woba, sample, team, period, fg_player_id, mlbam_id });
  }
  if (rejected.belowFloor || rejected.bad || rejected.belowSample || rejected.keptBelowOldFloor) {
    console.log('[woba-parse] kept ' + rows.length
      + '  rejected ' + rejected.bad + ' malformed/out-of-range, '
      + rejected.belowFloor + ' below wOBA floor ' + minWoba
      + ', ' + rejected.belowSample + ' below sample floor ' + minSample
      + '; of the kept, ' + rejected.keptBelowOldFloor
      + ' sit below the retired 0.210 batter wOBA floor');
  }
  return rows;
}

// Parse a pitcher IP projection CSV (standard FanGraphs Steamer format).
// Expected columns: Name, Team, IP, GS. Team is normalized via FG_MAP.
// Rows with GS<1 are skipped unless IP is non-zero; divide-by-zero guarded.
function parseCSVPitIP(buffer) {
  const text = buffer.toString('utf-8').replace(/^\uFEFF/, '');
  const delim = text.includes('\t') ? '\t' : ',';
  const records = parse(text, { columns: true, skip_empty_lines: true, delimiter: delim, trim: true });
  if (!records.length) return [];
  const nameCol = Object.keys(records[0]).find(h => ['name','player','playername'].includes(h.toLowerCase()));
  const teamCol = Object.keys(records[0]).find(h => h.toLowerCase() === 'team');
  const ipCol   = Object.keys(records[0]).find(h => h.toLowerCase() === 'ip');
  const gsCol   = Object.keys(records[0]).find(h => h.toLowerCase() === 'gs');
  if (!nameCol || !ipCol || !gsCol) return [];
  const FG_MAP = {'KCR':'KC','SDP':'SD','SFG':'SF','TBR':'TB','WSN':'WAS','CHW':'CWS'};
  const out = [];
  for (const r of records) {
    const name = (r[nameCol] || '').trim();
    if (!name) continue;
    const ip = parseFloat(r[ipCol]);
    const gs = parseInt(r[gsCol], 10);
    if (isNaN(ip) || ip <= 0) continue;
    const effGS = (!isNaN(gs) && gs >= 1) ? gs : 1;
    const ipPerStart = parseFloat((ip / effGS).toFixed(3));
    const fgTeam = teamCol ? (r[teamCol] || '').trim().toUpperCase() : null;
    const team = fgTeam ? (FG_MAP[fgTeam] || fgTeam) : null;
    out.push({ name, team, ipPerStart, seasonIP: ip, seasonGS: (!isNaN(gs) ? gs : null) });
  }
  return out;
}

function tryParse(str) {
  try { return str ? JSON.parse(str) : null; } catch { return null; }
}

;


// Shadow exclusion list (fix/woba-ingest-dedup Option c, 2026-07-24).
//
// Named woba_data entries that shadow a real rostered player and must
// be dropped at ingest. The ingest dedup (Option b, in ingestWobaCSV
// below) removes the OWN-INGEST duplicate bare-name rows and closes
// the bulk of the shadow class. This list is the residual safety net
// for shadows that survive because two DIFFERENT Steamer rows produce
// colliding normalized names (e.g., "Victor Mesa" the MIA farmhand vs
// "Victor Mesa Jr." — Steamer emits both as distinct rows, so ingest
// dedup can't tell they collide; only a hardcoded knowledge that
// "Victor Mesa MIA" is not a real 26-man player resolves it).
//
// Keys are 'data_key|player_name' — matched exactly against the raw
// row before expansion. Both bare and team-tagged variants of a name
// need explicit entries.
//
// Population process:
//   1. tmp/audit-mesa-class-shadows.js flags shadow candidates weekly.
//   2. Review flagged candidates against team_rosters (real player?).
//   3. If confirmed shadow (off-roster low-sample entry colliding with
//      a real rostered player), add BOTH the bare and team-tagged
//      forms here with a comment naming the real player being
//      shadowed.
//
// Rare — 1 shadow discovered in 4 months of 2026 season data per audit.
const SHADOW_EXCLUSIONS = new Set([
  // Victor Mesa (VVM, MIA farmhand — sample 0.7, wOBA .238) shadowing
  // Victor Mesa Jr. (real TB active roster — sample 85, wOBA .313).
  // Discovered 2026-07-23 after user visually noticed .240 in matchup
  // view. 30 games contaminated May 25 - July 23. See
  // tmp/audit-mesa-class-shadows.js + tmp/replay-mesa-signal-delta.js.
  'bat-proj-lhp|Victor Mesa',
  'bat-proj-lhp|Victor Mesa MIA',
  'bat-proj-rhp|Victor Mesa',
  'bat-proj-rhp|Victor Mesa MIA',
  // Actuals side too — VVM's 2-year splits row also normalizes to
  // "victor mesa" and would shadow Jr's actuals if actuals ever have
  // a bare row for the same player. Local DB shows no MIA-tagged
  // Victor Mesa in bat-act-* today but keep entries for symmetry so
  // a future Steamer schema change doesn't reopen the bug.
  'bat-act-lhp|Victor Mesa',
  'bat-act-lhp|Victor Mesa MIA',
  'bat-act-rhp|Victor Mesa',
  'bat-act-rhp|Victor Mesa MIA',
]);

// Shared wOBA-CSV ingestion path. The manual upload route and the one-click
// FanGraphs refresh both funnel through here so parse + expand + persist
// logic stays in one place. Throws on empty parse; returns rows-inserted
// count on success. Caller supplies raw CSV text (from file buffer or from
// the FanGraphs fetcher) plus the 8-slot key and a filename for the log.
// THE TEAM TAG FOLLOWS THE CURRENT ROSTER. (2026-09-23)
//
// woba_data rows carry the team FanGraphs listed when the file was built.
// When a player moves, that tag goes stale, and a team-scoped lookup for
// the team he is on NOW cannot reach the row. Measured over the 2026
// season, 36 lineup slots across 9 players missed for exactly this
// reason:
//
//   8  B. Kennedy [SF]      -> "buddy kennedy was"
//   7  Greg Jones [MIL]     -> "greg jones chc"
//   6  C. Robinson [LAD]    -> "chuckie robinson atl"
//   4  J. Rodriguez [BAL]   -> "jesus rodriguez sf"
//   4  Kyler Fedko [MIN]    -> "kyler fedko pit"
//   3  B. Kennedy [SEA]     -> "buddy kennedy was"
//   2  S. Whitcomb [HOU]    -> "shay whitcomb sf"
//   1  Jared Oliva [SF]     -> "jared oliva tb"
//   1  Brice Perkins [MIL]  -> "blake perkins cle"
//
// FIXED AT INGEST, NOT IN THE RESOLVER, and the distinction matters. A
// resolver fallback -- "if the team-scoped lookup misses, accept any
// team" -- cannot tell "buddy kennedy was looked up as SF", which is the
// same player, from "blake perkins cle answering a lookup for Brice
// Perkins MIL", which is not. That is the Victor Mesa failure mode, on
// the pricing hot path, and CLAUDE.md's ingest-not-hot-path rule exists
// because two attempts at the resolver version caused prod-wide mass
// rejections. A stale tag is not runtime-varying; it is wrong at write
// time, which is where it gets fixed.
//
// THE RULE, deliberately narrow:
//   exactly one roster row for this name, team differs  -> RETAG
//   more than one roster row (ambiguous)                -> leave alone
//   no roster row at all                                -> leave alone
//
// Leaving alone is the safe branch both times. An unmatched name is
// usually a minor-leaguer no lineup will ask for, and an ambiguous one is
// precisely where guessing costs a wrong player. team_rosters is the
// right authority because it is refreshed daily from statsapi and carries
// mlb_id; woba_data has no id column at all.
//
// It also repairs FanGraphs' multi-team marker as a side effect: a traded
// player's TeamNameAbb is "6 Tms", which normalises to the token "tms"
// and produced keys like "luis garcia 6 tms" that no teamHint could ever
// match.
//
// Re-run the measurement:
//   node --max-old-space-size=1536 scripts/test-ingest-team-tag-roster.js
function rosterCorrectTeams(rows, key) {
  let index;
  try {
    index = new Map();
    for (const r of q.allRosterPlayers.all()) {
      const n = normName(r.player_name);
      if (!n) continue;
      for (const form of (stripSfx(n) !== n ? [n, stripSfx(n)] : [n])) {
        if (!index.has(form)) index.set(form, new Set());
        index.get(form).add(String(r.team || '').trim().toUpperCase());
      }
    }
  } catch (e) {
    // No roster table, or it is empty: leave every tag exactly as it is.
    // A missing authority must never rewrite data.
    console.warn('[woba-ingest] ' + key + ': roster team-correction skipped (' + e.message + ')');
    return { retagged: 0, ambiguous: 0, unmatched: 0, examples: [] };
  }
  let retagged = 0, ambiguous = 0, unmatched = 0;
  const examples = [];
  for (const r of rows) {
    if (!r.team) continue;                        // nothing to correct
    const n = normName(r.name);
    const teams = index.get(n) || index.get(stripSfx(n));
    if (!teams) { unmatched++; continue; }
    if (teams.size !== 1) { ambiguous++; continue; }
    const rosterTeam = [...teams][0];
    if (!rosterTeam) { unmatched++; continue; }
    const fgTeam = String(r.team).trim().toUpperCase();
    if (fgTeam === rosterTeam) continue;
    if (examples.length < 6) examples.push(r.name + ' ' + fgTeam + ' -> ' + rosterTeam);
    r.team = rosterTeam;
    retagged++;
  }
  if (retagged) {
    console.log('[woba-ingest] ' + key + ': retagged ' + retagged
      + ' row(s) to the current roster team (' + examples.join(', ') + ')'
      + '; ' + ambiguous + ' ambiguous and ' + unmatched + ' unmatched left alone');
  }
  return { retagged, ambiguous, unmatched, examples };
}

function ingestWobaCSV(key, csvText, filename) {
  const isPitcher = key.startsWith('pit');
  // Derived from the KEY, never from a caller's opinion: 'bat-act-rhp' vs
  // 'bat-proj-rhp'. The two batter files get different admission rules and
  // the key is the only thing that actually knows which file this is.
  const isActuals = /-act(-|$)/.test(key);
  // ONE PLACE WHERE ADMISSION POLICY LIVES. parseCSV takes what it is given.
  //
  // MIN_PA is READ so the ingest floor and blendWoba's actuals gate cannot
  // drift. A settings read must never break an ingest, hence the try.
  let minPa = 60;
  try {
    const v = Number((getSettings() || {}).MIN_PA);
    if (isFinite(v) && v > 0) minPa = v;
  } catch (_) { /* keep the schema default */ }
  const floors = isPitcher ? { minWoba: 0.05, minSample: 0 }
    : isActuals ? { minWoba: 0, minSample: minPa }
                : { minWoba: 0.210, minSample: 0 };
  const buf = Buffer.isBuffer(csvText) ? csvText : Buffer.from(csvText, 'utf-8');
  const rows = parseCSV(buf, isPitcher, floors);
  if (!rows.length) throw new Error('No valid rows parsed. Check wOBA and Name columns.');
  // The clear moved INSIDE q.upsertWobaBatch's transaction (2026-09-22)
  // so a rejected batch rolls back to the last good upload instead of
  // leaving the key empty. Clearing here would defeat that.
  // Row expansion (fix/woba-ingest-dedup, 2026-07-24):
  //
  // Steamer emits ONE row per player. The pre-fix code unconditionally
  // pushed a bare-name row PLUS a name+team row, deliberately doubling
  // every entry so a lineup lookup could hit either form at
  // fuzzyLookup Stage 1 or 2. That doubling was the mechanism behind
  // the Victor Mesa shadow bug: VVM (MIA farmhand, sample 0.7) and
  // Victor Mesa Jr. (real TB player, sample 85) each produced a bare
  // "Victor Mesa"/"Victor Mesa Jr." row. Lookup "Victor Mesa" +
  // teamHint "tb" then hit VVM's shadow at Stage 2 before Stage 4
  // could find the real "Victor Mesa Jr. TB". See
  // tmp/audit-mesa-class-shadows.js for full scope.
  //
  // Rules now:
  //   1. Untagged Steamer row (no r.team): write bare name only. Free
  //      agents / not-yet-team-attached players still make it into the
  //      idx via this path (rare — ~0 rows in practice per the audit).
  //   2. Team-tagged row: write name+team form ONLY. NO bare row —
  //      that was the shadow. fuzzyLookup Stage 1 hits name+team when
  //      lineup + teamHint aligns; Stage 4/5 handle the "lineup dropped
  //      the Jr." and "lineup used first initial" cases without needing
  //      a bare fallback row in the idx.
  //   3. If the name has a trailing Jr./Sr./II/III/IV suffix, ALSO
  //      write a stripped+team form. Lineup "Victor Mesa" + tb then
  //      hits "Victor Mesa TB" at Stage 1 directly (no cascade
  //      needed). Uses a token-split rather than the pre-fix regex
  //      /\b(Jr\.|Sr\.|II|III|IV)\b/gi — that regex silently no-op'd
  //      on the most common form "Player Jr." because the trailing
  //      \b never fires after "." (both "." and end-of-string are
  //      non-word chars, no boundary). Every Jr./Sr. player in the DB
  //      was missing its stripped+team row as a result (verified: no
  //      "Bobby Witt KC", "Ronald Acuña ATL", "Vladimir Guerrero TOR"
  //      companion entries pre-fix).
  //
  // (c) Shadow exclusion list — final safety net for known collisions
  //     the ingest dedup can't reach on its own (name-different-form
  //     collisions across two Steamer rows). Populated from
  //     tmp/audit-mesa-class-shadows.js weekly cron findings. Applied
  //     BEFORE expansion so both bare and team-tagged variants of a
  //     shadowed name get dropped.
  const SUFFIX_TOKENS = new Set(['jr', 'jr.', 'sr', 'sr.', 'ii', 'iii', 'iv']);
  function stripSuffixToken(name) {
    const parts = String(name).trim().split(/\s+/);
    while (parts.length > 1 && SUFFIX_TOKENS.has(parts[parts.length - 1].toLowerCase())) {
      parts.pop();
    }
    return parts.join(' ');
  }
  // TEAM-TAG ONLY WHERE IT DISAMBIGUATES. (2026-09-22)
  //
  // parseCSV now reads TeamNameAbb, so actuals rows carry a team for the
  // first time. Letting that flow straight into expansion rule 2 would
  // re-key EVERY actuals row from "max muncy" to "max muncy lad" -- and
  // measured against the real (name, team) pairs the model queries with
  // since 2026-08-01, that BREAKS far more than it fixes:
  //
  //   blanket team-tagging   pit: 76 of 245 queries stop resolving (31%)
  //                          bat: 202 of 536 stop resolving (38%)
  //   collision-only         pit: 0 lost, 0 gained
  //                          bat: 0 lost, 0 gained
  //
  // The reason is that FanGraphs reports a MULTI-TEAM marker over a
  // two-year window -- "6 Tms", "2 Tms" -- for anyone who changed teams.
  // Tagging with that produces "kevin gausman 6 tms", which no lookup
  // carrying teamHint 'TOR' can ever hit, and the bare fallback the
  // lookup used to land on no longer exists.
  //
  // So: keep the existing keying, and add a team tag ONLY to names that
  // actually collide. That is 1-2 names per key (max muncy; luis garcia,
  // yunior marte) instead of 800-1200, and it removes the ambiguity that
  // made #435's guard reject the upload.
  //
  // Scoped to the actuals keys because projections have ALWAYS been
  // team-tagged -- applying collision-only there would strip the team
  // from ~6000 rows, which is the same regression in the other
  // direction. `key.includes('-act-')` is the same switch isProj already
  // uses two lines up.
  //
  // Re-run the measurement: node --max-old-space-size=1536 \
  //   scripts/probe-actuals-team-tagging.js
  // Correct stale tags BEFORE the collision pass below: that pass counts
  // NAMES, not teams, so its result is unaffected -- but the expansion
  // that follows writes the team into the key, and it must write the
  // current one.
  const rosterFix = rosterCorrectTeams(rows, key);
  if (key.includes('-act-')) {
    const nameCount = new Map();
    for (const r of rows) {
      const k = normName(r.name);
      nameCount.set(k, (nameCount.get(k) || 0) + 1);
    }
    let tagged = 0;
    for (const r of rows) {
      if (nameCount.get(normName(r.name)) > 1) { tagged++; continue; }
      r.team = null;                     // falls to rule 1: bare name only
    }
    if (tagged) {
      console.log('[woba-ingest] ' + key + ': team-tagged ' + tagged
        + ' row(s) on ' + [...nameCount.entries()].filter(([, c]) => c > 1).length
        + ' colliding name(s) to keep them distinct');
    }
  }

  const expandedRows = [];
  let excludedCount = 0;
  for (const r of rows) {
    if (SHADOW_EXCLUSIONS.has(key + '|' + r.name)) {
      excludedCount++;
      continue;
    }
    if (!r.team) {
      expandedRows.push(r);
      continue;
    }
    expandedRows.push({...r, name: r.name+' '+r.team});
    const stripped = stripSuffixToken(r.name);
    if (stripped !== r.name && stripped.length > 0) {
      expandedRows.push({...r, name: stripped+' '+r.team});
    }
  }
  if (excludedCount > 0) console.log('[woba-ingest] ' + key + ': excluded ' + excludedCount + ' shadow-list row(s)');
  // The collision list rides back so the upload RESPONSE can name the
  // players whose duplicate rows were resolved by keeping the larger
  // sample -- name_collisions on every ingest route. The server log
  // line alone would leave it somewhere nobody checks. The
  // bookmarklet overlay still shows counts only; the names are in the
  // JSON and in the refresh-job result.
  const batchInfo = q.upsertWobaBatch(key, expandedRows) || {};
  // Snapshot this key's rows for date-accurate backtests. The calendar
  // date is the server's local date at ingest time = "the data as it
  // existed on day X". Non-fatal: a snapshot failure must never block
  // the live wOBA load.
  try {
    // PT-anchored snapshot_date. Previously ET — changed 2026-06-01.
    // Existing rows pre-cutover (snapshot_date 2026-05-20 to 2026-05-27)
    // are ET-tagged; rows from this date forward are PT-tagged.
    // Backtest queries spanning the cutover should be aware of the
    // ~2-hour daily boundary shift. Aligns with the framing/FRV
    // snapshot writers added in feat/framing-frv-daily-snapshots
    // (e48a26d), which already use PT.
    const snapDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    q.snapshotWobaKey(snapDate, key, batchInfo.kept || expandedRows);
  } catch (e) {
    console.warn('[woba-snapshot] capture failed for ' + key + ' (non-fatal): ' + e.message);
  }
  q.logUpload.run(key, filename, rows.length);
  // { rows, collisions } rather than a bare count. A boxed Number would
  // have kept every caller working untouched, and would have made
  // `typeof inserted` 'object' for whoever reads this next -- the kind
  // of cleverness that costs more than the four call sites it saves.
  return { rows: rows.length, collisions: batchInfo.collisions || [],
    retagged: rosterFix.retagged, retagged_examples: rosterFix.examples };
}

// FG Daily Sync — wOBA slot (projections + actuals) accepting raw FG JSON.
// The bookmarklet fetches https://www.fangraphs.com/api/projections and
// https://www.fangraphs.com/api/leaders/splits/splits-leaders same-origin
// (member session cookie carried automatically), POSTs the raw response
// array here. Server converts to the same CSV shape the manual upload
// takes, then funnels through ingestWobaCSV so the parse + snapshot +
// upload_log logic stays single-sourced.
//
// key: one of the 8 slots bat-proj-lhp / bat-proj-rhp / pit-proj-lhb /
// pit-proj-rhb / bat-act-lhp / bat-act-rhp / pit-act-lhb / pit-act-rhb.
//
// REGISTERED BEFORE /upload/:key so the more-specific routes match first —
// otherwise Express would treat 'fg-json' / 'rr-roles' as :key values and
// run multer on a JSON body (returning "No file uploaded").
// Body-size limit is set app-level in server.js (25mb) — no route-level
// override needed, and any override here would be a no-op since the
// app-level parser has already read/rejected the body by this point.
router.post('/upload/fg-json/:key', requireOriginAllowlist, requireBookmarkletToken, (req, res) => {
  try {
    const key = req.params.key;
    const validKeys = ['bat-proj-lhp','bat-proj-rhp','pit-proj-lhb','pit-proj-rhb',
                       'bat-act-lhp','bat-act-rhp','pit-act-lhb','pit-act-rhb'];
    if (!validKeys.includes(key)) return res.status(400).json({ error: 'invalid key: ' + key });
    const body = req.body || {};
    const rowsIn = Array.isArray(body.rows) ? body.rows : (Array.isArray(body.data) ? body.data : null);
    if (!rowsIn) return res.status(400).json({ error: 'expected { rows: [] } or { data: [] } in JSON body' });
    if (!rowsIn.length) return res.status(400).json({ error: 'empty rows array' });
    const isProj = key.includes('-proj-');
    const isPit  = key.startsWith('pit');
    const { jsonToProjectionCsv, jsonToCsv } = require('../services/fangraphs');
    const csv = isProj
      ? jsonToProjectionCsv(rowsIn, isPit ? 'pit' : 'bat')
      : jsonToCsv(rowsIn);
    const inserted = ingestWobaCSV(key, csv, key + '.csv');
    res.json({ success: true, key, rows: inserted.rows, source_rows: rowsIn.length,
      name_collisions: inserted.collisions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// FG Daily Sync — RosterResource roles slot.
// Bookmarklet fetches per-team depth-chart pages same-origin (30 fetches,
// small delay between each) and POSTs a JSON payload. Body shape:
//   {
//     fetched_at: ISO string,
//     teams: [
//       { team: 'TOR', players: [
//           { name, role, role_detail, fg_player_id?, thr? }, ...
//         ] }, ...
//     ]
//   }
// Server matches each player by (name+team) → team_rosters.mlb_id via the
// same fuzzyLookup path the dead server-side scraper used, then upserts
// to pitcher_fg_role with source='rr_sync'. team_rosters.role is updated
// on match (respecting pitcher_role_override, same as the dead scraper).
//
// Per-team failures don't block other teams; returns per-team + total
// counts so the bookmarklet's overlay can render honest coverage.
router.post('/upload/rr-roles', requireOriginAllowlist, requireBookmarkletToken, (req, res) => {
  try {
    const body = req.body || {};
    const teams = Array.isArray(body.teams) ? body.teams : null;
    if (!teams || !teams.length) return res.status(400).json({ error: 'expected non-empty teams array' });
    const { fuzzyLookup } = require('../utils/names');
    const perTeam = [];
    let totalApplied = 0, totalKnown = 0, teamsWithData = 0;
    const listedTeams = new Set();
    for (const teamRow of teams) {
      const team = teamRow && teamRow.team ? String(teamRow.team).trim().toUpperCase() : null;
      const players = teamRow && Array.isArray(teamRow.players) ? teamRow.players : [];
      if (!team) {
        perTeam.push({ team: null, error: 'no team abbr' });
        continue;
      }
      listedTeams.add(team);
      if (!players.length) {
        perTeam.push({ team, players_in: 0, applied: 0, known: 0, note: 'no players in payload' });
        continue;
      }
      teamsWithData++;
      // Build normalized name → { role, role_detail, name } map.
      // Roles come in as SP/RP/CL/SU#/MID/etc. — normalize to family
      // (SP or RP) for the team_rosters.role column, keep the detail
      // string for pitcher_fg_role.role_detail. IL-15/IL-60 rows are
      // included so injured pitchers still show up in the table (role
      // family follows the list type; role_detail carries 'IL-15' etc).
      const keyMap = {};
      for (const p of players) {
        if (!p || !p.name) continue;
        const detail = String(p.role_detail || p.role || '').trim();
        // role_family: prefer explicit p.role if it's SP/RP/CL; else
        // infer from detail ('SP*' → SP; else RP/CL/IL → RP family).
        let roleFamily = String(p.role || '').trim().toUpperCase();
        if (!['SP','RP','CL'].includes(roleFamily)) {
          roleFamily = /^SP/i.test(detail) ? 'SP' : 'RP';
        }
        const tag = roleFamily === 'CL' ? 'CL' : roleFamily;
        keyMap[normName(p.name)] = { role: tag, role_detail: detail || null, name: p.name };
      }
      const ourPitchers = db.prepare(
        "SELECT player_name, mlb_id FROM team_rosters WHERE team=? AND role IN ('SP','RP')"
      ).all(team);
      totalKnown += ourPitchers.length;
      let appliedThis = 0, unmatched = 0;
      for (const p of ourPitchers) {
        if (p.mlb_id == null) continue;
        const match = fuzzyLookup(keyMap, p.player_name, team);
        if (!match) { unmatched++; continue; }
        const collapsedRole = match.role === 'SP' ? 'SP' : 'RP';
        q.upsertPitcherFgRole.run(
          p.mlb_id, p.player_name, team, match.role, match.role_detail || null, 'rr_sync'
        );
        const ovr = q.getRoleOverride.get(p.mlb_id);
        if (!ovr) {
          db.prepare("UPDATE team_rosters SET role=? WHERE mlb_id=?").run(collapsedRole, p.mlb_id);
        }
        appliedThis++;
      }
      totalApplied += appliedThis;
      perTeam.push({ team, players_in: players.length, applied: appliedThis, known: ourPitchers.length, unmatched });
    }
    q.logUpload.run('rr-roles', 'fg-daily-sync', totalApplied);
    res.json({
      success: true,
      teams_reported: teamsWithData,
      teams_missing: Object.keys(FG_TEAM_SLUGS).filter(t => !listedTeams.has(t)),
      pitchers_applied: totalApplied,
      pitchers_known: totalKnown,
      fetched_at: body.fetched_at || null,
      per_team: perTeam,
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// SPECIFIC /upload/<name> ROUTES GO ABOVE THE CATCH-ALL BELOW. (#495, 2026-10-03)
// Express runs routes in registration order and POST /upload/:key? matches
// any single segment, so a specific route registered after it is never
// reached. /upload/pit-proj-ip sat below it from 2026-08-03: the page's
// admin-token upload hit the catch-all's bookmarklet-token check instead
// (and with a bookmarklet token would have been ingested as a wOBA key).
// Bulk-upload pitcher IP projections from a FanGraphs Steamer CSV.
// Expected columns: Name, Team, IP, GS. Rows where an existing record has
// is_override=1 are left untouched — manual overrides are sticky.
// UI-only drop-zone (not a bookmarklet target). Owner decision
// 2026-08-03: use admin token, not origin allowlist. Symmetric with
// other UI-only writes.
router.post('/upload/pit-proj-ip', requireAdminToken, upload.single('file'), (req, res) => {
  try {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'No file uploaded' });
    const rows = parseCSVPitIP(file.buffer);
    if (!rows.length) return res.status(400).json({ error: 'No valid rows parsed. Need columns: Name, Team, IP, GS.' });
    let upserted = 0;
    let skippedOverrides = 0;
    const tx = db.transaction((items) => {
      for (const r of items) {
        const norm = normName(r.name);
        if (!norm) continue;
        const info = q.upsertPitProjIPBulk.run(r.name, norm, r.team, r.ipPerStart, r.seasonIP, r.seasonGS);
        if (info.changes > 0) upserted++;
        else skippedOverrides++;
      }
    });
    tx(rows);
    q.logUpload.run('pit-proj-ip', file.originalname, rows.length);
    res.json({ success: true, filename: file.originalname, rows_parsed: rows.length, upserted, skipped_overrides: skippedOverrides });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Manual CSV upload (Data Import UI drop-zone). Kept as the fallback path
// even after FG Daily Sync — the owner can still drop a CSV if the
// bookmarklet ever fails on a given day.
router.post('/upload/:key?', requireOriginAllowlist, requireBookmarkletToken, upload.single('file'), (req, res) => {
// Prevent browser caching on all API responses
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
  res.set('Pragma', 'no-cache');
  next();
});

  try {
    const file = req.file;
    if (!file) return res.status(400).json({ error: 'No file uploaded' });
    const key = req.params.key || detectKey(file.originalname);
    if (!key) return res.status(400).json({ error: 'Cannot detect CSV type from filename: ' + file.originalname });
    const inserted = ingestWobaCSV(key, file.buffer, file.originalname);
    res.json({ success: true, key, filename: file.originalname, rows: inserted.rows,
      name_collisions: inserted.collisions });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// One-click FanGraphs refresh — pulls all 8 wOBA split CSVs using the user's
// pasted fangraphs_session_cookie and ingests each via the shared path. Per-
// file error isolation: a failed fetch or failed parse doesn't block others.
// ?dryRun=1 returns the header + first 5 data rows per file and writes
// nothing — used to verify the column mapping before a live refresh.
// Gated with requireAdminToken (2026-08-02): endpoint pulls 8 CSVs
// using the owner's paid FanGraphs Member session cookie. An ungated
// endpoint let any caller trigger a full fetch — burning the
// Cloudflare rate-limit budget the owner paid for, and letting a
// caller enumerate FG's data behind the owner's authenticated session
// via ?dryRun=1. Pre-fix, the endpoint accepted any (or no) token.
router.post('/jobs/refresh-fangraphs', requireAdminToken, async (req, res) => {
  try {
    const row = q.getSetting.get('fangraphs_session_cookie');
    const cookieValue = row && row.value ? String(row.value).trim() : '';
    if (!cookieValue) return res.status(400).json({ error: 'fangraphs_session_cookie not configured. Paste from Model tab.' });
    const dryRun = req.query.dryRun === '1';
    const { refreshAllFanGraphs } = require('../services/fangraphs');
    const fetched = await refreshAllFanGraphs(cookieValue);

    if (dryRun) {
      const search = (req.query.search || '').toLowerCase().trim();
      const preview = fetched.map(r => {
        if (!r.success) return { name: r.name, key: r.key, success: false, error: r.error };
        const lines = r.csv.split('\n');
        const base = {
          name: r.name,
          key: r.key,
          success: true,
          rowCount: Math.max(0, lines.length - 1),
          headers: lines[0],
          sampleRows: lines.slice(1, 6),
        };
        // Optional: search the raw CSV for matching rows (useful for
        // diagnosing whether a player is absent from FG entirely or
        // being filtered during ingest).
        if (search) {
          const matches = lines.slice(1).filter(line => line.toLowerCase().includes(search));
          base.searchMatches = matches.slice(0, 20);
          base.searchMatchCount = matches.length;
        }
        return base;
      });
      return res.json({ dryRun: true, results: preview });
    }

    const results = fetched.map(r => {
      if (!r.success) return { name: r.name, key: r.key, success: false, error: r.error };
      try {
        const inserted = ingestWobaCSV(r.key, r.csv, r.name + '.csv');
        return { name: r.name, key: r.key, success: true,
          rowCount: inserted.rows, name_collisions: inserted.collisions };
      } catch (e) {
        return { name: r.name, key: r.key, success: false, error: 'ingest failed: ' + e.message };
      }
    });
    res.json({ success: true, results });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

// POST /jobs/refresh-fangraphs-actuals — bookmarklet-authenticated
// endpoint for the 4 actuals CSVs only. Retires the bookmarklet's
// former iframe-based actuals path (2026-08-04): iframe rendered
// FG's /leaders/splits-leaderboards page in a hidden frame and
// polled for its client-side export-link render, which broke after
// FG's 2026-07-31 rewrite in ways the iframe approach couldn't
// diagnose. Server-side fetchActualSplit works cleanly against the
// same rewritten API (per PR #217's body-shape fix). One
// implementation, one place to fix, inherits every future FG
// contract change automatically.
//
// AUTH: bookmarklet token (NOT admin token). The bookmarklet runs
// on fangraphs.com, so it can access X-Bookmarklet-Token from its
// baked-in constant but has no path to the app's X-Admin-Token in
// localStorage on a different origin. Same pattern as /upload/*
// (requireOriginAllowlist as fast-reject before HMAC verify).
//
// SCOPE: actuals only (4 CSVs). Projections + roles stay on their
// existing bookmarklet paths since those work fine and don't need
// the server round-trip.
router.post('/jobs/refresh-fangraphs-actuals', requireOriginAllowlist, requireBookmarkletToken, async (req, res) => {
  try {
    const row = q.getSetting.get('fangraphs_session_cookie');
    const cookieValue = row && row.value ? String(row.value).trim() : '';
    if (!cookieValue) return res.status(400).json({
      error: 'fangraphs_session_cookie not configured. Paste from Model tab.',
    });
    const { refreshFanGraphsActuals } = require('../services/fangraphs');
    const fetched = await refreshFanGraphsActuals(cookieValue);
    const results = fetched.map(r => {
      if (!r.success) return { name: r.name, key: r.key, success: false, error: r.error };
      try {
        const inserted = ingestWobaCSV(r.key, r.csv, r.name + '.csv');
        return { name: r.name, key: r.key, success: true,
          rowCount: inserted.rows, name_collisions: inserted.collisions };
      } catch (e) {
        return { name: r.name, key: r.key, success: false, error: 'ingest failed: ' + e.message };
      }
    });
    res.json({ success: true, results });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

router.get('/woba-status', (req, res) => {
  const rows = q.wobaKeySummary.all();
  const status = {};
  rows.forEach(r => { status[r.data_key] = { rows: r.row_count, uploadedAt: r.uploaded_at }; });
  res.json(status);
});

// Manual single-row override. Survives monthly bulk re-uploads.
router.post('/pit-proj-ip/override', requireAdminToken, (req, res) => {
  try {
    const { player_name, ip_per_start, team } = req.body || {};
    if (!player_name || typeof player_name !== 'string') return res.status(400).json({ error: 'player_name required' });
    const ip = parseFloat(ip_per_start);
    if (isNaN(ip) || ip <= 0 || ip > 9) return res.status(400).json({ error: 'ip_per_start must be a number in (0, 9]' });
    const norm = normName(player_name);
    if (!norm) return res.status(400).json({ error: 'player_name normalized to empty string' });
    const teamNorm = team ? String(team).trim().toUpperCase() : null;
    q.upsertPitProjIPOverride.run(player_name.trim(), norm, teamNorm, parseFloat(ip.toFixed(3)));
    const row = q.getPitProjIPByNameNorm.get(norm);
    res.json({ success: true, row });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List every IP projection row, sorted by team then player.
router.get('/pit-proj-ip', (req, res) => {
  try {
    const rows = q.getAllPitProjIP.all();
    res.json({ count: rows.length, rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Quality buckets: stored *_quality_at is the moment of last successful fetch.
// Display state is recomputed lazily here so the UI reflects time-of-read,
// not time-of-write — a game whose cron didn't run for 4h shows 'expired'
// even though the stored row still says 'fresh' from the last successful run.
//
// Thresholds are tied to the odds cron cadence (8/11/15/17 PT — gaps of
// 2-4h between pulls). Earlier values (1h fresh / 3h expired) were
// structurally guaranteed to fire warn between every pull, regardless
// of cron health, which made data_quality_summary uninformative. Now:
//   < 2.5h ago → fresh             (one cron cycle has run)
//   < 5h ago   → stale_within_grace (one missed pull — investigate but
//                                    not yet failing)
//   ≥ 5h ago   → expired           (two consecutive missed pulls — real
//                                    signal that cron is broken)
// Adjust both halves together if the odds cron schedule changes.
const _QUALITY_GRACE_MS = 2.5 * 60 * 60 * 1000; // 2.5h — > longest 2h gap, absorbs the 11→15 PT 4h gap as stale
const _QUALITY_EXPIRED_MS = 5 * 60 * 60 * 1000; // 5h — anything older means a cron pull was actually missed
function _ageMs(isoLike, now) {
  if (!isoLike) return null;
  // SQLite datetime('now') returns "YYYY-MM-DD HH:MM:SS" in UTC with no Z.
  // Node's Date.parse would otherwise treat it as local time.
  const norm = isoLike.indexOf('T') === -1 ? isoLike.replace(' ', 'T') + 'Z' : isoLike;
  const t = Date.parse(norm);
  return isNaN(t) ? null : now - t;
}
function _classifyAge(ms) {
  if (ms == null) return 'never_loaded';
  if (ms < _QUALITY_GRACE_MS) return 'fresh';
  if (ms < _QUALITY_EXPIRED_MS) return 'stale_within_grace';
  return 'expired';
}

// Lineup sensitivity: how much did the model output change when the projected
// lineup was replaced with the confirmed one. Returns null when no projection
// snapshot exists (game never ran the projected pass). When proj == final
// (which includes the "lineup never confirmed" case where both columns track
// the same projected rerun) the deltas are zero and status is 'matches' —
// the UI is responsible for suppressing the badge in that case via
// lineup_status, since 'matches' there isn't actionable evidence.
//
// ML deltas are reported in implied-probability percentage points, NOT raw
// American-odds cents. Subtracting -110 from +103 gives 213 (a wildly
// alarming number) but the actual implied-probability shift is ~3pp; the
// pp form mirrors the same fix from PR #31's calcCLV. Run-total delta
// stays in raw runs since runs don't have a sign-flip pathology.
const _SENSITIVITY_TOTAL_MATCH = 0.3;       // < this → matches (runs)
const _SENSITIVITY_TOTAL_LARGE = 0.8;       // ≥ this → large_shift (runs)
const _SENSITIVITY_ML_MATCH_PP = 2.5;       // < this → matches (pp)
const _SENSITIVITY_ML_LARGE_PP = 6;         // ≥ this → large_shift (pp)

function _americanToImplied(p) {
  if (p == null) return null;
  return p < 0 ? Math.abs(p) / (Math.abs(p) + 100) : 100 / (p + 100);
}
// Returns the implied-probability gap between two American moneylines, in
// percentage points (0–100), rounded to 0.1pp.
function _impliedDeltaPP(a, b) {
  if (a == null || b == null) return null;
  const ia = _americanToImplied(a);
  const ib = _americanToImplied(b);
  if (ia == null || ib == null) return null;
  return Math.round(Math.abs(ia - ib) * 1000) / 10;
}

function _lineupSensitivity(g) {
  const haveProj = g.proj_model_total != null
    || g.proj_model_away_ml != null
    || g.proj_model_home_ml != null;
  if (!haveProj) return null;
  const haveFinal = g.model_total != null
    || g.model_away_ml != null
    || g.model_home_ml != null;
  if (!haveFinal) return null;
  const delta_total = (g.proj_model_total != null && g.model_total != null)
    ? Math.abs(g.proj_model_total - g.model_total)
    : null;
  const delta_aml = _impliedDeltaPP(g.proj_model_away_ml, g.model_away_ml);
  const delta_hml = _impliedDeltaPP(g.proj_model_home_ml, g.model_home_ml);
  // Three-tier classification. Order matters: large_shift wins over shifted
  // when both gates would trigger (the prior single-tier code missed
  // BOS@BAL 4/25 with delta_total=1.55 well past the large threshold).
  const isLarge = (delta_total != null && delta_total >= _SENSITIVITY_TOTAL_LARGE)
    || (delta_aml != null && delta_aml >= _SENSITIVITY_ML_LARGE_PP)
    || (delta_hml != null && delta_hml >= _SENSITIVITY_ML_LARGE_PP);
  const isShifted = (delta_total != null && delta_total >= _SENSITIVITY_TOTAL_MATCH)
    || (delta_aml != null && delta_aml >= _SENSITIVITY_ML_MATCH_PP)
    || (delta_hml != null && delta_hml >= _SENSITIVITY_ML_MATCH_PP);
  const status = isLarge ? 'large_shift' : (isShifted ? 'shifted' : 'matches');
  return { delta_total, delta_aml, delta_hml, status };
}

// Display thresholds for the empirical-spread section attached to
// each game card. Both must clear for the section to appear: the
// cell needs enough sample to be credible, AND the top edge needs
// to be meaningfully above zero. Tunable here so future analysis
// can adjust without code surgery downstream.
// RAISED 50 -> 150 on 2026-09-10, with the 9-cell market-total axis.
// The axis change cut median cell n from 207 to 134, and at n=150 the
// 95% half-width on a cover rate is about 8pp — still wide, but a cell
// below it cannot be judged at all. Sub-floor cells still COMPUTE and
// persist; they just do not surface a play on the card.
const EMP_SPREAD_MIN_SAMPLE   = 150;
const EMP_SPREAD_MIN_EDGE_PP  = 3.0;
const EMP_SPREAD_TOP_N        = 3;

// SPREAD-EDGE pp DISPLAY IS OFF. (2026-09-11)
//
// The engine's cover probability is worse-calibrated than the price it
// is quoted against, so the pp figures derived from it are not a
// recommendation and stop being shown as one. Measured walk-forward on
// 14,004 distinct plays (2026-06-04..09-04), one row per
// (date, game, team, line, side), cell index built only from games
// strictly before each date:
//
//   n-weighted mean |bin error|   engine 5.84pp   market 4.03pp
//   AUC (test window)             engine 0.7477   market 0.7560
//   out-of-sample optimal weight on the engine in w*emp + (1-w)*imp:
//     w = 0.00 fitted pre-08-01, 0.04 fitted directly on the test half
//     (the unachievable ceiling). Brier is monotone increasing in w.
//
//   A play the card labelled 85% won 74% of the time, and that holds on
//   the test window alone (stated 85.6 -> realized 71.3, +-3.5, n=652).
//
// Supporting, not deciding: displayed plays returned -3.91/100 while the
// 0-3pp band the floor was hiding returned -2.50.
//
// WHAT STAYS. Signals still compute and persist -- empirical_spread_signals
// keeps writing every pass, so the forward record continues and the
// re-enable criterion has data to be judged on. The card keeps the cell
// label, the cell n, the live/locked axis badge and the posted runline
// prices. What goes is the pp figures and the pick framing.
//
// This is a code constant, not a settings-schema key, deliberately: a
// schema key would need a UI control in the same PR (the UI-parity rule)
// and this is not a knob anyone should flip from the settings card. Turn
// it back on by editing this line, and only against the criterion in
// services/feature-gate-registry.js -> spread_edge_display_enabled.
const SPREAD_EDGE_DISPLAY_ENABLED = false;

router.get('/games/:date', (req, res) => {
  try {
    const { date } = req.params;
    const games = q.getGamesByDate.all(date);
    const signals = q.getSignalsByDate.all(date);
    // Logged bets the live query cannot see -- deactivated because the
    // signal stopped qualifying, but still a record of a struck bet. Kept
    // in their own bucket so nothing that gates on `signals` mistakes one
    // for an actionable signal.
    const loggedInactive = q.getLoggedInactiveByDate ? q.getLoggedInactiveByDate.all(date) : [];
    const loggedByGame = {};
    loggedInactive.forEach(s => {
      if (!loggedByGame[s.game_id]) loggedByGame[s.game_id] = [];
      loggedByGame[s.game_id].push(s);
    });
    const signalsByGame = {};
    signals.forEach(s => {
      if (!signalsByGame[s.game_id]) signalsByGame[s.game_id] = [];
      signalsByGame[s.game_id].push(s);
    });
    // Latest empirical-spread signal per game for this date. Each
    // odds-job pass stamps a fresh generated_at; the query picks
    // the most recent row per game. Build a {game_id: payload} map
    // so the per-game loop is O(1) per game.
    const empByGame = {};
    try {
      // BLOCK HIDDEN ENTIRELY WHILE THE GATE IS OFF. (2026-09-12)
      //
      // #374 kept the block and stripped the pp figures, leaving the
      // cell label, n, axis badge and a posted-price table. That was the
      // wrong call: a runline block on the card is a runline
      // recommendation whatever it contains, and the price table said
      // nothing the "Spread: AWAY -1.5 (-140) / HOME +1.5 (+120)" line
      // under the ML boxes does not already say. It also doubled the
      // block's height on 225 cards to carry no claim.
      //
      // Nothing about runlines renders while the gate is off. That line
      // under the ML boxes is NOT this block -- it is built separately
      // from game_log.market_*_spread and is a market-line reference,
      // not a play. It stays.
      //
      // The key is OMITTED from the response, not sent empty. A consumer
      // cannot render what it never receives, and an empty object still
      // invites `empirical_spreads.cell_label` somewhere downstream.
      //
      // Signals, cells and the live/locked axis keep computing and
      // persisting on every odds pass -- see services/empirical-spread-
      // edge.js, untouched by this PR -- so the forward record the
      // re-enable criterion is judged on continues to accumulate while
      // the card says nothing.
      const empRows = SPREAD_EDGE_DISPLAY_ENABLED
        ? q.getLatestEmpiricalSpreadSignalsByDate.all(date)
        : [];
      for (const r of empRows) {
        const preds = tryParse(r.predictions_json) || [];
        // Display gate — only attach when BOTH thresholds clear.
        // The brief leaves cell_sample_size >= 50 AND top_edge >= 3pp.
        if (r.cell_sample_size == null || r.cell_sample_size < EMP_SPREAD_MIN_SAMPLE) continue;
        // Per-prediction gate: minimum edge AND low_sample suppression.
        // The cell-level gate (>= EMP_SPREAD_MIN_SAMPLE) still applies
        // game-wide; this filter strips individual deep-tail picks
        // (e.g. opp +3.5 at no_ask -966 where the underlying tail has
        // < SUPPRESS_TAIL_HIT_FLOOR hits in the cell).
        //
        // Only ever reached when the gate is ON, so there is one path
        // again. #374's price-only branch is gone rather than left
        // unreachable -- the block is now hidden or complete, and a
        // third mode nothing can produce is a trap for the next reader.
        const eligible = (preds || []).filter(p =>
          !p.low_sample
          && p.edge_pp != null
          && p.edge_pp >= EMP_SPREAD_MIN_EDGE_PP
        );
        if (!eligible.length) continue;
        // Sort desc by edge_pp. computeGameEdges already does this
        // before serializing; re-sort defensively across the JSON
        // boundary.
        eligible.sort((a, b) => (b.edge_pp || -Infinity) - (a.edge_pp || -Infinity));
        empByGame[r.game_id] = {
          cell_label: r.cell_label,
          cell_sample_size: r.cell_sample_size,
          generated_at: r.generated_at,
          // Which total put the game in this cell, and whether that
          // total is still moving. Pre-lock the cell is LIVE: it
          // re-derives from the current market total every odds pass, so
          // a rung move re-buckets the game and re-prices the runline
          // plays. At lock it freezes. Sending the label without this
          // distinction is what made a 04:01 bucket look like a
          // standing fact -- and it moves on 28.3% of games.
          axis_total: r.axis_total != null ? r.axis_total : null,
          axis_frozen: r.axis_frozen === 1,
          partition_version: r.partition_version || null,
          // Always true when this object exists at all -- the block is
          // only built when the gate is on. Kept, not dropped, so the
          // client can fail CLOSED: it renders nothing unless the server
          // said so in as many words, rather than inferring permission
          // from the presence of a number.
          edge_display: SPREAD_EDGE_DISPLAY_ENABLED,
          top_picks: eligible.slice(0, EMP_SPREAD_TOP_N).map(p => {
            const row = {
              spread_team:        p.spread_team,
              spread_line:        p.spread_line,
              // Side label drives the UI +/- prefix.
              side:               p.side || 'lay',
              // pair_id groups lay + take of the same market for UI.
              pair_id:            p.pair_id || null,
              // Side's actual price (lay→yes_ask_ml, take→no_ask_ml).
              // price_ml is the new engine output; fall back to
              // kalshi_yes_ask_ml for back-compat with pre-take
              // signal rows still in the DB.
              yes_ask_ml:         (p.price_ml != null ? p.price_ml : p.kalshi_yes_ask_ml),
            };
            // The pp figures are OMITTED, not zeroed or nulled, while the
            // display gate is off. A null edge_pp still travels the wire
            // and still tempts a consumer into `edge_pp || 0`; an absent
            // key makes the intent unambiguous at every downstream reader.
            if (SPREAD_EDGE_DISPLAY_ENABLED) {
              row.edge_pp            = p.edge_pp;
              row.empirical_pct      = p.empirical_pct;
              row.kalshi_implied_pct = p.implied_pct;
              // Per-line tail hit count — how many games in the parent
              // cell actually fell in THIS side's tail (margin > L for
              // lay, < -L for take). Displayed next to the pp figure so
              // the UI reveals when a specific line rests on a small tail
              // inside an otherwise-large cell. Passes the
              // SUPPRESS_TAIL_HIT_FLOOR (=15) gate via the low_sample
              // filter above; still shown so the reader can distinguish
              // n=17 from n=90. It only means something beside an
              // empirical_pct, so it travels with them.
              row.tail_hit = p.tail_hit != null ? p.tail_hit : null;
            }
            return row;
          }),
        };
      }
    } catch (e) {
      // Empirical signals are a non-critical UI surface — log and
      // continue so the slate render still ships if the
      // empirical_spread_signals table is missing (e.g. fresh DB
      // before the first odds-job run) or the helper isn't loaded.
      console.warn('[api] empirical-spread attach failed: ' + e.message);
    }
    const now = Date.now();
    // Single-source the catcher-framing delta from services/model.js.
    // applyCatcherFramingDelta does the SAME (MUTE × ENABLED) gating
    // runModel does internally — so the per-game framing block the UI
    // renders matches exactly what the model would apply at this
    // settings state. Settings flips (CATCHER_FRAMING_ENABLED, MUTE)
    // take effect immediately on this read without requiring a
    // rescore. Persisted inputs (raw rv + state code) come from
    // processGameSignals's catcher-framing block.
    const { applyCatcherFramingDelta } = require('../services/model');
    const _framingSettings = getSettings();
    // LINEUP BsR on the card (2026-09-28). The card shows the SAME number the
    // price uses: processGameSignals persists each side's value and status
    // (game_log.{away,home}_bsr_per_game / _state) and the card reads that.
    // The per-starter breakdown comes from utils/bsr-term.js -- the function
    // that produced the persisted value -- as of this date. Before this, the
    // card had its own inputs (the LIVE trailing table, games through the
    // date inclusive) and was labelled display-only; a priced term cannot
    // have a second number beside it.
    //
    // One pre-load: stint counts for the "traded mid-window" marker. The dated
    // snapshot the term reads carries no stint_count, and the marker is
    // display-only -- it never touches the value.
    const _bsrTerm = require('../utils/bsr-term');
    const _jobs = require('../services/jobs');
    let _bsrStints = null;
    try {
      const rows = q.getPlayerBaserunningTrailing ? q.getPlayerBaserunningTrailing.all() : [];
      if (rows && rows.length) _bsrStints = require('../services/baserunning-util').buildBsrMaps(rows).stintCountById;
    } catch (e) { /* marker only; leave it off */ }
    const _bsrEnabled = !!(_framingSettings && _framingSettings.BSR_ENABLED);
    const resolveLineupSlotByName = (team, p) => (p && p.name)
      ? _jobs.resolveBacktestMlbId(team, p.name)
      : null;
    // Off-roster markers for the card's pitcher badges
    // (feat/roster-pitcher-picker, 2026-09-19).
    //
    // JOINED from opener_override rather than copied onto game_log. The
    // override table is the source of truth for "a human typed this
    // name", and a mirrored column would be a second copy free to drift
    // -- the exact substitution CLAUDE.md's park_factor_source entry
    // argues against, in reverse. One query per slate, keyed per side.
    const _ovByGame = {};
    try {
      for (const r of (q.listOpenerOverridesByDate ? q.listOpenerOverridesByDate.all(date) : [])) {
        if (!_ovByGame[r.game_id]) _ovByGame[r.game_id] = {};
        _ovByGame[r.game_id][r.side] = r;
      }
    } catch (e) {
      console.warn('[api] opener-override attach failed: ' + e.message);
    }
    const result = games.map(g => {
      const _ovA = (_ovByGame[g.game_id] || {}).away || null;
      const _ovH = (_ovByGame[g.game_id] || {}).home || null;
      const awayLU = tryParse(g.away_lineup_json);
      const homeLU = tryParse(g.home_lineup_json);
      const isPostponed = (awayLU?.length === 0) && (homeLU?.length === 0) && g.away_sp != null;
      // Locked games short-circuit odds quality: once odds_locked_at is set,
      // the prices are intentionally frozen and shouldn't degrade by age.
      const oddsQuality = g.odds_locked_at
        ? 'locked'
        : _classifyAge(_ageMs(g.odds_quality_at, now));
      const out = {
        ...g,
        // 1 when this side's pitcher name came from the free-text escape
        // hatch, i.e. no roster row backs it and the id is NULL, so the
        // name resolver alone decides who gets priced. The card renders a
        // red OFF-ROSTER badge on it.
        opener_off_roster_away: _ovA && _ovA.off_roster ? 1 : 0,
        opener_off_roster_home: _ovH && _ovH.off_roster ? 1 : 0,
        opener_pick_source_away: _ovA ? (_ovA.pick_source || null) : null,
        opener_pick_source_home: _ovH ? (_ovH.pick_source || null) : null,
        away_lineup: awayLU || [],
        home_lineup: homeLU || [],
        is_postponed: isPostponed,
        signals: signalsByGame[g.game_id] || [],
        logged_bets: loggedByGame[g.game_id] || [],
        odds_quality: oddsQuality,
        lineups_quality: _classifyAge(_ageMs(g.lineups_quality_at, now)),
        weather_quality: _classifyAge(_ageMs(g.weather_quality_at, now)),
        scores_quality: _classifyAge(_ageMs(g.scores_quality_at, now)),
        lineup_sensitivity: _lineupSensitivity(g),
        // Wind badge descriptor (2026-09-12). DISPLAY ONLY — direction
        // from the measured cfDir angle, strength from speed. Computed
        // here rather than in the browser because cfDir lives in PARKS
        // and the client must not carry a second copy of it. Reads
        // wind_dir / wind_speed / roof_status and deliberately NOT
        // wind_factor, which carries the unvalidated per-park sens.
        // tempF rides along for the diamond's text line. Still no
        // wind_factor: the badge and the diamond are both angle-derived.
        // Humidity is not stored anywhere (no game_log column, never
        // fetched), so the helper returns humidity_pct: null.
        wind_badge: _windBadge({
          homeKey: (g.game_id || '').split('-')[1],
          windDir: g.wind_dir, windSpeed: g.wind_speed, roofStatus: g.roof_status,
          tempF: g.temp_f,
        }),
      };
      // Catcher-framing impact block (feat/matchups-framing-impact).
      // For each side, surface the catcher and the SIGNED runs delta
      // applied to the OPPOSING offense. The home catcher's framing
      // reduces the AWAY offense's runs, and vice versa — mirrors
      // runModel's directional logic. delta_runs is computed via the
      // shared helper from model.js. Net edge = signed difference of
      // the two deltas, framed from the team that benefits.
      const homeDeltaOnAway = applyCatcherFramingDelta(
        g.home_catcher_framing_rv_per_game, _framingSettings);
      const awayDeltaOnHome = applyCatcherFramingDelta(
        g.away_catcher_framing_rv_per_game, _framingSettings);
      const _enabled = !!(_framingSettings && _framingSettings.CATCHER_FRAMING_ENABLED);
      const mute = (_framingSettings && _framingSettings.CATCHER_FRAMING_MUTE != null)
        ? Number(_framingSettings.CATCHER_FRAMING_MUTE) : 0.5;
      // Two distinct nets, derived from the model's framing math at
      // services/model.js:696-710. Both are SIGNED scalars in runs,
      // derived from the same two per-side deltas exposed above —
      // they MUST equal what runModel applied (Δ on Pythag input
      // and Δ on estTot) for the same settings state.
      //
      //   aRuns = aRunsRaw - homeDeltaOnAway        (away offense)
      //   hRuns = hRunsRaw - awayDeltaOnHome        (home offense)
      //
      // Margin (home - away) delta — what flows into the Pythag ratio
      // and therefore the ML / spread. >0 ⇒ home favored.
      //   Δ(hRuns - aRuns) = -awayDeltaOnHome - (-homeDeltaOnAway)
      //                    = homeDeltaOnAway - awayDeltaOnHome
      //
      // Total delta — what flows into estTot. >0 ⇒ more total runs.
      //   Δ(hRuns + aRuns) = -awayDeltaOnHome + -homeDeltaOnAway
      //                    = -(homeDeltaOnAway + awayDeltaOnHome)
      //
      // Prior bug: net_edge_runs used abs(homeDelta) - abs(awayDelta),
      // which is neither quantity. On a game where one catcher is
      // good and the other is bad (signs oppose), the buggy formula
      // happens to land near the total-runs magnitude — but it
      // understates the margin tilt by ~2x because the two effects
      // ADD on margin (both push the same team's score line) while
      // partially cancelling on total. Live example CHC@SF: deltas
      // +0.07 (Susac) and -0.05 (Kelly); margin = +0.12 (SF), total
      // = -0.02; buggy display showed ~0.02.
      const netMarginHomeMinusAway = homeDeltaOnAway - awayDeltaOnHome;
      const netTotalRunsDelta      = -(homeDeltaOnAway + awayDeltaOnHome);

      // Magnitude + beneficiary for the existing UI "net" label,
      // now derived from the margin (the scoreboard tilt). Null
      // when framing isn't applied for either side.
      let netEdgeRuns = null, netEdgeTeam = null;
      if (_enabled && (g.home_catcher_framing_state === 'applied'
                    || g.away_catcher_framing_state === 'applied')) {
        if (Math.abs(netMarginHomeMinusAway) > 1e-9) {
          netEdgeRuns = Math.abs(netMarginHomeMinusAway);
          netEdgeTeam = netMarginHomeMinusAway > 0 ? g.home_team : g.away_team;
        } else {
          netEdgeRuns = 0;
          netEdgeTeam = null;
        }
      }
      // Bullpen availability (2026-08-29). Surfaced BEFORE framing so a
      // thinned pool is visible on the same screen as the number it
      // produced. Fatigue removed at least one arm from 28 of 30 teams on
      // 2026-08-22 and nothing said so -- a pool of 5 and a pool of 9 read
      // identically once the wOBA was computed.
      //
      // A null pool means the lookup never ran for this game, which is not
      // the same as a pool of zero, so the two are kept distinguishable
      // rather than both rendering as blank.
      const _bpEx = s => { try { return s ? JSON.parse(s) : []; } catch (e) { return []; } };
      out.bullpen_availability = {
        away: {
          pool:      g.away_bullpen_pool,
          fallbacks: g.away_bullpen_fallbacks,
          excluded:  _bpEx(g.away_bullpen_excluded),
        },
        home: {
          pool:      g.home_bullpen_pool,
          fallbacks: g.home_bullpen_fallbacks,
          excluded:  _bpEx(g.home_bullpen_excluded),
        },
      };

      out.framing_impact = {
        enabled:           _enabled,
        mute,
        away: {
          catcher_name:        g.away_catcher_name,
          rv_per_game_raw:     g.away_catcher_framing_rv_per_game,
          state:               g.away_catcher_framing_state,
          // delta_runs_on_home: runs the AWAY catcher's framing
          // SUBTRACTS from the HOME offense (signed; positive means
          // the away catcher saved runs from the home offense, so
          // home's projected runs went DOWN by that amount).
          delta_runs_on_home:  awayDeltaOnHome,
        },
        home: {
          catcher_name:        g.home_catcher_name,
          rv_per_game_raw:     g.home_catcher_framing_rv_per_game,
          state:               g.home_catcher_framing_state,
          delta_runs_on_away:  homeDeltaOnAway,
        },
        // Scoreboard tilt (margin). Magnitude + beneficiary for UI.
        net_edge_runs:   netEdgeRuns,
        net_edge_team:   netEdgeTeam,
        // Signed margin delta the model applied to Pythag/ML/spread
        // (home - away). Same number runModel uses internally.
        net_margin_runs_home_minus_away: netMarginHomeMinusAway,
        // Signed total-runs delta the model applied to estTot. >0 ⇒
        // framing nets to a higher projected total.
        net_total_runs_delta: netTotalRunsDelta,
      };
      // Lineup BsR -- the value the price uses. See the pre-load comment.
      {
        const side = (sd, lu) => {
          const t = _bsrTerm.lineupBsrTerm(q, g[sd + '_team'], lu || [], g.game_date || date,
            _jobs.resolveCatcherMlbId, _bsrStints);
          const persistedState = g[sd + '_bsr_state'];
          // The PRICED number: the persisted emit-time value when the emit
          // pass has run, else what the term gives now (nothing priced yet).
          const priced = persistedState != null ? g[sd + '_bsr_per_game'] : t.value;
          const d = t.detail;
          return {
            per_game:       priced != null ? Number(Number(priced).toFixed(4)) : null,
            status:         persistedState != null ? persistedState : t.status,
            source:         persistedState != null ? 'priced' : 'computed_now',
            // Set only when today's inputs give a different number than the
            // one priced (a lineup change since the last scoring pass).
            recomputed_per_game: (persistedState != null && t.value != null && priced != null
              && Math.abs(t.value - priced) > 1e-9) ? Number(t.value.toFixed(4)) : undefined,
            snapshot_date:  t.snapshot_date,
            sum_bsr:        d ? Number(d.sum_bsr.toFixed(3)) : null,
            games_played:   d ? d.games_played : null,
            slots_total:    d ? d.slots_total : 0,
            slots_resolved: d ? d.slots_resolved : 0,
            slots_with_bsr: d ? d.slots_with_bsr : 0,
            slots_multi_team: d ? d.slots_multi_team : 0,
            starters: d ? d.breakdown.map(b => ({
              slot: b.slot, name: b.name, mlbam_id: b.mlbam_id,
              bsr: b.bsr != null ? Number(b.bsr.toFixed(3)) : null,
              resolved: b.resolved, has_bsr: b.has_bsr, multi_team: b.multi_team,
            })) : [],
          };
        };
        const awayEmpty = !Array.isArray(awayLU) || awayLU.length === 0;
        const homeEmpty = !Array.isArray(homeLU) || homeLU.length === 0;
        const aS = awayEmpty ? null : side('away', awayLU);
        const hS = homeEmpty ? null : side('home', homeLU);
        const awayPg = aS ? aS.per_game : null;
        const homePg = hS ? hS.per_game : null;
        let net = null, beneficiary = null;
        if (awayPg != null && homePg != null) {
          net = homePg - awayPg;
          beneficiary = Math.abs(net) < 1e-9 ? null : (net > 0 ? g.home_team : g.away_team);
        }
        const status = (awayEmpty && homeEmpty) ? 'both_lineups_pending'
                     : awayEmpty ? 'away_lineup_pending'
                     : homeEmpty ? 'home_lineup_pending'
                     : 'ok';
        const tw = (aS || hS) ? _bsrTerm.lineupBsrTerm(q, g.home_team, [], g.game_date || date,
          _jobs.resolveCatcherMlbId).window : null;
        out.lineup_bsr = {
          status,
          // true = this number is in the moneyline price right now.
          applied: _bsrEnabled,
          data_source: 'utils/bsr-term.js (player_baserunning_trailing_snapshot as of the game date)',
          trailing_window: tw,
          units_note: _bsrEnabled
            ? 'runs per game (signed), added to that team’s own runs in the moneyline price at 1x. Not in the total.'
            : 'runs per game (signed). bsr_enabled is OFF: computed and recorded, not in the price.',
          away: aS,
          home: hS,
          net_home_minus_away: net != null ? Number(net.toFixed(4)) : null,
          beneficiary_team:    beneficiary,
        };
      }
      // Only attach when the thresholds passed above. Omitting the
      // field entirely (rather than setting null) keeps the slate
      // payload smaller and lets the UI test with `g.empirical_spreads`.
      if (empByGame[g.game_id]) out.empirical_spreads = empByGame[g.game_id];
      return out;
    });
    res.json(result);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Forensic recovery view: rows fetchSchedule's auto-prune soft-deleted
// (or flagged because locked bets blocked the delete). Not surfaced in
// the main UI on purpose — these are removed schedule entries the user
// shouldn't be betting against; this endpoint exists for investigation.
router.get('/games/:date/removed', (req, res) => {
  try {
    const { date } = req.params;
    const rows = db.prepare(
      "SELECT id, game_id, game_pk, away_team, home_team, game_time, " +
      "       is_removed, removed_at, removed_reason, updated_at " +
      "FROM game_log " +
      "WHERE game_date = ? AND (is_removed = 1 OR removed_reason IS NOT NULL) " +
      "ORDER BY removed_at DESC, game_id"
    ).all(date);
    res.json(rows);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post('/games/:date/rerun', requireAdminToken, (req, res) => {
  try {
    const { date } = req.params;
    const games = q.getGamesByDate.all(date);
    const settings = getSettings();
    const wobaIdx = getWobaIndex();
    let updated = 0;
    for (const g of games) { processGameSignals(g, wobaIdx, settings); updated++; }
    res.json({ success: true, updated });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// POST /games/upsert was DELETED here on 2026-09-21.
//
// It could not succeed. q.upsertGame takes named parameters and
// better-sqlite3 throws on any that is missing; this payload was short
// SIXTEEN of them -- statsapi_/rotowire_*_sp, bulk_guy_*_announced and
// the ten proj/forecast IP columns -- so every call returned 500 with
// `Missing named parameter "statsapi_away_sp"`. Broken since 2026-05-05
// (241af8f, 4c7100b): four and a half months, with zero callers anywhere
// in the repo -- no UI, no script, no doc, no other route.
//
// It was a FOURTH upsertGame payload site, needing an edit every time a
// column joined that INSERT, and it failed that way twice: the sixteen
// in May, then away_sp_id/home_sp_id in September, where it was patched
// for two parameters while already missing sixteen. Maintained without
// ever being exercised -- the hand-maintained-list failure CLAUDE.md
// records three times over.
//
// NOTHING IS LOST. Manual game writes live in the PATCH routes
// (/games/:date/:gameId/lineup, /odds, /wind), POST /opener-override,
// POST /lineup-override and POST /jobs/*. Historical backfill lives in
// services/backfill-tasks/*, which write through db/schema directly --
// the established pattern for every backfill in this repo.
//
// Re-derive the sixteen: scripts/test-game-log-sp-id.js walks every
// upsertGame.run( payload in the tree and checks it against the
// statement.

router.get('/dates', (req, res) => {
  const rows = q.getDates.all();
  res.json(rows.map(r => r.game_date));
});

router.post('/jobs/fix-signals', requireAdminToken, (req, res) => {
  try {
//   1. Remove duplicate signals — keep highest ID per game+type+side
    db.prepare(`DELETE FROM bet_signals WHERE id NOT IN (
      SELECT MAX(id) FROM bet_signals GROUP BY game_date, game_id, signal_type, signal_side
    )`).run();
    // 2. Backfill closing_line from market_line for all resolved signals
    // CLV in implied-probability percentage points; mirrors services/clv.js
    // calcCLV(). Total signals stay clv=NULL — bet_line is a total, not a
    // price, and implied-prob doesn't apply.
    // SCOPED TO ML 2026-08-23. This assigns closing_line = market_line, i.e.
    // it MANUFACTURES a closing value equal to the emit value rather than
    // capturing one. That is the origin of the 761-of-761 totals rows whose
    // closing_line exactly equals market_line -- they were never captured,
    // they were backfilled from themselves, which is indistinguishable from
    // "the line never moved" and made totals CLV structurally zero.
    // Totals are excluded so the real capture in services/jobs.js is the
    // only writer for them. ML behaviour is unchanged.
    // closing_quality 'unverified' (#525): this close is an assumption.
    db.prepare(`UPDATE bet_signals SET
      closing_line = market_line,
      closing_quality = 'unverified',
      clv = CASE
        WHEN signal_type='ML' AND bet_line IS NOT NULL AND market_line IS NOT NULL THEN
          ROUND(
            ((CASE WHEN market_line < 0 THEN ABS(market_line)*1.0/(ABS(market_line)+100)
                                        ELSE 100.0/(market_line+100) END)
             -
             (CASE WHEN bet_line < 0    THEN ABS(bet_line)*1.0/(ABS(bet_line)+100)
                                        ELSE 100.0/(bet_line+100)    END)
            ) * 1000) / 10.0
        ELSE NULL END
      WHERE closing_line IS NULL AND outcome != 'pending' AND market_line IS NOT NULL
        AND signal_type='ML'
        AND id NOT IN (SELECT signal_id FROM bet_signal_audit WHERE action = 'withheld_closing_line' AND signal_id IS NOT NULL)`).run();
    const fixed = db.prepare('SELECT COUNT(*) as n FROM bet_signals WHERE closing_line IS NOT NULL').get();
    res.json({success:true, withClosingLine: fixed.n});
  } catch(e) { res.status(500).json({error:e.message}); }
});

router.get('/backtest', (req, res) => {
  try {
    const { from, to, cohort } = req.query;
    // mode=logged restricts every aggregate to bets that were actually
    // placed (bet_line IS NOT NULL). Grading already prefers bet_line —
    // pnl is computed through calcPnl with bet_line, and the wagered
    // expressions below COALESCE(bet_line, market_line) — so logged mode
    // changes the POPULATION, not the math. Default 'all' is byte-
    // identical to the pre-2026-08-23 behaviour.
    const mode = (req.query.mode || 'all').toString();
    const loggedOnly = mode === 'logged';
    const loggedPred   = loggedOnly ? ' AND bet_line IS NOT NULL' : '';
    const loggedPredBS = loggedOnly ? ' AND bs.bet_line IS NOT NULL' : '';
    // Model version floor: 2026-04-09 is when the current parameter set was
    // established. Signals from earlier dates were produced by older model
    // versions and must never appear in backtest output, no matter what
    // `from` is passed. Clamp to MIN_MODEL_DATE if caller asks for earlier.
    const MIN_MODEL_DATE = '2026-04-09';
    const requestedFrom = from || '2026-01-01';
    const fromDate = requestedFrom < MIN_MODEL_DATE ? MIN_MODEL_DATE : requestedFrom;
    const toDate = to || '2099-12-31';
    // Cohort filter: default 'v7' (current model epoch, cutover
    // 2026-07-06 — birth certificate at docs/cohort-v7-cutover-2026-07-05.md).
    // Pass ?cohort=all for everything, or v1 / v2-tainted / v3 / v4 / v5 /
    // v6 / v7.
    const cohortArg = (cohort || 'v7').toString();
    const filterByCohort = cohortArg !== 'all';
    const cohortPred = filterByCohort ? ' AND cohort=?' : '';
    const cohortPredBS = filterByCohort ? ' AND bs.cohort=?' : '';

    // CONTAMINATION FILTER (2026-08-23). Matches parameter-sweep.loadGames,
    // which has excluded these since 2026-08-06 (weather) and 2026-08-22
    // (market). Until now /backtest excluded NEITHER, so the page and every
    // offline harness were measuring populations that differ by ~17%.
    //
    // DEFAULT IS EXCLUDE, and the count is returned so the UI can show it.
    // Silent filtering is how the next person forgets the filter exists --
    // the same failure mode as a remembered filter, one level up. Pass
    // include_contaminated=1 to look at the full set deliberately.
    const includeContaminated = String(req.query.include_contaminated || '') === '1';
    const CONTAM = "(g_c.weather_contamination_reason IS NOT NULL OR g_c.market_contamination_reason IS NOT NULL)";
    const contamPredFor = (alias) => includeContaminated ? '' :
      " AND NOT EXISTS (SELECT 1 FROM game_log g_c WHERE g_c.game_date=" + alias
      + ".game_date AND g_c.game_id=" + alias + ".game_id AND " + CONTAM + ")";
    const contamPred   = contamPredFor('bet_signals');
    const contamPredBS = contamPredFor('bs');
    const cohortParams = filterByCohort ? [cohortArg] : [];
//   One-time: null out CLV for Total signals (CLV not meaningful — bet_line is a price, not a total)
    // REMOVED 2026-08-23. This nulled every totals CLV on every /backtest
    // request, on the premise that "bet_line is a price, not a total" -- the
    // inverse of what the column actually held. Totals now carry bet_price
    // and closing_price and their CLV is real, so wiping it here would
    // silently undo the capture on the next page load.
    // db.prepare("UPDATE bet_signals SET clv=NULL WHERE signal_type='Total' ...").run();
    // Auto-backfill closing_line from market_line for resolved signals that have none
    // CLV in implied-probability percentage points; mirrors services/clv.js
    // calcCLV(). Note: this query already runs after the explicit
    // 'UPDATE bet_signals SET clv=NULL WHERE signal_type=Total' above, but
    // belt-and-suspenders we still gate on signal_type='ML' here so the
    // formula is never applied to totals even if call ordering changes.
    // SCOPED TO ML 2026-08-23. This assigns closing_line = market_line, i.e.
    // it MANUFACTURES a closing value equal to the emit value rather than
    // capturing one. That is the origin of the 761-of-761 totals rows whose
    // closing_line exactly equals market_line -- they were never captured,
    // they were backfilled from themselves, which is indistinguishable from
    // "the line never moved" and made totals CLV structurally zero.
    // Totals are excluded so the real capture in services/jobs.js is the
    // only writer for them. ML behaviour is unchanged.
    // MOVED OUT 2026-08-23. This ran UPDATE bet_signals on EVERY request to a
    // GET endpoint. It assigned closing_line = market_line for resolved signals
    // lacking a close -- an ASSUMPTION that the line did not move, not an
    // observation. For totals it manufactured 762 closing lines indistinguishable
    // from real captures; those were nulled 2026-08-23.
    //
    // It now lives in services/jobs.js backfillMlClosingLines(), runs in the
    // morning cron, and audit-marks every row it writes with
    // action=backfilled_closing_line so an assumed close stays distinguishable
    // from a captured one.
    //
    // DO NOT reintroduce a write here. A read endpoint that mutates is invisible
    // until someone notices data that changed with no edit, and widening this
    // very query is how the totals fabrication happened.
    // scripts/audit-get-mutations.js exists to catch a regression.
    // Re-prepare summary queries inline because the pre-prepared versions in
    // schema.js don't parameterize cohort. Cheap: two statement compiles per
    // request. Keep the same math as getSummaryByCategory / getOverallSummary.
    const byCategory = db.prepare(
      "SELECT category, COUNT(*) as plays," +
      " SUM(CASE WHEN outcome='win' THEN 1 ELSE 0 END) as wins," +
      " SUM(CASE WHEN outcome='loss' THEN 1 ELSE 0 END) as losses," +
      " SUM(CASE WHEN outcome='push' THEN 1 ELSE 0 END) as pushes," +
      " SUM(CASE WHEN outcome='pending' THEN 1 ELSE 0 END) as pending," +
      " ROUND(SUM(CASE WHEN outcome!='pending' THEN pnl ELSE 0 END), 2) as total_pnl," +
      // ROI DENOMINATOR UNIFIED 2026-08-23. This previously divided by
      // count * 100 -- a flat $100-per-bet stake -- while the overall
      // summary below divided by the real per-bet stake. Two aggregates on
      // one page could disagree, and neither said which it was using.
      //
      // THE WAGERED-CASE VERSION IS CANONICAL: it is the amount actually
      // risked (to-win-$100 staking), matches utils/wagered.js, and is what
      // every offline harness computes. The flat-$100 form silently assumed
      // every bet risked the same amount, which is false for any price other
      // than +100.
      " ROUND(SUM(CASE WHEN outcome!='pending' THEN pnl ELSE 0 END)" +
      "  / NULLIF(SUM(CASE WHEN outcome NOT IN ('pending','push') THEN CASE" +
      "   WHEN signal_type='ML' AND COALESCE(bet_line,market_line) > 0" +
      "     THEN ROUND(10000.0/COALESCE(bet_line,market_line),2)" +
      "   WHEN signal_type='ML' THEN ABS(COALESCE(bet_line,market_line))" +
      "   WHEN bet_price > 0 THEN ROUND(10000.0/bet_price,2)" +
      "   WHEN bet_price IS NOT NULL THEN ABS(bet_price)" +
      "   ELSE 110.0 END ELSE 0 END), 0) * 100, 2) as roi" +
      " FROM bet_signals WHERE game_date BETWEEN ? AND ? AND game_date >= '2026-04-09' AND outcome != 'pending'" +
      cohortPred + loggedPred + contamPred +
      " GROUP BY category ORDER BY category"
    ).all(fromDate, toDate, ...cohortParams);

    const overall = db.prepare(
      "SELECT COUNT(*) as plays," +
      " SUM(CASE WHEN outcome='win' THEN 1 ELSE 0 END) as wins," +
      " SUM(CASE WHEN outcome='loss' THEN 1 ELSE 0 END) as losses," +
      " SUM(CASE WHEN outcome='push' THEN 1 ELSE 0 END) as pushes," +
      " ROUND(SUM(pnl), 2) as total_pnl," +
      " ROUND(SUM(CASE" +
      "   WHEN signal_type='ML' AND COALESCE(bet_line,market_line) > 0" +
      "     THEN ROUND(10000.0/COALESCE(bet_line,market_line),2)" +
      "   WHEN signal_type='ML' THEN ABS(COALESCE(bet_line,market_line))" +
      // Totals 2026-08-23: use the struck price, not a flat 110. NOTE the
      // divergence from utils/wagered.js, which also falls back to the
      // market over/under price -- those columns live on game_log, not
      // bet_signals, and this query has no join. That fallback matters for
      // unlogged SIGNALS; every row here is a LOGGED BET and logged totals
      // carry bet_price (35 of 38 historical rows migrated 2026-08-23), so
      // the fallback is unreachable in practice for this population.
      // SQL PARITY with utils/wagered.js -- change both together.
      "   WHEN bet_price > 0 THEN ROUND(10000.0/bet_price,2)" +
      "   WHEN bet_price IS NOT NULL THEN ABS(bet_price)" +
      "   ELSE 110.0 END), 2) as wagered," +
      " ROUND(SUM(pnl) / NULLIF(SUM(CASE" +
      "   WHEN signal_type='ML' AND COALESCE(bet_line,market_line) > 0" +
      "     THEN ROUND(10000.0/COALESCE(bet_line,market_line),2)" +
      "   WHEN signal_type='ML' THEN ABS(COALESCE(bet_line,market_line))" +
      // Totals 2026-08-23: use the struck price, not a flat 110. NOTE the
      // divergence from utils/wagered.js, which also falls back to the
      // market over/under price -- those columns live on game_log, not
      // bet_signals, and this query has no join. That fallback matters for
      // unlogged SIGNALS; every row here is a LOGGED BET and logged totals
      // carry bet_price (35 of 38 historical rows migrated 2026-08-23), so
      // the fallback is unreachable in practice for this population.
      // SQL PARITY with utils/wagered.js -- change both together.
      "   WHEN bet_price > 0 THEN ROUND(10000.0/bet_price,2)" +
      "   WHEN bet_price IS NOT NULL THEN ABS(bet_price)" +
      "   ELSE 110.0 END), 0) * 100, 2) as roi" +
      " FROM bet_signals WHERE game_date BETWEEN ? AND ? AND game_date >= '2026-04-09' AND outcome NOT IN ('pending','push')" +
      cohortPred + loggedPred + contamPred
    ).get(fromDate, toDate, ...cohortParams);

    const signals = db.prepare(
      "SELECT bs.*," +
      " COALESCE(bs.market_line," +
      "  CASE WHEN bs.signal_side='away' THEN gl.market_away_ml" +
      "       WHEN bs.signal_side='home' THEN gl.market_home_ml" +
      "       ELSE NULL END) as market_line," +
      " gl.market_total, gl.away_score, gl.home_score" +
      " FROM bet_signals bs" +
      " LEFT JOIN game_log gl ON gl.game_date=bs.game_date AND gl.game_id=bs.game_id" +
      " WHERE bs.game_date BETWEEN ? AND ?" +
      "   AND bs.game_date >= '2026-04-09'" +
      // Locked bets ALWAYS visible in backtest — owner has money on them,
      // grading depends on them appearing. Prior to this guard, a locked
      // signal that got deactivated at rerun (edge no longer meets floor)
      // was invisible until grade time. See
      // docs/locked-bet-visibility-fix-2026-07-06.md.
      "   AND (bs.is_active = 1 OR bs.outcome != 'pending' OR bs.bet_line IS NOT NULL)" +
      cohortPredBS + loggedPredBS + contamPredBS +
      " ORDER BY bs.game_date, bs.id"
    ).all(fromDate, toDate, ...cohortParams);

    // Logged-bet CLV block. Only for mode=logged — it is the number that
    // distinguishes betting the day before from betting at close, and it
    // is meaningless over the full signal population (no bet_line => no
    // CLV). Segmented by closing-line PROVENANCE because this same route
    // backfills closing_line = market_line above, and for a locked row
    // market_line is frozen at lock — so those rows measure
    // beat-the-card, not beat-the-close. See
    // docs/one-click-bet-logging-design-2026-08-23.md.
    //
    // detectSource runs two capture-table lookups per pick, so it is
    // gated on a small population. Logged bets are in the low hundreds,
    // affordable here where it would not be over all signals.
    let clv = null;
    if (loggedOnly) {
      try {
        const { buildLoggedBetClv } = require('../services/clv-stats');
        // Provenance from the audit tags, not the closing==market heuristic.
        // 131 re-derived closes and 22 observed-no-audit rows are genuine
        // observations the heuristic would have mislabelled.
        const observedIds = new Set(db.prepare(
          "SELECT DISTINCT signal_id FROM bet_signal_audit "
          + "WHERE action IN ('set_closing_line','rederived_closing_line','observed_no_audit') "
          + "AND signal_id IS NOT NULL").all().map(r => r.signal_id));
        clv = buildLoggedBetClv(signals, {
          detectSource: signals.length <= 600,
          observedIds,
          // Verified closes only unless asked (#525), as on the CLV tab.
          includeUnverified: req.query.include_unverified === '1' || req.query.include_unverified === 'true',
        });
      } catch (e) {
        console.warn('[backtest] logged-bet CLV block failed (non-fatal): ' + e.message);
        clv = { error: e.message };
      }
    }
    // How many rows the contamination filter removed, so the UI can SHOW it.
    // A filter the operator cannot see is a filter that gets forgotten.
    let contamination = null;
    try {
      const cRow = db.prepare(
        "SELECT COUNT(*) n, "
        + "SUM(CASE WHEN g.market_contamination_reason IS NOT NULL THEN 1 ELSE 0 END) market, "
        + "SUM(CASE WHEN g.weather_contamination_reason IS NOT NULL THEN 1 ELSE 0 END) weather "
        + "FROM bet_signals bs JOIN game_log g "
        + "  ON g.game_date=bs.game_date AND g.game_id=bs.game_id "
        + "WHERE bs.game_date BETWEEN ? AND ? AND bs.game_date >= '2026-04-09' "
        + "  AND bs.outcome != 'pending' "
        + "  AND (g.market_contamination_reason IS NOT NULL OR g.weather_contamination_reason IS NOT NULL)"
        + cohortPredBS + loggedPredBS
      ).get(fromDate, toDate, ...cohortParams);
      contamination = {
        excluded: includeContaminated ? 0 : (cRow.n || 0),
        available: cRow.n || 0,
        market: cRow.market || 0,
        weather: cRow.weather || 0,
        included: includeContaminated,
      };
    } catch (e) {
      contamination = { error: e.message };
    }
    res.json({ overall, byCategory, signals, cohort: cohortArg, mode, clv, contamination });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Lineup-sensitivity ROI breakdown: were locked bets worse on games whose
// model output shifted noticeably between projected and confirmed lineups?
// Joins bet_signals to game_log on (game_date, game_id) so the proj_model_*
// vs model_* delta classifies each signal's parent game as 'stable' or
// 'shifted' using the same thresholds /api/games/:date applies inline.
// 'unknown' bucket: parent game has no projected snapshot OR no final
// model output yet. These are excluded from the comparative ROI line.
router.get('/backtest/lineup-sensitivity', (req, res) => {
  try {
    const { from, to, cohort } = req.query;
    const fromDate = from || '2026-04-09';
    const toDate = to || '2099-12-31';
    // Mirror /backtest cohort default (v7 = current epoch as of 2026-07-06).
    const cohortArg = (cohort || 'v7').toString();
    const filterByCohort = cohortArg !== 'all';
    const cohortPred = filterByCohort ? ' AND bs.cohort=?' : '';
    const params = filterByCohort
      ? [fromDate, toDate, cohortArg]
      : [fromDate, toDate];
    const rows = db.prepare(
      "SELECT bs.signal_type, bs.signal_side, bs.outcome, bs.pnl, bs.bet_line, bs.market_line, " +
      "  gl.proj_model_total, gl.proj_model_away_ml, gl.proj_model_home_ml, " +
      "  gl.model_total, gl.model_away_ml, gl.model_home_ml " +
      "FROM bet_signals bs " +
      "JOIN game_log gl ON gl.game_date = bs.game_date AND gl.game_id = bs.game_id " +
      "WHERE bs.game_date BETWEEN ? AND ? AND bs.outcome NOT IN ('pending','void')" +
      cohortPred
    ).all(...params);
    const buckets = { stable: [], shifted: [], large_shift: [], unknown: [] };
    for (const r of rows) {
      const sens = _lineupSensitivity({
        proj_model_total: r.proj_model_total,
        proj_model_away_ml: r.proj_model_away_ml,
        proj_model_home_ml: r.proj_model_home_ml,
        model_total: r.model_total,
        model_away_ml: r.model_away_ml,
        model_home_ml: r.model_home_ml,
      });
      if (!sens) buckets.unknown.push(r);
      else if (sens.status === 'large_shift') buckets.large_shift.push(r);
      else if (sens.status === 'shifted') buckets.shifted.push(r);
      else buckets.stable.push(r);
    }
    const summarize = arr => {
      const wins = arr.filter(x => x.outcome === 'win').length;
      const losses = arr.filter(x => x.outcome === 'loss').length;
      const pushes = arr.filter(x => x.outcome === 'push').length;
      const settled = arr.filter(x => x.outcome === 'win' || x.outcome === 'loss');
      const totalPnl = settled.reduce((s, x) => s + (x.pnl || 0), 0);
      // Assume to-win-100 stake: $100 risked per signal for ROI denominator.
      // Matches the Backtest tab convention.
      const stake = 100 * settled.length;
      const roi_pct = stake > 0 ? +(totalPnl / stake * 100).toFixed(2) : null;
      return {
        count: arr.length,
        settled_count: settled.length,
        wins, losses, pushes,
        total_pnl: +totalPnl.toFixed(2),
        roi_pct,
      };
    };
    res.json({
      cohort: cohortArg,
      from: fromDate, to: toDate,
      threshold: {
        total_match: _SENSITIVITY_TOTAL_MATCH,
        total_large: _SENSITIVITY_TOTAL_LARGE,
        ml_match_pp: _SENSITIVITY_ML_MATCH_PP,
        ml_large_pp: _SENSITIVITY_ML_LARGE_PP,
      },
      stable: summarize(buckets.stable),
      shifted: summarize(buckets.shifted),
      large_shift: summarize(buckets.large_shift),
      unknown: summarize(buckets.unknown),
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// weather route: see below

router.post('/jobs/rosters', requireAdminToken, async (req, res) => {
  console.log('[api] roster job fired');
  try {
    const result = await runRosterJob();
    res.json(result);
  } catch(e) { res.status(500).json({error:e.message}); }
});

// Per-team roster status diagnostic (diag/roster-per-team-status).
// READ-ONLY — does not touch team_rosters or call runRosterJob. Lets
// the operator confirm/refute the empty-teams hypothesis behind
// repeated 'no_roster_match' framing states without running the
// ingest blind.
//
// Three sections:
//
//   1. per_team_counts: SELECT team, COUNT(*), COUNT(role='POS'),
//      MAX(updated_at) FROM team_rosters GROUP BY team for ALL 30 teams
//      (or the subset in ?teams=). Empty teams show n_rows=0; teams
//      missing from the table show n_rows=null.
//
//   2. live_fetch: when ?probe=true, also calls the statsapi roster
//      endpoint for each requested team and reports {ok, n_active,
//      sample_names, status, error_message}. Isolates whether the
//      cause is upstream (statsapi 404/empty) or downstream (fetch
//      OK but team_rosters not populated → ingest path bug).
//
//   3. resolver_simulation: when ?resolve=team|name,team|name,...
//      runs the existing resolveCatcherMlbId logic against the
//      CURRENT team_rosters + catcher_framing state and reports
//      pass1 / pass2 candidates and the final mlb_id. Lets the
//      operator paste the four known cases and see exactly what the
//      resolver sees.
// Bookmarklet token endpoints (feat/bookmarklet-signed-token, 2026-08-03).
//
// POST /admin/bookmarklet/mint     — bumps kid, returns fresh token +
//                                    expires_at + kid. Bookmarklet.html
//                                    substitutes the token into the
//                                    bookmarklet source client-side and
//                                    renders a drag-link. Every mint
//                                    invalidates the previously-active
//                                    bookmark (kid++). Owner rotation
//                                    ergonomic tradeoff documented in
//                                    docs/bookmarklet-signed-token-design.md.
// GET  /admin/bookmarklet/status   — returns { kid, active, expires_at,
//                                    expired, expires_in_ms } — the
//                                    Model tab UI displays this next to
//                                    the "Rotate bookmarklet" button so
//                                    owner sees when the current token
//                                    lapses. No rotation cron per owner
//                                    2026-08-03 decision — silent
//                                    breakage is worse than the risk.
router.post('/admin/bookmarklet/mint', requireAdminToken, (req, res) => {
  const hmacKey = _bookmarkletHmacKey();
  if (!hmacKey) return res.status(503).json({
    error: 'BOOKMARKLET_HMAC_KEY env var not set (32+ chars required)',
    code: 'NOT_CONFIGURED',
  });
  const minted = _bookmarkletMint(hmacKey);
  res.json({
    token: minted.token,
    expires_at: minted.expires_at_iso,
    expires_at_ms: minted.expires_at_ms,
    kid: minted.kid,
    ttl_days: Math.round(BOOKMARKLET_TOKEN_TTL_MS / (24 * 60 * 60 * 1000)),
  });
});
router.get('/admin/bookmarklet/status', requireAdminToken, (req, res) => {
  const hmacKey = _bookmarkletHmacKey();
  const kid = _bookmarkletActiveKid();
  const expMs = _bookmarkletLastExpiresAt();
  const now = Date.now();
  res.json({
    kid,
    active: kid > 0,
    expires_at: expMs ? new Date(expMs).toISOString() : null,
    expires_at_ms: expMs,
    expires_in_ms: expMs ? (expMs - now) : null,
    expires_in_days: expMs ? Math.round((expMs - now) / (24 * 60 * 60 * 1000) * 10) / 10 : null,
    expired: expMs ? now > expMs : true,
    configured: !!hmacKey,
    ttl_days: Math.round(BOOKMARKLET_TOKEN_TTL_MS / (24 * 60 * 60 * 1000)),
  });
});

router.get('/admin/roster/per-team-status', requireAdminToken, async (req, res) => {
  try {
    const teamsParam = (req.query.teams || '').trim();
    const probe   = req.query.probe === 'true' || req.query.probe === '1';
    const resolve = (req.query.resolve || '').trim();

    // Per-team counts — one row per team in team_rosters PLUS one row
    // per known team that has no rows at all (LEFT JOIN on a derived
    // teams list).
    const counts = db.prepare(
        "SELECT team, COUNT(*) AS n_rows, "
      + "       SUM(CASE WHEN role='POS' THEN 1 ELSE 0 END) AS n_pos, "
      + "       SUM(CASE WHEN role='POS' AND position='C' THEN 1 ELSE 0 END) AS n_c, "
      + "       MAX(updated_at) AS last_updated_at_utc "
      + "FROM team_rosters GROUP BY team ORDER BY team"
    ).all();
    const seen = new Set(counts.map((r) => r.team));
    // The 30 MLB team abbreviations — hard-coded here so the
    // diagnostic surfaces teams whose entire row set is missing.
    // Same set as services/scraper.js MLB_TEAM_IDS.
    const ALL_TEAMS = ['ARI','ATL','BAL','BOS','CHC','CWS','CIN','CLE','COL',
                       'DET','HOU','KC','LAA','LAD','MIA','MIL','MIN','NYM',
                       'NYY','ATH','PHI','PIT','SD','SF','SEA','STL','TB',
                       'TEX','TOR','WAS'];
    for (const t of ALL_TEAMS) {
      if (!seen.has(t)) {
        counts.push({ team: t, n_rows: 0, n_pos: 0, n_c: 0, last_updated_at_utc: null });
      }
    }
    counts.sort((a, b) => a.team.localeCompare(b.team));
    // Age in hours since last_updated_at_utc — handy for spotting
    // single teams stuck on an old refresh while peers are fresh.
    const nowMs = Date.now();
    for (const r of counts) {
      if (r.last_updated_at_utc) {
        const t = Date.parse(r.last_updated_at_utc.replace(' ', 'T') + 'Z');
        r.age_hours = isNaN(t) ? null : Math.round((nowMs - t) / 36000) / 100;
      } else {
        r.age_hours = null;
      }
    }

    const out = { per_team_counts: counts };

    // Subset for probe/resolve. If ?teams= not given, default to
    // the four currently-broken cases so the operator can hit the
    // endpoint with no params and get all three sections for them.
    const requestedTeams = teamsParam
      ? teamsParam.split(',').map((s) => s.trim().toUpperCase()).filter(Boolean)
      : ['PIT', 'SEA', 'BOS', 'STL'];

    if (probe) {
      // Live statsapi roster fetch per team. Mirrors
      // services/scraper.js fetchActiveRosters' per-team request
      // exactly (same URL, same hydrate). Reports the active-count
      // and a few sample names + ids so the operator can confirm
      // the upstream is returning real data.
      const MLB_TEAM_IDS = {
        ARI:109,ATL:144,BAL:110,BOS:111,CHC:112,CWS:145,CIN:113,CLE:114,COL:115,
        DET:116,HOU:117,KC:118,LAA:108,LAD:119,MIA:146,MIL:158,MIN:142,NYM:121,
        NYY:147,ATH:133,PHI:143,PIT:134,SD:135,SF:137,SEA:136,STL:138,TB:139,
        TEX:140,TOR:141,WAS:120,
      };
      const ACTIVE_STATUS_CODE = 'A';
      out.live_fetch = {};
      for (const team of requestedTeams) {
        const teamId = MLB_TEAM_IDS[team];
        if (!teamId) {
          out.live_fetch[team] = { ok: false, error: 'unknown team abbreviation' };
          continue;
        }
        const url = 'https://statsapi.mlb.com/api/v1/teams/' + teamId
          + '/roster?rosterType=active&season=2026&hydrate=person(stats(type=season,sportId=1))';
        try {
          const r = await fetch(url, { headers: { 'Cache-Control': 'no-cache' } });
          if (!r.ok) {
            out.live_fetch[team] = { ok: false, status: r.status, statusText: r.statusText };
            continue;
          }
          const data = await r.json();
          const all = data.roster || [];
          const active = all.filter((p) => !p.status || !p.status.code || p.status.code === ACTIVE_STATUS_CODE);
          const dropped = all.filter((p) => p.status && p.status.code && p.status.code !== ACTIVE_STATUS_CODE);
          out.live_fetch[team] = {
            ok: true,
            n_raw_roster: all.length,
            n_after_active_filter: active.length,
            n_dropped_for_status: dropped.length,
            sample_active: active.slice(0, 5).map((p) => ({
              name: p.person?.fullName || null,
              id:   p.person?.id || null,
              pos:  p.position?.abbreviation || null,
              status: p.status?.code || null,
            })),
            sample_dropped: dropped.slice(0, 5).map((p) => ({
              name: p.person?.fullName || null,
              status: (p.status?.code || '') + '/' + (p.status?.description || ''),
            })),
          };
        } catch (e) {
          out.live_fetch[team] = { ok: false, error: e.message };
        }
      }
    }

    if (resolve) {
      // Format: TEAM|Name,TEAM|Name,... e.g.
      //   ?resolve=PIT|E. Rodriguez,SEA|J. Pereda,BOS|M. Gasper,STL|Jimmy Crooks
      //
      // Calls the EXACT same resolveCatcherMlbId production uses
      // (single source of truth — no reimplementation). Pass the
      // team as-is so the operator can pass lowercase to A/B test the
      // case-handling, or just type uppercase normally. The resolver
      // does its own .toUpperCase() so both produce the same result.
      //
      // Extra context fields (pass1/pass2 candidates, pos_rows_total)
      // are computed alongside so the operator sees WHERE the
      // resolution landed, but the final 'resolved_mlb_id' is the
      // authoritative value from the shared function.
      const { normName, stripSfx } = require('../utils/names');
      const { resolveCatcherMlbId } = require('../services/jobs');
      const items = resolve.split(',').map((s) => s.trim()).filter(Boolean);
      out.resolver_simulation = {};
      for (const item of items) {
        const pipe = item.indexOf('|');
        if (pipe < 0) {
          out.resolver_simulation[item] = { error: 'expected TEAM|Name' };
          continue;
        }
        const teamRaw  = item.slice(0, pipe).trim();
        const teamUpper = teamRaw.toUpperCase();
        const name = item.slice(pipe + 1).trim();
        const norm = stripSfx(normName(name));
        const parts = norm.split(' ');
        if (parts.length < 2) {
          out.resolver_simulation[item] = { team: teamRaw, name, error: 'normalized to <2 parts: "' + norm + '"' };
          continue;
        }
        const last = parts[parts.length - 1];
        const firstInit = parts[0][0];
        // PASS 1 candidate set — computed locally for diagnostic
        // visibility. The AUTHORITATIVE result below comes from the
        // shared resolveCatcherMlbId function so we can't drift
        // between sim and production again.
        const pass1 = [];
        try {
          const players = q.getPositionPlayers.all(teamUpper);
          for (const p of players) {
            const pn = stripSfx(normName(p.player_name));
            const pp = pn.split(' ');
            if (pp.length < 2) continue;
            if (pp[pp.length - 1] === last && pp[0][0] === firstInit) {
              pass1.push({ player_name: p.player_name, mlb_id: p.mlb_id, position: p.position });
            }
          }
        } catch (e) { /* surface via empty pass1 */ }
        const pass2 = [];
        try {
          if (q.getAllCatcherFramingNames) {
            for (const r of q.getAllCatcherFramingNames.all()) {
              if (!r.name) continue;
              const ci = r.name.indexOf(',');
              if (ci < 0) continue;
              const rLast  = stripSfx(normName(r.name.slice(0, ci)));
              const rFirst = stripSfx(normName(r.name.slice(ci + 1)));
              if (rLast === last && rFirst && rFirst[0] === firstInit) {
                pass2.push({ catcher_framing_name: r.name, mlb_id: r.mlb_id });
              }
            }
          }
        } catch (e) { /* surface via empty pass2 */ }
        let pos_rows_total = null;
        try { pos_rows_total = q.getPositionPlayers.all(teamUpper).length; } catch (_) {}
        // AUTHORITATIVE result — the same function processGameSignals
        // calls. Pass teamRaw (as the operator gave it) so the
        // resolver's own normalization is the thing under test;
        // production would pass lowercase here too.
        const resolved_mlb_id = resolveCatcherMlbId(teamRaw, name);
        out.resolver_simulation[item] = {
          team_input:        teamRaw,
          team_normalized:   teamUpper,
          name,
          normalized:        { first_init: firstInit, last },
          team_pos_rows_total: pos_rows_total,
          pass1_team_rosters_POS_candidates: pass1,
          pass2_catcher_framing_candidates: pass2,
          resolved_mlb_id,   // from the shared resolveCatcherMlbId
          honest_miss_reason:
            resolved_mlb_id != null ? null
            : pos_rows_total === 0 ? 'team_rosters has zero rows for this team'
            : pass1.length === 0 && pass2.length === 0 ? 'name not in POS roster and not in catcher_framing'
            : pass1.length > 1 ? 'team_rosters POS ambiguous'
            : pass2.length > 1 ? 'catcher_framing ambiguous'
            : null,
        };
      }
    }

    res.json(out);
  } catch (e) {
    console.error('[admin/roster/per-team-status] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Catcher framing ingest: pull Savant leaderboard → catcher_framing table.
// Park factors: pull Savant index_runs into the park_factors table.
// (2026-08-25)
//
// EXISTS SO THE SCHEDULED PATH CAN BE PROVEN WITHOUT WAITING FOR IT. The
// cron is monthly (0 5 1 * *), so a broken ingest would go unnoticed for
// up to four weeks. This runs the SAME function the cron calls, on the
// server, so 'does it work on Render' is answerable on deploy day rather
// than on the 1st.
router.post('/jobs/park-factors', requireAdminToken, async (req, res) => {
  console.log('[api] park-factors job fired');
  try {
    const result = await runParkFactorsJob(req.body && req.body.params);
    res.status(result && result.success ? 200 : 500).json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Read the table back, including provenance. No token: it is public
// reference data, and being able to SEE the pull date and source url
// without credentials is the point of storing them.
router.get('/park-factors', (req, res) => {
  try { res.json(q.listParkFactors.all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

router.post('/jobs/catcher-framing', requireAdminToken, async (req, res) => {
  console.log('[api] catcher-framing job fired');
  try {
    const result = await runCatcherFramingJob(req.body && req.body.year);
    res.json(result);
  } catch(e) { res.status(500).json({error:e.message}); }
});

// View the catcher_framing table (sorted by framing runs).
router.get('/catcher-framing', (req, res) => {
  try { res.json(q.listCatcherFraming.all()); }
  catch(e) { res.status(500).json({error:e.message}); }
});

// Historical (2023-2025) framing baseline ingest. Body may override
// seasonStart / seasonEnd / minPitches; defaults 2023, 2025, 750.
router.post('/jobs/catcher-framing-historical', requireAdminToken, async (req, res) => {
  console.log('[api] catcher-framing-historical job fired');
  try {
    const b = req.body || {};
    const result = await runCatcherFramingHistJob({
      seasonStart: b.seasonStart, seasonEnd: b.seasonEnd, minPitches: b.minPitches,
    });
    res.json(result);
  } catch(e) { res.status(500).json({error:e.message}); }
});

// View the catcher_framing_historical baseline (sorted by framing runs).
router.get('/catcher-framing-historical', (req, res) => {
  try { res.json(q.listCatcherFramingHist.all()); }
  catch(e) { res.status(500).json({error:e.message}); }
});

// Fielding Run Value ingest (non-catcher position players, Build B). Body
// may override seasonStart / seasonEnd; defaults to the current season.
router.post('/jobs/fielding-frv', requireAdminToken, async (req, res) => {
  console.log('[api] fielding-frv job fired');
  try {
    const b = req.body || {};
    const result = await runFieldingFrvJob({ seasonStart: b.seasonStart, seasonEnd: b.seasonEnd });
    res.json(result);
  } catch(e) { res.status(500).json({error:e.message}); }
});

// View the fielding_frv table (sorted by total runs).
router.get('/fielding-frv', (req, res) => {
  try { res.json(q.listFieldingFrv.all()); }
  catch(e) { res.status(500).json({error:e.message}); }
});

// Standalone FanGraphs RosterResource pull. The same job runs as phase 2
// of /jobs/rosters; this endpoint exists so an operator can refresh the
// FG overlay without redoing the full statsapi roster pull.
router.post('/jobs/fg-roles', requireAdminToken, async (req, res) => {
  console.log('[api] fg-roles job fired');
  try {
    const result = await runFangraphsRolesJob();
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual SP/RP override. Wins over both fg_role and the GS/G heuristic in
// the runRosterJob resolution chain. Body: { mlb_id, role, reason }.
// role must be 'SP' or 'RP'. The override is also re-applied to
// team_rosters.role on next runRosterJob so it survives a roster refresh.
router.post('/pitcher-role-override', requireAdminToken, (req, res) => {
  try {
    const { mlb_id, role, reason } = req.body || {};
    if (!mlb_id || !Number.isInteger(mlb_id)) {
      return res.status(400).json({ error: 'mlb_id (integer) required' });
    }
    if (role !== 'SP' && role !== 'RP') {
      return res.status(400).json({ error: 'role must be "SP" or "RP"' });
    }
    q.setRoleOverride.run(mlb_id, role, reason || null);
    db.prepare("UPDATE team_rosters SET role=? WHERE mlb_id=?").run(role, mlb_id);
    res.json({ success: true, mlb_id, role, reason: reason || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/pitcher-role-override/:mlb_id', requireAdminToken, (req, res) => {
  try {
    const mlb_id = parseInt(req.params.mlb_id, 10);
    if (!Number.isInteger(mlb_id)) {
      return res.status(400).json({ error: 'mlb_id must be an integer' });
    }
    const info = q.deleteRoleOverride.run(mlb_id);
    // Reapply fg_role (if any) so the row reverts to the next-priority
    // value instead of being left at the override's last value.
    const fg = q.getFgRoleByMlbId.get(mlb_id);
    if (fg) {
      const collapsed = fg.role === 'SP' ? 'SP' : 'RP';
      db.prepare("UPDATE team_rosters SET role=? WHERE mlb_id=?").run(collapsed, mlb_id);
    }
    // If no fg_role, the GS/G role from the most recent statsapi pull
    // remains in team_rosters — no action needed here.
    res.json({ success: true, mlb_id, removed: info.changes, reverted_to_fg_role: !!fg });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/pitcher-role-override', (req, res) => {
  try { res.json(q.listRoleOverrides.all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Pitcher wOBA override CRUD. Used to patch obviously-wrong FG
// projections that haven't been corrected upstream. Body for POST:
//   { player_name, vs_hand: 'L'|'R', woba: number, reason?: string }
// Applies to projection lookups only (not actuals). Removed by:
//   DELETE /pitcher-woba-override/:player_name/:vs_hand
router.post('/pitcher-woba-override', requireAdminToken, (req, res) => {
  try {
    const { player_name, vs_hand, woba, reason } = req.body || {};
    if (!player_name || typeof player_name !== 'string') {
      return res.status(400).json({ error: 'player_name (string) required' });
    }
    if (vs_hand !== 'L' && vs_hand !== 'R') {
      return res.status(400).json({ error: 'vs_hand must be "L" or "R"' });
    }
    const w = parseFloat(woba);
    if (isNaN(w) || w < 0 || w > 0.8) {
      return res.status(400).json({ error: 'woba must be a number between 0 and 0.8' });
    }
    q.setWobaOverride.run(player_name, vs_hand, w, reason || null);
    res.json({ success: true, player_name, vs_hand, woba: w, reason: reason || null });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/pitcher-woba-override/:player_name/:vs_hand', requireAdminToken, (req, res) => {
  try {
    const player_name = decodeURIComponent(req.params.player_name);
    const vs_hand = req.params.vs_hand;
    if (vs_hand !== 'L' && vs_hand !== 'R') {
      return res.status(400).json({ error: 'vs_hand must be "L" or "R"' });
    }
    const info = q.deleteWobaOverride.run(player_name, vs_hand);
    res.json({ success: true, player_name, vs_hand, removed: info.changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/pitcher-woba-override', (req, res) => {
  try { res.json(q.listWobaOverrides.all()); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual opener override for a specific game-side. Wins over the
// auto-detection in detectOpeners. Body:
//   { game_date, game_id, side, is_opener, bulk_guy?, planned_batters?, set_by?, reason? }
// side ∈ ('away','home'). is_opener is required so the user can both
// flag a missed opener (1) and explicitly mark a false-positive (0).
router.post('/opener-override', requireAdminToken, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.game_date || !/^\d{4}-\d{2}-\d{2}$/.test(b.game_date)) {
      return res.status(400).json({ error: 'game_date (YYYY-MM-DD) required' });
    }
    if (!b.game_id || typeof b.game_id !== 'string') {
      return res.status(400).json({ error: 'game_id (string) required' });
    }
    if (b.side !== 'away' && b.side !== 'home') {
      return res.status(400).json({ error: 'side must be "away" or "home"' });
    }
    if (b.is_opener !== 0 && b.is_opener !== 1) {
      return res.status(400).json({ error: 'is_opener must be 0 or 1' });
    }
    // opener_name (piece 2 of feat/opener-name-override): optional pin
    // for the OPENER's pitcher name. When set, detectOpeners writes it
    // into away_sp/home_sp for the side so the opener-forecast path
    // resolves against the correct pitcher. Null/missing = "don't
    // touch the SP slot", which is the legacy behavior.
    if (b.opener_name != null && typeof b.opener_name !== 'string') {
      return res.status(400).json({ error: 'opener_name must be a string if present' });
    }
    // PARTIAL UPDATE, because two independent controls write this row.
    // (feat/roster-pitcher-picker, 2026-09-19)
    //
    // The card now has a picker on the opener slot AND one on the bulk
    // slot, both POSTing here. setOpenerOverride overwrites every
    // column, so a bulk-only save would null a pinned opener_name and
    // vice versa. Convention matches PATCH /games/:date/:id/lineup:
    //   key ABSENT  -> keep whatever the row already holds
    //   key null    -> clear it (how you un-set a wrong bulk pitcher)
    // is_opener stays REQUIRED and is never inherited -- it is the one
    // field whose whole purpose is to state an intent explicitly, and a
    // silent carry-over is how a false-positive override would outlive
    // the operator marking it 0.
    const prev = q.getOpenerOverride.get(b.game_date, b.game_id, b.side) || {};
    const pick = (k) => (k in b) ? b[k] : (prev[k] != null ? prev[k] : null);
    const str = (v) => (typeof v === 'string' && v.trim()) ? v.trim() : null;
    const int = (v) => Number.isInteger(v) ? v : null;
    const hand = (v) => (v === 'L' || v === 'R' || v === 'S') ? v : null;
    // An id belongs to the name it arrived with. When this request
    // supplies a name and no id, the stored id MUST NOT be inherited --
    // same rule as upsertGame's away_sp_id CASE ("THE ID MUST NEVER
    // OUTLIVE THE NAME IT BELONGS TO", db/schema.js ~2470). Inheriting
    // here would be the quiet version of that bug, one table over.
    const idFor = (nameKey, idKey) => {
      if (nameKey in b) return (idKey in b) ? int(b[idKey]) : null;
      return prev[idKey] != null ? prev[idKey] : null;
    };
    const handFor = (nameKey, handKey) => {
      if (nameKey in b) return (handKey in b) ? hand(b[handKey]) : null;
      return prev[handKey] != null ? prev[handKey] : null;
    };
    const payload = {
      game_date: b.game_date,
      game_id: b.game_id,
      side: b.side,
      is_opener: b.is_opener,
      bulk_guy:         str(pick('bulk_guy')),
      bulk_guy_id:      idFor('bulk_guy', 'bulk_guy_id'),
      bulk_guy_hand:    handFor('bulk_guy', 'bulk_guy_hand'),
      opener_name:      str(pick('opener_name')),
      opener_name_id:   idFor('opener_name', 'opener_name_id'),
      opener_name_hand: handFor('opener_name', 'opener_name_hand'),
      pick_source:      str(pick('pick_source')),
      off_roster:       (b.off_roster === 1 || b.off_roster === true) ? 1
                        : ('off_roster' in b) ? 0 : (prev.off_roster ? 1 : 0),
      planned_batters:  int(pick('planned_batters')),
      set_by:           str(pick('set_by')),
      reason:           str(pick('reason')),
    };
    // A roster-backed pick carries an id; the free-text escape hatch is
    // the ONLY way to get a name with no id, and it must say so. Without
    // this, a client that merely forgot the id is indistinguishable from
    // a deliberate off-roster callup -- and off_roster is exactly what
    // the card's warning badge reads.
    const namedNoId = (payload.bulk_guy && payload.bulk_guy_id == null)
                   || (payload.opener_name && payload.opener_name_id == null);
    if (namedNoId && !payload.off_roster) {
      return res.status(400).json({
        error: 'a pitcher name without an mlb id requires off_roster:1 and '
             + 'pick_source:free_text (a roster pick always carries its id)',
      });
    }
    if (payload.off_roster && !payload.pick_source) payload.pick_source = 'free_text';
    q.setOpenerOverride.run(payload);
    // Re-run detection for the date so the override propagates into
    // game_log immediately (instead of waiting for the next lineup job),
    // then RE-PRICE this one game.
    //
    // AWAITED, unlike the fire-and-forget call this replaces. That call
    // returned success before detection had written bulk_guy_{side}, and
    // the UI's loadGamesFromDB() fires the moment the POST resolves --
    // so the operator's own save could render the pre-edit row and look
    // like it had been ignored.
    //
    // processGameSignals is what re-prices (it calls runModel in
    // 'opener_aware' mode, services/jobs.js ~1014). The SP path has
    // always done this via PATCH .../lineup; the bulk path never did,
    // which is why changing the bulk pitcher used to require a manual
    // "Rerun Model". Scoped to the edited game, not the slate.
    try {
      await detectOpeners(b.game_date);
      const gameRow = q.getGameById.get(b.game_date, b.game_id);
      if (gameRow) processGameSignals(gameRow, getWobaIndex(), getSettings());
    } catch (e) {
      // The override IS written at this point. Report the repricing
      // failure rather than swallowing it, so the operator knows the
      // edit landed but the number beside it is still the old one.
      console.warn('[api] post-override detect/reprice failed: ' + e.message);
      return res.json({ success: true, ...payload, repriced: false, reprice_error: e.message });
    }
    res.json({ success: true, ...payload, repriced: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/opener-override/:game_date/:game_id/:side', requireAdminToken, (req, res) => {
  try {
    const { game_date, game_id, side } = req.params;
    if (side !== 'away' && side !== 'home') {
      return res.status(400).json({ error: 'side must be "away" or "home"' });
    }
    const info = q.deleteOpenerOverride.run(game_date, game_id, side);
    detectOpeners(game_date).catch(e =>
      console.warn('[api] post-delete detectOpeners failed: ' + e.message));
    res.json({ success: true, removed: info.changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/opener-override/:game_date', (req, res) => {
  try { res.json(q.listOpenerOverridesByDate.all(req.params.game_date)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual lineup override CRUD (feat/lineup-override-backend). Allows a
// caller to replace a side's 9-batter lineup while RotoWire's
// projection is stale (e.g. opposing SP flipped hand and the team
// hasn't posted the platoon-adjusted lineup yet). Applied at lineup
// write time only while the side's incoming status is 'projected';
// 'confirmed' RotoWire lineup auto-clears the override. Auth-gated
// like other writes; reads stay open.
router.post('/lineup-override', requireAdminToken, (req, res) => {
  try {
    const b = req.body || {};
    if (!b.game_date || !/^\d{4}-\d{2}-\d{2}$/.test(b.game_date)) {
      return res.status(400).json({ error: 'game_date (YYYY-MM-DD) required' });
    }
    if (!b.game_id || typeof b.game_id !== 'string') {
      return res.status(400).json({ error: 'game_id (string) required' });
    }
    if (b.side !== 'away' && b.side !== 'home') {
      return res.status(400).json({ error: 'side must be "away" or "home"' });
    }
    // Lineup validation: exactly 9 batters, each with non-empty name
    // and hand ∈ {L,R,S}. Order is preserved verbatim (slot N gets
    // PA_WEIGHTS[N] downstream — see services/model.js perBatterEW).
    if (!Array.isArray(b.lineup) || b.lineup.length !== 9) {
      return res.status(400).json({ error: 'lineup must be an array of exactly 9 batters' });
    }
    for (let i = 0; i < 9; i++) {
      const x = b.lineup[i];
      if (!x || typeof x !== 'object') {
        return res.status(400).json({ error: 'lineup[' + i + '] must be an object' });
      }
      if (typeof x.name !== 'string' || !x.name.trim()) {
        return res.status(400).json({ error: 'lineup[' + i + '].name must be a non-empty string' });
      }
      if (x.hand !== 'L' && x.hand !== 'R' && x.hand !== 'S') {
        return res.status(400).json({ error: 'lineup[' + i + '].hand must be "L", "R", or "S"' });
      }
    }

    // Normalize the lineup entries to the shape RotoWire-parsed
    // lineups use ({name, hand, pos}), so downstream code can treat
    // an override identically to a projected lineup.
    const normalizedLineup = b.lineup.map(x => ({
      name: x.name.trim(),
      hand: x.hand,
      pos: (typeof x.pos === 'string' && x.pos.trim()) ? x.pos.trim() : null,
    }));

    // Name-resolution warning (fix/lineup-warning-uses-fuzzylookup,
    // 2026-07-24). Original check did exact-key + startsWith prefix
    // scan and OVER-REPORTED — flagged names like "J. Crawford" and
    // "V. Robles" that fuzzyLookup would resolve fine via Stage 5
    // (abbrev + teamHint). The false-positive warning fired on 3 of 9
    // core SEA starters and made the modal's blocking confirm
    // effectively useless (users couldn't tell false positives from
    // real problems).
    //
    // Now uses the shared fuzzyLookup — the same resolver
    // getBatterWoba consults at score time. If fuzzyLookup returns
    // null across all four batter sub-maps, the name will genuinely
    // fall back to BAT_DFLT (league average) and deserves the warning.
    // If it returns a hit on ANY sub-map, the model will resolve it,
    // no warning needed.
    //
    // teamHint (per-side) is required for Stage 5 (LOOKUP-abbrev +
    // teamHint scans entries ending in team code). Pulled from
    // game_log for the pricing side — the same team that will feed
    // getBatterWoba downstream.
    let unresolvedNames = [];
    try {
      const idx = getWobaIndex();
      const gameRow = q.getGameById.get(b.game_date, b.game_id);
      const teamHint = gameRow
        ? (b.side === 'away' ? gameRow.away_team : gameRow.home_team)
        : null;
      for (const x of normalizedLineup) {
        // Check all four batter sub-maps in the same order
        // getBatterWoba does. Any hit clears the warning.
        const hit = fuzzyLookup(idx['bat-proj-lhp'] || {}, x.name, teamHint)
                 || fuzzyLookup(idx['bat-act-lhp']  || {}, x.name, teamHint)
                 || fuzzyLookup(idx['bat-proj-rhp'] || {}, x.name, teamHint)
                 || fuzzyLookup(idx['bat-act-rhp']  || {}, x.name, teamHint);
        if (!hit) unresolvedNames.push(x.name);
      }
    } catch (e) {
      console.warn('[lineup-override] name-resolution check failed (non-fatal): ' + e.message);
    }

    q.setLineupOverride.run(
      b.game_date, b.game_id, b.side,
      JSON.stringify(normalizedLineup),
      b.set_by || null,
      b.reason || null
    );

    // Immediate model rerun. Write the overridden lineup into game_log
    // directly + flag the side's status as 'projected' (override is a
    // guess, not confirmed), then call processGameSignals on the
    // refreshed row. The next lineup-job pass will re-apply the
    // override (idempotent via the integration in services/jobs.js),
    // so this immediate write is for snappy feedback only — durability
    // comes from the lineup-job integration.
    let modelRerun = null;
    try {
      const sideCol = b.side === 'away' ? 'away_lineup_json' : 'home_lineup_json';
      const statusCol = b.side === 'away' ? 'away_lineup_status' : 'home_lineup_status';
      const lineupJsonStr = JSON.stringify(normalizedLineup);
      db.prepare(
        "UPDATE game_log SET " + sideCol + "=?, " + statusCol + "=?,"
        + " updated_at=datetime('now')"
        + " WHERE game_date=? AND game_id=?"
      ).run(lineupJsonStr, 'projected', b.game_date, b.game_id);
      const row = q.getGameById.get(b.game_date, b.game_id);
      if (row) {
        const wobaIdx = getWobaIndex();
        const settings = getSettings();
        processGameSignals(row, wobaIdx, settings);
        modelRerun = 'ok';
      } else {
        modelRerun = 'no-row';
      }
    } catch (e) {
      modelRerun = 'failed: ' + e.message;
      console.warn('[lineup-override] post-write rerun failed: ' + e.message);
    }

    res.json({
      success: true,
      game_date: b.game_date,
      game_id: b.game_id,
      side: b.side,
      batters: normalizedLineup.length,
      unresolved_names: unresolvedNames,
      model_rerun: modelRerun,
      set_by: b.set_by || null,
      reason: b.reason || null,
    });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.delete('/lineup-override/:game_date/:game_id/:side', requireAdminToken, (req, res) => {
  try {
    const { game_date, game_id, side } = req.params;
    if (side !== 'away' && side !== 'home') {
      return res.status(400).json({ error: 'side must be "away" or "home"' });
    }
    const info = q.deleteLineupOverride.run(game_date, game_id, side);
    res.json({ success: true, removed: info.changes });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/lineup-override/:game_date', (req, res) => {
  try { res.json(q.listLineupOverridesByDate.all(req.params.game_date)); }
  catch (e) { res.status(500).json({ error: e.message }); }
});

// Active-roster position players (feat/lineup-override-ui, 2026-07-24).
// Feeds the lineup-edit dropdowns. Team code is case-insensitive; the
// underlying team_rosters.team is stored uppercase, so upcase before
// query. Returns POS-only rows (no pitchers) with the player_name form
// as-stored, plus batter handedness (L/R/S) and position code so the
// UI can auto-fill hand and sort/label by position.
//
// Response shape: [{ player_name, hand, position }] ordered by position
// then player_name. Empty array = roster unknown (team not in the
// active 26-man table yet). No auth; read-only.
router.get('/roster/:team', (req, res) => {
  try {
    const team = String(req.params.team || '').toUpperCase();
    if (!team) return res.status(400).json({ error: 'team required' });
    const rows = db.prepare(
      "SELECT player_name, hand, position FROM team_rosters " +
      "WHERE team = ? AND role = 'POS' " +
      "ORDER BY position, player_name"
    ).all(team);
    res.json(rows);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Pitchers for the card's SP / bulk-pitcher dropdown
// (feat/roster-pitcher-picker, 2026-09-19). The pitcher-side counterpart
// to /roster/:team above, which is POS-only and therefore excluded every
// pitcher -- which is why the SP edit was a free-text box with a
// separate R/L guess beside it while the roster already knew both.
//
// Response shape:
//   [{ player_name, mlb_id, hand, role, tier }]
//   tier = 'active'  -- on the current 26-man (team_rosters)
//        | 'season'  -- on team_rosters_season only: IL'd, optioned, or
//                       traded away. Offered, but the UI groups these
//                       under "Not on the active roster" so picking one
//                       is a deliberate act.
// Active rows come first; season-only rows are appended, de-duplicated
// against the active tier on stripSfx(normName()) so an accent or a
// "J. Smith" form cannot produce the same pitcher twice.
//
// EVERY ROW CARRIES mlb_id AND hand OR IT IS NOT RETURNED. The whole
// point is that a selection writes the join key, so a row that cannot
// supply one is worse than absent -- it would silently reintroduce the
// name-only write this branch exists to remove. Dropped rows are
// counted in the X-Picker-Dropped header rather than vanishing (a
// silent drop is indistinguishable from an empty roster).
//
// Measured 2026-09-19 on data/mlb.db (rosters refreshed 09-14): 419
// active pitchers over 30 teams, 13-14 per team, 100% mlb_id and 100%
// hand -- so nothing is dropped today and the header should read 0.
// Re-run: node scripts/test-pitcher-picker.js
//
// No auth; read-only, same as /roster/:team.
router.get('/pitchers/:team', (req, res) => {
  try {
    const team = String(req.params.team || '').toUpperCase();
    if (!team) return res.status(400).json({ error: 'team required' });
    const { normName, stripSfx } = require('../utils/names');
    const key = (n) => stripSfx(normName(n || ''));
    let dropped = 0;
    const usable = (r) => {
      const ok = r && r.player_name && r.mlb_id != null && r.hand;
      if (!ok) dropped++;
      return ok;
    };
    const active = q.getTeamPitchers.all(team).filter(usable)
      .map(r => ({ ...r, tier: 'active' }));
    const seen = new Set(active.map(r => key(r.player_name)));
    const season = q.getTeamPitchersSeason.all(team).filter(usable)
      .filter(r => !seen.has(key(r.player_name)))
      .map(r => ({ ...r, tier: 'season' }));
    res.set('X-Picker-Dropped', String(dropped));
    res.json(active.concat(season));
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Suppressed signals from the LATEST processGameSignals run per game
// (feat/display-suppressed-signal-edge, 2026-07-25). The card UI shows
// muted amber pills for hard-cap suppressions so the user can tell
// "no edge" from "edge exceeded the cap and no signal fired." Pulls
// verbatim from bet_signal_audit — same computation, no re-derivation
// in the UI or here.
//
// Correctness rules:
//   1. Only the LATEST processGameSignals run's audit rows are surfaced.
//      Every recompute inserts new audit rows for still-suppressed
//      signals; older rows are historical. Filter by created_at ≥
//      (game_log.updated_at - 5s) — the small buffer covers the case
//      where the audit-write completes fractionally after the row
//      update (both happen inside the same processGameSignals call).
//   2. If a bet_signals row for the same (game_date, game_id,
//      signal_type, signal_side) currently exists and is active, the
//      signal is emitting right now → skip the suppression (it's from
//      a prior run before a line moved past the cap threshold).
//   3. Detail JSON is parsed here so the UI doesn't have to; response
//      exposes edge/marketLine/modelLine/reason as flat fields.
//
// Response shape (per element):
//   { game_id, signal_type, signal_side, edge_pp, market_line,
//     model_line, reason, category, computed_at }
// Empty array = no suppressions on the slate.
router.get('/suppressed-signals/:date', (req, res) => {
  try {
    const date = req.params.date;
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    // Pull the latest-run audit rows. GROUP BY takes MAX(id) per
    // (game_id, signal_type, signal_side) — inside a single run each
    // suppression writes one row, so MAX(id) reliably picks that run's
    // entry. The join to game_log's updated_at ensures we're anchored
    // to the CURRENT computation, not history from prior runs where
    // updated_at has since moved past those audit rows.
    const rows = db.prepare(
      "SELECT bsa.game_id, bsa.signal_type, bsa.signal_side, bsa.detail, bsa.created_at " +
      "FROM bet_signal_audit bsa " +
      "INNER JOIN ( " +
      "  SELECT MAX(id) AS max_id " +
      "  FROM bet_signal_audit " +
      // Market-gate suppressions are surfaced here too. They are a
      // DIFFERENT action so the edge-cap burst alarm stays clean, but the
      // operator needs to see both -- 'no signal and no explanation' is
      // the exact thing this endpoint exists to prevent.
      "  WHERE game_date = ? AND action IN ('suppressed_edge_cap','suppressed_market_gate') " +
      "  GROUP BY game_id, signal_type, signal_side " +
      ") latest ON bsa.id = latest.max_id " +
      "JOIN game_log gl ON gl.game_date = bsa.game_date AND gl.game_id = bsa.game_id " +
      "WHERE bsa.created_at >= datetime(gl.updated_at, '-5 seconds')"
    ).all(date);

    // Filter out suppressions where the same (gid, type, side) is
    // currently active in bet_signals — an emitting signal supersedes
    // any historical suppression. In practice this should be rare
    // (the created_at ≥ updated_at filter already anchors to the
    // latest run, so if the latest run emitted the signal, no
    // corresponding suppression audit row is produced), but adding
    // it defensively for the edge case where audit-write races with
    // signal-write within a single run.
    const activeSigs = new Set(
      db.prepare(
        "SELECT game_id || '|' || signal_type || '|' || signal_side AS k " +
        "FROM bet_signals WHERE game_date = ? AND is_active = 1"
      ).all(date).map(r => r.k)
    );

    const out = [];
    for (const r of rows) {
      const k = r.game_id + '|' + r.signal_type + '|' + r.signal_side;
      if (activeSigs.has(k)) continue;
      let d = {};
      try { d = JSON.parse(r.detail || '{}'); } catch (_) { d = {}; }
      out.push({
        game_id: r.game_id,
        signal_type: r.signal_type,
        signal_side: r.signal_side,
        // edge stored as fractional (0.0941 = 9.41pp); UI displays pp
        edge_pp: (typeof d.edge === 'number') ? +(d.edge * 100).toFixed(1) : null,
        market_line: d.marketLine != null ? d.marketLine : null,
        model_line: d.modelLine != null ? d.modelLine : null,
        category: d.category || null,
        reason: d.reason || 'edge_hard_cap',
        computed_at: r.created_at,
      });
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Parameter sweep — admin-only diagnostic that re-scores a historical
// date window under a battery of settings combinations and reports ROI
// by bet direction. Snapshot-aware: each game's date determines which
// woba_data_snapshot rows feed runModel, so the sweep sees only the
// information available at game time (current woba_data is hindsight-
// contaminated and intentionally NOT consulted).
//
// Modes:
//   univariate — 4 params x 9 settings each, others held at base.
//   joint      — 5^4 = 625 cartesian combinations.
//
// Joint mode is heavy: 625 combinations x ~120 games x runModel cost
// may take minutes. Run from a host that can hold the connection.
// Asynchronous parameter sweep (feat/totals-sweep-async). The sweep is
// CPU-heavy — full-window runs are 6+ minutes on prod data, which
// blows Render's request timeout. POST validates + inserts a
// 'running' row + returns the run_id immediately. The actual sweep
// runs in the background (kicked off via setImmediate so it doesn't
// block the response). When done, the background closure UPDATEs the
// row with results_json + status='done'; if it throws, status='error'
// with the message. GET endpoints below read the row.
function humanizeSec(s) {
  if (!Number.isFinite(s) || s <= 0) return 'unknown';
  if (s < 90)        return s + 's';
  if (s < 3600)      return (s / 60).toFixed(1) + 'm';
  return (s / 3600).toFixed(1) + 'h';
}

router.post('/admin/parameter-sweep', requireAdminToken, async (req, res) => {
  try {
    const b = req.body || {};
    const mode = b.mode;
    if (mode !== 'univariate' && mode !== 'joint') {
      return res.status(400).json({ error: 'mode must be "univariate" or "joint"' });
    }
    if (!b.from || !/^\d{4}-\d{2}-\d{2}$/.test(b.from)) {
      return res.status(400).json({ error: 'from (YYYY-MM-DD) required' });
    }
    if (!b.to || !/^\d{4}-\d{2}-\d{2}$/.test(b.to)) {
      return res.status(400).json({ error: 'to (YYYY-MM-DD) required' });
    }
    if (b.from > b.to) {
      return res.status(400).json({ error: 'from must be <= to' });
    }
    // Tuning opts (feat/totals-sweep):
    //   optimizeFor: 'totals' | 'ml' | 'all' (default 'all').
    //   minTotalsSample: low_sample threshold on overs+unders count (default 30).
    //   minMlSample: low_sample threshold on favs+dogs count (default 30).
    //   trainFraction: 0 < x < 1 (default 0.7); whole-day partition.
    //   topN: top-K combos to re-score on TEST (default 10).
    //   betSelection: 'emit_floor' | 'above_ui_floor' (default
    //     'emit_floor'; 'ui_highlight' still accepted as the legacy
    //     name, normalised below). Which aggregate drives ranking. Both
    //     are always computed and reported side-by-side per combo
    //     (target_emit + target_highlight). emit_floor matches prior
    //     sweep behavior (every signal >= SIGNAL_EMIT_FLOOR_PP);
    //     above_ui_floor ranks by ROI over the subset clearing the UI
    //     floors. That is NOT the subset the operator bets — the old
    //     comment here said it was; 76 of 249 logged continuous-edge
    //     bets fall below those floors (corrected 2026-09-17).
    const optimizeFor = (b.optimizeFor || 'all').toLowerCase();
    if (!['totals', 'ml', 'all'].includes(optimizeFor)) {
      return res.status(400).json({ error: 'optimizeFor must be "totals", "ml", or "all"' });
    }
    const minTotalsSample = (b.minTotalsSample != null) ? Number(b.minTotalsSample) : 30;
    if (!Number.isFinite(minTotalsSample) || minTotalsSample < 0) {
      return res.status(400).json({ error: 'minTotalsSample must be a non-negative number' });
    }
    const minMlSample = (b.minMlSample != null) ? Number(b.minMlSample) : 30;
    if (!Number.isFinite(minMlSample) || minMlSample < 0) {
      return res.status(400).json({ error: 'minMlSample must be a non-negative number' });
    }
    const trainFraction = (b.trainFraction != null) ? Number(b.trainFraction) : 0.7;
    if (!(trainFraction > 0 && trainFraction < 1)) {
      return res.status(400).json({ error: 'trainFraction must be strictly between 0 and 1' });
    }
    const topN = (b.topN != null) ? Number(b.topN) : 10;
    if (!Number.isFinite(topN) || topN < 1) {
      return res.status(400).json({ error: 'topN must be a positive integer' });
    }
    const betSelectionRaw = (b.betSelection || 'emit_floor').toLowerCase();
    // Legacy alias: the value was named 'ui_highlight' until 2026-09-17
    // and two stored runs' params carry it. Accept and normalise rather
    // than 400 on a request that used to be valid.
    const betSelection = betSelectionRaw === 'ui_highlight' ? 'above_ui_floor' : betSelectionRaw;
    if (!['emit_floor', 'above_ui_floor'].includes(betSelection)) {
      return res.status(400).json({ error: 'betSelection must be "emit_floor" or "above_ui_floor"' });
    }

    // In-flight dedupe. Render's single instance can't run two sweeps
    // concurrently — the event loop saturates and concurrent runs
    // produce HTTP 000 polls (the symptom that triggered the
    // fix/sweep-runaway-loop investigation). Boot-time orphan cleanup
    // in server.js clears any rows left 'running' by a previous crash,
    // so anything reported here is a genuine live run.
    const inFlight = q.getRunningParameterSweepRuns.all();
    if (inFlight.length) {
      const cur = inFlight[0];
      let curParams = null;
      try { curParams = JSON.parse(cur.params_json); } catch (e) { /* best-effort */ }
      return res.status(409).json({
        error: 'a parameter-sweep run is already in flight; only one sweep at a time',
        in_flight: {
          run_id: cur.run_id,
          started_at: cur.started_at,
          params: curParams,
        },
        hint: 'poll GET /api/admin/parameter-sweep/' + cur.run_id + ' until status="done", then retry',
      });
    }

    // ---- async dispatch
    const runId = crypto.randomUUID();
    const params = {
      mode, from: b.from, to: b.to,
      optimizeFor, minTotalsSample, minMlSample, trainFraction, topN,
      betSelection,
    };
    const startedAt = nowPtIso();
    // Up-front runtime estimate so the operator knows whether to expect
    // ~20m (univariate) or ~3.5h (joint × full window) before they
    // start polling. Calibrated against the actual run_id 0bb9be83
    // window timings — see services/parameter-sweep.js
    // estimateRuntimeSec for the per-call constants.
    const { estimateRuntimeSec } = require('../services/parameter-sweep');
    const expectedRuntimeSec = estimateRuntimeSec(mode, b.from, b.to, topN);
    q.insertParameterSweepRun.run(runId, JSON.stringify(params), startedAt);

    // setImmediate so the response goes out BEFORE the sweep starts
    // chewing the event loop. The sweep itself is synchronous JS once
    // it begins — even a properly-awaited async call would block
    // because runModel/scoreGames don't yield. Splitting the work over
    // event-loop ticks would require a deeper refactor of the inner
    // loop; for now, "first sweep wins the event loop until it's
    // done" is acceptable since this is an admin-only endpoint.
    setImmediate(() => {
      const { runParameterSweep } = require('../services/parameter-sweep');
      Promise.resolve()
        .then(() => {
          const baseSettings = getSettings();
          return runParameterSweep(db, baseSettings, params);
        })
        .then((out) => {
          try {
            q.updateParameterSweepRunDone.run(JSON.stringify(out), nowPtIso(), runId);
            console.log('[parameter-sweep] done run_id=' + runId + ' elapsed=' + (out.elapsed_ms || 'n/a') + 'ms');
          } catch (writeErr) {
            // Almost certainly a SQLITE_TOOBIG on results_json; record
            // as error so the GET handler surfaces something instead
            // of leaving the row stuck on 'running'.
            console.error('[parameter-sweep] post-success write failed run_id=' + runId, writeErr);
            try { q.updateParameterSweepRunError.run('post-success write failed: ' + writeErr.message, nowPtIso(), runId); } catch (_) {}
          }
        })
        .catch((err) => {
          console.error('[parameter-sweep] error run_id=' + runId, err);
          try {
            q.updateParameterSweepRunError.run(err.message || String(err), nowPtIso(), runId);
          } catch (writeErr) {
            console.error('[parameter-sweep] error-write failed run_id=' + runId, writeErr);
          }
        });
    });

    res.json({
      run_id: runId,
      status: 'running',
      started_at: startedAt,
      params,
      expected_runtime_sec: expectedRuntimeSec,
      expected_runtime_human: humanizeSec(expectedRuntimeSec),
    });
  } catch (e) {
    console.error('[parameter-sweep] dispatch error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Read a sweep run by id. While status='running', results_json is
// NULL; the client polls. When 'done', results_json is the full
// sweep response from runParameterSweep. When 'error', error is the
// message.
router.get('/admin/parameter-sweep/latest', requireAdminToken, (req, res) => {
  try {
    const row = q.getLatestParameterSweepRun.get();
    if (!row) return res.status(404).json({ error: 'no parameter-sweep runs yet' });
    res.json(hydrateSweepRunRow(row));
  } catch (e) {
    console.error('[parameter-sweep] latest read error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/parameter-sweep/:run_id', requireAdminToken, (req, res) => {
  try {
    const row = q.getParameterSweepRun.get(req.params.run_id);
    if (!row) return res.status(404).json({ error: 'run_id not found' });
    res.json(hydrateSweepRunRow(row));
  } catch (e) {
    console.error('[parameter-sweep] read error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Aggregate-only view of the most recent sweep run. Registered BEFORE
// the :run_id/summary route so 'latest' isn't captured as a run_id
// param — Express matches in registration order.
router.get('/admin/parameter-sweep/latest/summary', requireAdminToken, (req, res) => {
  try {
    const row = q.getLatestParameterSweepRun.get();
    if (!row) return res.status(404).json({ error: 'no parameter-sweep runs yet' });
    const paramFilter = validateParamFilter(req.query.param);
    if (paramFilter && paramFilter.error) return res.status(400).json(paramFilter.error);
    res.json(summarizeSweepRunRow(row, paramFilter ? paramFilter.name : null));
  } catch (e) {
    console.error('[parameter-sweep] latest summary error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Aggregate-only view of a completed sweep run. The full results blob
// from the highlight-thresholds branch includes per-signal arrays
// (game_id × category × edge_pp × outcome × pnl × highlighted per
// combo + baseline + top-K) which bloats responses to ~2-5 MB — too
// large to curl + read from a terminal without a local JSON slicer.
// This endpoint strips every .signals array server-side and returns
// just the aggregates the operator actually reads to evaluate a run.
// The full body remains available at /:run_id for post-hoc re-filter.
//
// Optional ?param=<NAME> query: when present, the response replaces
// the global top-10 with a 'param_curve' field containing EVERY combo
// whose swept_param matches NAME, sorted by swept_value ascending.
// Lets you read a single-param sweep (e.g. W_PIT_W_BAT 0.1..0.9) as
// a curve without re-ranking. Joint-mode runs have no swept_param so
// the curve will be empty for any NAME.
router.get('/admin/parameter-sweep/:run_id/summary', requireAdminToken, (req, res) => {
  try {
    const row = q.getParameterSweepRun.get(req.params.run_id);
    if (!row) return res.status(404).json({ error: 'run_id not found' });
    const paramFilter = validateParamFilter(req.query.param);
    if (paramFilter && paramFilter.error) return res.status(400).json(paramFilter.error);
    res.json(summarizeSweepRunRow(row, paramFilter ? paramFilter.name : null));
  } catch (e) {
    console.error('[parameter-sweep] summary read error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Validate the ?param= query against the live SWEEP_PARAMS list.
// Returns null when no filter requested, {name} when valid, or
// {error: {error, hint}} for the caller to 400. Imported lazily so
// the route module doesn't fail to load if services/parameter-sweep
// ever rotates its exports.
function validateParamFilter(raw) {
  if (raw == null || raw === '') return null;
  const name = String(raw).toUpperCase();
  let validNames;
  try {
    const { SWEEP_PARAMS } = require('../services/parameter-sweep');
    validNames = Array.isArray(SWEEP_PARAMS) ? SWEEP_PARAMS : [];
  } catch (e) {
    validNames = [];
  }
  if (!validNames.includes(name)) {
    return { error: {
      error: 'unknown param',
      hint:  'param must be one of ' + validNames.join(', '),
    } };
  }
  return { name };
}

// Parse stored JSON columns so the client doesn't have to JSON.parse
// twice. params_json is always present; results_json is null while
// running and after error, populated when done.
function hydrateSweepRunRow(row) {
  return {
    run_id:      row.run_id,
    status:      row.status,
    started_at:  row.started_at,
    finished_at: row.finished_at,
    params:      row.params_json ? tryParse(row.params_json) : null,
    results:     row.results_json ? tryParse(row.results_json) : null,
    error:       row.error || null,
  };
}

// Aggregate-only projection of a sweep row. Drops per-signal arrays
// (~2-5 MB) and emits ~5-10 KB of the numbers the operator actually
// reads. For running/error rows we return as much of the envelope as
// we have so the client gets a useful answer either way.
//
// paramFilter (optional): when set to a SWEEP_PARAMS name, swaps the
// top-10 ranked combos for a param_curve — every combo whose
// swept_param matches, sorted by swept_value ascending — so the
// caller can read a single-param sweep as a curve.
function summarizeSweepRunRow(row, paramFilter) {
  const params  = row.params_json  ? tryParse(row.params_json)  : null;
  const results = row.results_json ? tryParse(row.results_json) : null;
  const envelope = {
    run_id:      row.run_id,
    status:      row.status,
    started_at:  row.started_at,
    finished_at: row.finished_at,
    params,
    error:       row.error || null,
  };
  if (!results) return envelope;

  // Stamp the run-level shape options so the client can interpret the
  // numbers without re-fetching params or guessing.
  envelope.optimize_for           = results.optimize_for;
  envelope.bet_selection          = results.bet_selection;
  envelope.target_buckets         = results.target_buckets;
  envelope.ui_highlight_thresholds = results.ui_highlight_thresholds;
  envelope.min_totals_sample      = results.min_totals_sample;
  envelope.min_ml_sample          = results.min_ml_sample;
  envelope.train_fraction         = results.train_fraction;
  envelope.date_window            = results.date_window;
  envelope.train_test_split       = results.train_test_split;
  envelope.games_considered       = results.games_considered;
  envelope.games_scored           = results.games_scored;
  envelope.games_no_snapshot      = results.games_no_snapshot;
  envelope.base_settings_snapshot = results.base_settings_snapshot;
  envelope.elapsed_ms             = results.elapsed_ms;
  envelope.notes                  = results.notes;

  // THE TWO JUNE SWEEPS ARE MARKED HERE, ON THE RUNS THEMSELVES.
  // (2026-09-17)
  //
  // run_id 66790616 (2026-06-10 12:16, ml, 05-20..06-04) and 8c6bac11
  // (2026-06-10 12:34, ml, 05-20..06-09) were ranked with
  // betSelection='ui_highlight'. That aggregate was documented at the
  // time as "what the user actually bets". It is not: 76 of 249 logged
  // continuous-edge bets fall below those floors (33 of 100 dogs, 25 of
  // 29 unders, all 13 overs). So those two runs ranked combos on a
  // DISPLAY population, not a bet population.
  //
  // Not re-run, and their numbers are not restated — they remain valid
  // above-floor rankings. The caveat rides on any read of them instead,
  // which is the only way a stored result can carry a correction: the
  // rows live in the prod DB and this code is the thing that reads them.
  if (envelope.bet_selection === 'above_ui_floor' || envelope.bet_selection === 'ui_highlight') {
    envelope.bet_selection_caveat =
      'Ranked on the above-UI-floor population, NOT on bets placed. '
      + '76 of 249 logged continuous-edge bets sit below these floors '
      + '(33/100 dogs, 25/29 unders, 13/13 overs, which the gate can never admit). '
      + 'Read the ranking as "best under the display floor", not "best for what is bet". '
      + 'See docs/highlight-gate-consolidation-2026-09-17.md.';
  }

  // Baseline: keep both emit + highlight targets on both train+test,
  // each enriched with wins/losses summed across the target buckets
  // (target_emit / target_highlight returned by runParameterSweep
  // carry bets/pnl/wagered/roi_pct only — wins/losses live on the
  // per-category buckets at by_category_{emit,above_ui_floor}.{bucket}).
  if (results.baseline) {
    envelope.baseline = {
      settings: results.baseline.settings,
      train: summarizeTrainOrTestBlock(results.baseline.train),
      test:  summarizeTrainOrTestBlock(results.baseline.test),
    };
  }

  const allCombos = Array.isArray(results.results) ? results.results : [];

  if (paramFilter) {
    // Single-param curve: every combo whose swept_param matches, sorted
    // by swept_value ascending so the response reads top-to-bottom as
    // the parameter increases. Joint-mode runs have swept_param=null
    // throughout so the curve will be empty — caller can tell the run
    // wasn't univariate.
    const curve = allCombos
      .filter((r) => r.swept_param === paramFilter)
      .map((r) => ({
        swept_param: r.swept_param,
        swept_value: r.settings?.[r.swept_param],
        settings:    r.settings,
        low_sample:  !!r.low_sample,
        train: {
          target_emit:      summarizeTargetWithWL(r.train_target_emit,      r.train?.by_category_emit),
          target_highlight: summarizeTargetWithWL(r.train_target_highlight, aboveFloorBuckets(r.train)),
        },
        test: r.test ? {
          target_emit:      summarizeTargetWithWL(r.test.target_emit,      r.test.by_category_emit),
          target_highlight: summarizeTargetWithWL(r.test.target_highlight, aboveFloorBuckets(r.test)),
        } : null,
      }))
      .sort((a, b) => {
        const av = Number(a.swept_value);
        const bv = Number(b.swept_value);
        return av - bv;
      });
    envelope.param_curve = {
      param:  paramFilter,
      points: curve.length,
      values: curve,
    };
    return envelope;
  }

  // Default: top 10 ranked combos. Whatever drove ranking
  // (bet_selection) already determined the order in results.results.
  const topN = allCombos.slice(0, 10);
  envelope.top = topN.map((r, i) => {
    const swept = r.swept_param || null;
    const sweptValue = swept ? r.settings?.[swept] : null;
    return {
      rank:        i + 1,
      swept_param: swept,
      swept_value: sweptValue,
      settings:    r.settings,
      low_sample:  !!r.low_sample,
      train: {
        target_emit:      summarizeTargetWithWL(r.train_target_emit,      r.train?.by_category_emit),
        target_highlight: summarizeTargetWithWL(r.train_target_highlight, aboveFloorBuckets(r.train)),
      },
      test: r.test ? {
        target_emit:      summarizeTargetWithWL(r.test.target_emit,      r.test.by_category_emit),
        target_highlight: summarizeTargetWithWL(r.test.target_highlight, aboveFloorBuckets(r.test)),
      } : null,
    };
  });

  return envelope;
}

// The above-UI-floor per-category aggregate of a stored train|test
// block. The key was renamed by_category_highlight ->
// by_category_above_ui_floor on 2026-09-17; runs stored before that
// carry the old name, and their summaries must keep resolving (both
// June sweeps are in that set). Reading either is the whole reason
// this helper exists — a bare `block.by_category_above_ui_floor`
// would silently hand summarizeTargetWithWL undefined and report a
// record of 0-0 for those runs.
function aboveFloorBuckets(block) {
  if (!block) return null;
  return block.by_category_above_ui_floor || block.by_category_highlight || null;
}

// Compact projection of one train|test block from baseline or a
// ranked combo's test rescore. Includes target_emit + target_highlight
// each with bets/wins/losses/roi_pct (wins+losses summed across the
// target buckets via summarizeTargetWithWL).
function summarizeTrainOrTestBlock(block) {
  if (!block) return null;
  return {
    target_emit:      summarizeTargetWithWL(block.target_emit,      block.by_category_emit),
    target_highlight: summarizeTargetWithWL(block.target_highlight, aboveFloorBuckets(block)),
  };
}

// {bets, wins, losses, roi_pct} for a target metric. target.buckets
// (set in services/parameter-sweep.js targetMetric) lists which
// category keys contributed — sum wins/losses from those buckets so
// the summary line gives a record without the caller needing the full
// by_category aggregate.
function summarizeTargetWithWL(target, byCategory) {
  if (!target) return null;
  let wins = 0, losses = 0;
  const buckets = target.buckets || [];
  if (byCategory) {
    for (const b of buckets) {
      const c = byCategory[b];
      if (!c) continue;
      wins   += Number(c.wins   || 0);
      losses += Number(c.losses || 0);
    }
  }
  return {
    bets:    target.bets,
    wins,
    losses,
    roi_pct: target.roi_pct,
    pnl:     target.pnl,
    wagered: target.wagered,
  };
}

// ============================================================
// Admin read-only query endpoint — whitelisted SELECTs, JSON out.
//
// Motivation: verification of backfill / calibration work has been
// "pull the 550 MB DB and grep locally". Most of what we actually
// need is a handful of rows or a single COUNT. This endpoint runs
// a whitelisted, parameterized query server-side and returns JSON.
//
// The whitelist lives in services/admin-queries.js. Every entry
// declares its SQL, its param schema, and a description. This route
// resolves the entry, parses/validates params against the schema,
// binds them via better-sqlite3 positional params, caps the result
// at MAX_ROWS, and returns:
//   { query: { name, sql, params }, rows: [...], count, truncated }
//
// GET /admin/query           — list available queries + their param specs.
// GET /admin/query/:name?…   — run a query with query-string params.
//
// Read-only. The whitelist checks each SQL starts with SELECT/WITH
// at module load, and better-sqlite3's .all() path is used which
// won't execute UPDATE/DELETE/INSERT semantics against .prepare().
// Admin-token gated via the same requireAdminToken middleware as
// the write endpoints.
// ============================================================
router.get('/admin/query', requireAdminToken, (req, res) => {
  try {
    const { listQueries } = require('../services/admin-queries');
    res.json({
      queries: listQueries(),
      note: 'GET /api/admin/query/<name>?<param>=<value> — capped at 1000 rows per response.',
    });
  } catch (e) {
    console.error('[admin-query] list error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/query/:name', requireAdminToken, (req, res) => {
  try {
    const { getQuery, parseParam, MAX_ROWS } = require('../services/admin-queries');
    const entry = getQuery(req.params.name);
    if (!entry) {
      const { listQueries } = require('../services/admin-queries');
      return res.status(404).json({
        error: 'unknown query: ' + req.params.name,
        available_queries: listQueries().map(q => q.name),
      });
    }

    // Parse & validate each declared param.
    const parsed = {};
    const errors = [];
    for (const spec of entry.params) {
      const r = parseParam(req.query[spec.name], spec);
      if (!r.ok) errors.push(r.error);
      else parsed[spec.name] = r.value;
    }
    if (errors.length) {
      return res.status(400).json({
        error: 'param validation failed',
        details: errors,
        expected_params: entry.params,
      });
    }

    // Build bind array per bindOrder.
    const binds = entry.bindOrder.map(n => parsed[n]);

    // Execute. .all() runs SELECTs; if a whitelist entry were ever
    // non-SELECT, better-sqlite3 would throw at prepare/run time.
    const stmt = db.prepare(entry.sql);
    let rows;
    try {
      rows = stmt.all.apply(stmt, binds);
    } catch (e) {
      return res.status(500).json({ error: 'query execution failed: ' + e.message });
    }

    const truncated = rows.length > MAX_ROWS;
    if (truncated) rows = rows.slice(0, MAX_ROWS);

    res.json({
      query: { name: entry.name, description: entry.description, sql: entry.sql, params: parsed },
      count: rows.length,
      truncated,
      rows,
    });
  } catch (e) {
    console.error('[admin-query] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ============================================================
// Admin backfill endpoint — task-keyed prod-write dispatcher.
//
// Motivation: refresh-db.sh only pulls a snapshot DOWN. Any local
// backfill runs against that snapshot are wiped on the next pull. Two
// prior "backfills" (April-May sp_forecast_ip fill; ATH weather
// contamination tags) never landed in prod for that reason. This
// endpoint runs inside the Render container so writes hit the live DB.
//
// Design:
//   POST /admin/backfill/:task   → 202 + { job_id, ... }
//   GET  /admin/backfill/:job_id → row hydrate (status/progress/results)
//   GET  /admin/backfill?task=X&limit=N → recent-job list for idempotency
//                                          checks
//
// Body: { from, to, dry_run?, ...task-specific }
//   dry_run defaults TRUE. A live run requires dry_run:false explicitly
//   in the body — no other opt-in — so a mis-clicked curl can never
//   write. Payload shape is the same across dry and live; task runners
//   emit projected-change counts in the summary regardless, so the
//   operator can compare projected-vs-actual after flipping.
//
// Runbook: pull a backup via GET /api/admin/download-db BEFORE any
// live (dry_run:false) run. The 202 response echoes this instruction.
//
// Concurrency: dry runs stack freely (read-only), but only one LIVE
// backfill can run at a time (single-instance event-loop protection,
// same as parameter-sweep).
//
// Idempotency: the responsibility of each task runner. Ports of the
// two source scripts use IS NULL / COALESCE gates so a re-run of an
// already-completed window is a no-op.
//
// Boot cleanup: any row left status='running' at process start is
// abandoned to status='error' by server.js (see
// cleanupOrphanedBackfillJobs).
// ============================================================
router.post('/admin/backfill/:task', requireAdminToken, async (req, res) => {
  try {
    const { getBackfillTask, runBackfillJob } = require('../services/backfill-jobs');
    const taskName = req.params.task;
    const task = getBackfillTask(taskName);
    if (!task) {
      const { listBackfillTasks } = require('../services/backfill-jobs');
      return res.status(400).json({
        error: 'unknown backfill task: ' + taskName,
        available_tasks: listBackfillTasks(),
      });
    }
    const b = req.body || {};
    if (!b.from || !/^\d{4}-\d{2}-\d{2}$/.test(b.from)) {
      return res.status(400).json({ error: 'from (YYYY-MM-DD) required' });
    }
    if (!b.to || !/^\d{4}-\d{2}-\d{2}$/.test(b.to)) {
      return res.status(400).json({ error: 'to (YYYY-MM-DD) required' });
    }
    if (b.from > b.to) {
      return res.status(400).json({ error: 'from must be <= to' });
    }
    // Explicit-live gate. dry_run defaults TRUE; a live run requires
    // dry_run:false in the body. Anything else (including omitted
    // or truthy) is treated as dry.
    const dryRun = b.dry_run !== false;

    // Live-run dedupe. Live runs mutate; the second write while the
    // first is mid-transaction can corrupt counters or double-tag.
    // Dry runs stack because they don't write.
    if (!dryRun) {
      const inFlight = q.getRunningLiveBackfillJobs.all();
      if (inFlight.length) {
        const cur = inFlight[0];
        let curParams = null;
        try { curParams = JSON.parse(cur.params_json); } catch (e) { /* best-effort */ }
        return res.status(409).json({
          error: 'a live backfill is already in flight; only one live backfill at a time',
          in_flight: {
            job_id: cur.job_id,
            task: cur.task,
            started_at: cur.started_at,
            params: curParams,
          },
          hint: 'poll GET /api/admin/backfill/' + cur.job_id + ' until status="done", then retry',
        });
      }
    }

    const jobId = crypto.randomUUID();
    const params = Object.assign({}, b, { dry_run: dryRun });
    const startedAt = nowPtIso();
    q.insertBackfillJob.run(jobId, taskName, dryRun ? 1 : 0, JSON.stringify(params), startedAt);

    // Dispatch on setImmediate so the 202 goes out before the task
    // starts consuming the event loop — matches parameter-sweep.
    setImmediate(() => {
      runBackfillJob(db, q, nowPtIso, jobId, taskName, params);
    });

    res.status(202).json({
      job_id: jobId,
      task: taskName,
      status: 'running',
      dry_run: dryRun,
      started_at: startedAt,
      params,
      poll_url: '/api/admin/backfill/' + jobId,
      runbook: dryRun
        ? 'Dry run — no writes. Re-POST with { "dry_run": false } to execute; '
          + 'pull a backup via GET /api/admin/download-db BEFORE the live run.'
        : 'LIVE run in flight — writes ARE landing in prod. '
          + 'You should have pulled a backup via GET /api/admin/download-db first.',
    });
  } catch (e) {
    console.error('[backfill] dispatch error:', e);
    res.status(500).json({ error: e.message });
  }
});

// List-with-filter comes BEFORE the :job_id GET so the literal path
// isn't captured as a job_id. Registration order matters in Express.
router.get('/admin/backfill', requireAdminToken, (req, res) => {
  try {
    const { listBackfillTasks } = require('../services/backfill-jobs');
    const limit = Math.max(1, Math.min(200, Number(req.query.limit) || 20));
    const rows = req.query.task
      ? q.listBackfillJobsByTask.all(req.query.task, limit)
      : q.listRecentBackfillJobs.all(limit);
    res.json({
      available_tasks: listBackfillTasks(),
      count: rows.length,
      jobs: rows.map(r => Object.assign({}, r, { dry_run: !!r.dry_run })),
    });
  } catch (e) {
    console.error('[backfill] list error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/backfill/:job_id', requireAdminToken, (req, res) => {
  try {
    const row = q.getBackfillJob.get(req.params.job_id);
    if (!row) return res.status(404).json({ error: 'job_id not found' });
    res.json({
      job_id:      row.job_id,
      task:        row.task,
      dry_run:     !!row.dry_run,
      status:      row.status,
      started_at:  row.started_at,
      finished_at: row.finished_at,
      params:      row.params_json   ? tryParse(row.params_json)   : null,
      progress:    row.progress_json ? tryParse(row.progress_json) : null,
      results:     row.results_json  ? tryParse(row.results_json)  : null,
      error:       row.error || null,
    });
  } catch (e) {
    console.error('[backfill] read error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Manual detection trigger — runs detectOpeners standalone for a date.
// Useful after editing an opener_override row, or for backfilling
// detection on past dates.
router.post('/jobs/detect-openers', requireAdminToken, async (req, res) => {
  try {
    const { date } = req.body || {};
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date (YYYY-MM-DD) required' });
    }
    const result = await detectOpeners(date);
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

// Manual trigger for the pitcher_game_log backfill. The startup hook
// in server.js already fires this fire-and-forget on every boot, but
// the flag short-circuits subsequent runs. Manual invocation here is
// for the rare cases where you want to re-attempt after a partial run
// (the flag stays false until every date in the 60-day window clears).
// To force a full re-run after the flag has flipped, DELETE the
// 'pitcher_usage_backfill_done' row from app_settings first.
router.post('/jobs/pitcher-usage-backfill', requireAdminToken, async (req, res) => {
  try {
    const result = await runPitcherUsageBackfill();
    res.json(result);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/rosters/:team', (req, res) => {
  try {
    const team = req.params.team.toUpperCase();
    const rows = db.prepare("SELECT player_name,role,hand,updated_at FROM team_rosters WHERE team=? ORDER BY role,player_name").all(team);
    const updatedAt = rows[0]?.updated_at||null;
    res.json({ team, updatedAt, pitchers: rows });
  } catch(e) { res.status(500).json({error:e.message}); }
});

router.post('/jobs/lineups', requireAdminToken, async (req, res) => {
  const { date } = req.body;
  const result = await runLineupJob(date || null);
  res.json(result);
});

router.post('/jobs/scores', requireAdminToken, async (req, res) => {
  const { date } = req.body;
  const result = await runScoreJob(date || null);
  res.json(result);
});

router.post('/jobs/odds', requireAdminToken, async (req, res) => {
  const { date } = req.body;
  const result = await runOddsJob(date || null);
  res.json(result);
});

// Morning empirical-spread capture (feat/empirical-spread-projected-track).
// Manual trigger for the 7:30am PT chain. The user bets D+1 games 7-10am PT,
// game-by-game as lines firm; pressing this in between fresh-odds refreshes
// catches games that just became eligible (total now posted). First-eligible
// lock semantics live inside runMorningCaptureJob — re-invoking on the same
// date never overwrites already-locked rows.
router.post('/jobs/morning-capture', requireAdminToken, async (req, res) => {
  const { date } = req.body;
  try {
    const result = await runMorningCaptureJob(date || null);
    res.json(result);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// Empirical-spread ROI + CLV readout.
// GET /api/admin/empirical-spread/roi-readout?from=YYYY-MM-DD&to=YYYY-MM-DD&detail=true
//
// Reports per-track ROI (morning vs gametime) and per-morning-play
// CLV against the kalshi_spread_markets_snapshot row at
// snapshot_date = game_date. Default omits the per-play array (only
// aggregates) so the response stays small enough to curl + read
// without a local jq. ?detail=true adds plays[] for spot-checking.
//
// The three collapse rules are applied in services/empirical-spread-
// roi.js — batch-dedup by latest generated_at per
// (game, market, side, track); pair-collapse to the signaled
// (highest-edge) side per pair_id; track-separation so morning and
// gametime stay in their own columns and CLV is the implied-prob
// delta between them. See the long header comment in that service
// for the asymmetry that motivates sourcing close prices from the
// kalshi snapshot rather than the gametime signal track (otherwise
// plays that no longer signal at gametime are dropped — those are
// the highest-CLV plays).
router.get('/admin/empirical-spread/roi-readout', requireAdminToken, (req, res) => {
  try {
    const from = req.query.from || null;
    const to   = req.query.to   || null;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (from != null && !dateRe.test(from)) return res.status(400).json({ error: 'from must be YYYY-MM-DD' });
    if (to   != null && !dateRe.test(to))   return res.status(400).json({ error: 'to must be YYYY-MM-DD' });
    if (from && to && from > to)            return res.status(400).json({ error: 'from must be <= to' });
    const detail = req.query.detail === 'true' || req.query.detail === '1';
    const debug  = req.query.debug  === 'true' || req.query.debug  === '1';

    // ?debug=true returns a 5-stage row-count funnel instead of the
    // aggregate report. Lets the caller see where rows drop out of the
    // pipeline. First stage at which count goes to zero is the bug.
    // Does NOT touch the main readout code path — purely diagnostic.
    if (debug) {
      const { buildDebugFunnel } = require('../services/empirical-spread-roi');
      return res.json(buildDebugFunnel(db, from, to));
    }

    const { buildReadout } = require('../services/empirical-spread-roi');
    const out = buildReadout(db, from, to, detail);
    res.json(out);
  } catch (e) {
    console.error('[empirical-spread-roi] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// FRV hindsight backtest (read-only, no writes, no settings changes).
// GET /api/admin/frv-backtest?from=YYYY-MM-DD&to=YYYY-MM-DD[&detail=true]
//
// Re-runs the framing+FRV vs framing-only comparison on the corrected
// substrate (post resolver case fix fc16748 + Savant qualifier camel-
// Case fix f4c2645). Reports emit-floor and UI-highlight aggregates,
// FRV-delta small/large split, and B∩C intersection. Default response
// is compact JSON (no per-signal arrays) so it can be curled and read
// without jq; ?detail=true adds a plays[] array for spot-checking.
//
// Logic lives in services/frv-backtest.js so the script-based 4-config
// diagnostic and this endpoint share no code paths but read from the
// same production resolver — same principle as the catcher-roster
// diagnostic (commit fc16748): one resolver, two callers.
router.get('/admin/frv-backtest', requireAdminToken, (req, res) => {
  try {
    const from = req.query.from;
    const to   = req.query.to;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!from || !dateRe.test(from)) return res.status(400).json({ error: 'from (YYYY-MM-DD) required' });
    if (!to   || !dateRe.test(to))   return res.status(400).json({ error: 'to (YYYY-MM-DD) required' });
    if (from > to) return res.status(400).json({ error: 'from must be <= to' });
    const detail = req.query.detail === 'true' || req.query.detail === '1';

    const { runFrvBacktest } = require('../services/frv-backtest');
    const out = runFrvBacktest({ fromDate: from, toDate: to, includeDetail: detail });
    res.json(out);
  } catch (e) {
    console.error('[admin/frv-backtest] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Temperature → totals backtest (read-only, no writes, no settings).
// GET /api/admin/temp-backtest?from=YYYY-MM-DD&to=YYYY-MM-DD[&detail=true]
//
// Five-config sweep of the temp_run_adj formula (PROD step, HOT1 +
// 0.9 above 90F, HOT2 steeper top, LIN continuous (tempF-65)*0.052
// clamped +/-1.3, LIN2 steeper continuous (tempF-65)*0.10 clamped
// +/-1.5). Recomputes ONLY temp_run_adj per config — same framing,
// same FRV-off, same roof gating (closed=0, partial x0.5).
//
// Hypothesis under test: production caps temp at +0.6 above 80F,
// under-weighting hot games. Critical split is the 85F+ temp bucket;
// configs are identical below ~80F so movement there is noise. The
// hot_85plus bucket is also reported filtered to roof=open since
// closed-roof games zero out the temp delta entirely.
//
// Logic lives in services/temp-backtest.js. Same admin-token gate as
// the FRV backtest endpoint.
router.get('/admin/temp-backtest', requireAdminToken, (req, res) => {
  try {
    const from = req.query.from;
    const to   = req.query.to;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!from || !dateRe.test(from)) return res.status(400).json({ error: 'from (YYYY-MM-DD) required' });
    if (!to   || !dateRe.test(to))   return res.status(400).json({ error: 'to (YYYY-MM-DD) required' });
    if (from > to) return res.status(400).json({ error: 'from must be <= to' });
    const detail = req.query.detail === 'true' || req.query.detail === '1';

    const { runTempBacktest } = require('../services/temp-backtest');
    const out = runTempBacktest({ fromDate: from, toDate: to, includeDetail: detail });
    res.json(out);
  } catch (e) {
    console.error('[admin/temp-backtest] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// RUN_MULT × totals backtest (read-only, no writes, no settings).
// GET /api/admin/runmult-totals-backtest?from=YYYY-MM-DD&to=YYYY-MM-DD[&detail=true]
//
// Sweeps RUN_MULT in {45.5, 44, 43, 42, 41} over graded games. TOTALS
// ONLY — RUN_MULT also affects ML via aRuns/hRuns → Pythag, but ML
// signals are filtered out. Substrate: framing per production live
// state, FRV explicitly off.
//
// Reports per RUN_MULT: emit_floor + above_ui_floor (all/tot_over/
// tot_under separately), over-minus-under ROI gap, all-totals net
// pnl, mean(model_total - actual_total) accuracy metric, signal-mix
// composition. Headline reads: accuracy-optimal RUN_MULT (closest to
// zero mean_diff), under-side ROI trajectory (hazard: under wins may
// ride on the same over-bias being corrected), signal-mix shift.
//
// Logic lives in services/runmult-totals-backtest.js.
router.get('/admin/runmult-totals-backtest', requireAdminToken, (req, res) => {
  try {
    const from = req.query.from;
    const to   = req.query.to;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!from || !dateRe.test(from)) return res.status(400).json({ error: 'from (YYYY-MM-DD) required' });
    if (!to   || !dateRe.test(to))   return res.status(400).json({ error: 'to (YYYY-MM-DD) required' });
    if (from > to) return res.status(400).json({ error: 'from must be <= to' });
    const detail = req.query.detail === 'true' || req.query.detail === '1';

    const { runRunMultTotalsBacktest } = require('../services/runmult-totals-backtest');
    const out = runRunMultTotalsBacktest({ fromDate: from, toDate: to, includeDetail: detail });
    res.json(out);
  } catch (e) {
    console.error('[admin/runmult-totals-backtest] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Under-selection diagnostic (read-only, no writes, no settings).
// GET /api/admin/under-selection-diagnostic?from=YYYY-MM-DD&to=YYYY-MM-DD[&detail=true]
//
// Slices emit-floor TOTAL under signals across six dimensions:
// model_total, park_factor, roof, edge_runs, bullpen_heavy, month.
// Per cell: n, W/L, record, ROI%, mean(model_total - actual_total),
// noise_band_pp (=100/sqrt(n)).
//
// Motivation: the RUN_MULT fine-grid sweep (commit c3941c1) proved
// the ~-1 run projection miss on under-emitted games is invariant
// to the multiplier. The bias therefore lives in selection or run-
// gen inputs, not the scalar. This re-tests the 5/23 fault lines
// (model_total bucket, park_factor, roof, edge size) on the
// corrected substrate over a wider window.
//
// headline_reads: worst_accuracy_cell across all slices (n>=20),
// high_model_total_bucket (the 5/23 "don't fire unders at high
// totals" gate), may_vs_june stability, small_n_flags, quick
// comparator vectors for model_total/park_factor/edge_runs.
//
// Logic in services/under-selection-diagnostic.js. Substrate:
// framing per production live state, FRV explicitly off.
router.get('/admin/under-selection-diagnostic', requireAdminToken, (req, res) => {
  try {
    const from = req.query.from;
    const to   = req.query.to;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!from || !dateRe.test(from)) return res.status(400).json({ error: 'from (YYYY-MM-DD) required' });
    if (!to   || !dateRe.test(to))   return res.status(400).json({ error: 'to (YYYY-MM-DD) required' });
    if (from > to) return res.status(400).json({ error: 'from must be <= to' });
    const detail = req.query.detail === 'true' || req.query.detail === '1';

    const { runUnderSelectionDiagnostic } = require('../services/under-selection-diagnostic');
    const out = runUnderSelectionDiagnostic({ fromDate: from, toDate: to, includeDetail: detail });
    res.json(out);
  } catch (e) {
    console.error('[admin/under-selection-diagnostic] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Baserunning hindsight backtest (read-only, no writes, no settings).
// GET /api/admin/baserunning-backtest?from=YYYY-MM-DD&to=YYYY-MM-DD[&detail=true]
//
// Counterfactual: shift each team's projected runs by their season-
// to-date BsR/game (a team's baserunning helps its own offense),
// recompute Pythag inline (no production model change), measure
// (a) accuracy delta on |model_margin − actual_margin| and
// (b) ML CLV delta on bets the model would have signaled with vs
// without BsR. DIRECTION-ONLY — current-state BsR applied
// retroactively is look-ahead.
//
// Disposition: if both deltas land inside their noise bands, BsR
// stays OFF (same as FRV). Small clean positive on either metric
// earns a forward-snapshot follow-up (~30d of
// team_baserunning_snapshot accumulation) — NOT a wire-to-prod.
//
// Requires team_baserunning seeded; if empty, the response surfaces
// that and the operator hits /admin/refresh/baserunning first.
//
// LEVEL — ?level=player switches to per-game lineup-sum-of-starters
// (resolves each lineup slot via resolveBacktestMlbId, sums season
// BsR from player_baserunning, divides by team games_played). Same
// denominator + same accuracy/CLV harness as the team-level path so
// the two are directly comparable. Requires player_baserunning
// seeded (POST /admin/refresh/player-baserunning).
//
// FORWARD-HONEST — ?forwardHonest=true (player + trailing only) reads
// each game's BsR AS OF its game_date from
// player_baserunning_trailing_snapshot, never applying future BsR to
// past games. Games earlier than the first snapshot are skipped. This
// is the only baserunning variant whose CLV is a clean forward
// measurement; the daily snapshot starts accumulating from the next
// 6 AM PT job after the snapshot table ships. See response
// .forward_honest_expectation for the verdict bar (NOT a 30-day
// verdict — CLV typically needs 60-90 days; ROI is near-useless until
// bet count is large). Measurement only — NOT wired to live scoring.
//
// CONSTRUCTION — ?construction=current|pt_neutral|pa_weighted (player-
// level only; ignored for team mode). Swaps the per-side lineup-BsR
// formula while holding the rest of the harness identical so the
// three arms are directly comparable:
//   current      Σ(starter_bsr) / team_games_played  (default; same as live display)
//   pt_neutral   Σ(starter_bsr / starter_trailing_G)
//   pa_weighted  Σ((starter_bsr / starter_PA) × PA_WEIGHTS[slot])
// pa_weighted requires a refresh after this branch deploys so the
// trailing scrape captures PA — the response surfaces a clear pre-
// flight error otherwise.
router.get('/admin/baserunning-backtest', requireAdminToken, (req, res) => {
  try {
    const from = req.query.from;
    const to   = req.query.to;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!from || !dateRe.test(from)) return res.status(400).json({ error: 'from (YYYY-MM-DD) required' });
    if (!to   || !dateRe.test(to))   return res.status(400).json({ error: 'to (YYYY-MM-DD) required' });
    if (from > to) return res.status(400).json({ error: 'from must be <= to' });
    const detail = req.query.detail === 'true' || req.query.detail === '1';
    const level = req.query.level === 'player' ? 'player' : 'team';
    const window = req.query.window === 'trailing' ? 'trailing' : 'ytd';
    const forwardHonest = req.query.forwardHonest === 'true' || req.query.forwardHonest === '1';
    const construction = (req.query.construction || '').toString().toLowerCase() || undefined;

    // ?weatherFilter=tag reproduces the pre-#382 corpus; default 'valid'.
    // Unrecognised values throw inside the harness rather than silently
    // scoring a different population than the caller asked for.
    const weatherFilter = (req.query.weatherFilter || '').toString().toLowerCase() || undefined;
    // ?sampleN= &sampleSeed= run the n-matched power control.
    const sampleN = req.query.sampleN ? Number(req.query.sampleN) : undefined;
    const sampleSeed = req.query.sampleSeed ? Number(req.query.sampleSeed) : undefined;
    const { runBaserunningBacktest } = require('../services/baserunning-backtest');
    const out = runBaserunningBacktest({ fromDate: from, toDate: to, includeDetail: detail, level, window, forwardHonest, construction, weatherFilter, sampleN, sampleSeed });
    res.json(out);
  } catch (e) {
    console.error('[admin/baserunning-backtest] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Manual trigger for runBaserunningJob — fetch + persist + snapshot.
// Lets the operator seed team_baserunning immediately without waiting
// for the 6AM PT cron, useful right after this branch deploys.
router.post('/admin/refresh/baserunning', requireAdminToken, async (req, res) => {
  try {
    const { runBaserunningJob } = require('../services/jobs');
    const season = req.body && req.body.season ? Number(req.body.season) : undefined;
    const out = await runBaserunningJob({ season });
    res.json(out);
  } catch (e) {
    console.error('[admin/refresh/baserunning] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// CLV stats (read-only). Aggregates graded bet_signals by market,
// timing (day-before vs same-day), and date. Returns headline CLV +
// per-bucket noise band, a daily time series for trend visibility,
// Kalshi-first source detection per pick, and a forward-honest
// baserunning with/without CLV hook (empty until snapshot data
// accumulates).
//
// GET /api/admin/clv-stats?from=YYYY-MM-DD&to=YYYY-MM-DD
//   Optional: ?no_source=1 skips per-pick source detection (faster
//   for very wide windows; default does the detection capped at 1000
//   picks).
//   Optional: ?include_unverified=1 counts every close. By default only
//   closing_quality='verified' closes count (#525); the response's
//   closing_quality block says how many bets that excluded.
// GET /api/admin/feature-gates
//
// Machine-readable answer to "which features are off, and why". Every
// gate declares its criterion, whether that criterion is ROI-based
// (and therefore selection-contaminated per the 2026-08-21 rule), its
// evaluation window, and whether a decision was ever recorded.
//
// ?attention=1 returns only the gates needing attention — an elapsed
// window with no decision, a precondition that has since cleared while
// the gate stayed shut, or no criterion ever written down.
//
// The same evaluation is logged every morning by the 6AM cron so a
// stale gate surfaces without anyone asking. See
// docs/feature-gate-inventory-2026-08-23.md.
router.get('/admin/feature-gates', requireAdminToken, (req, res) => {
  try {
    const { evaluateGates } = require('../services/feature-gate-registry');
    const out = evaluateGates(db, req.query.today ? { today: String(req.query.today) } : {});
    if (req.query.attention === '1' || req.query.attention === 'true') {
      out.gates = out.gates.filter(g => g.needs_attention);
    }
    res.json(out);
  } catch (e) {
    console.error('[admin/feature-gates] error:', e);
    res.status(500).json({ error: e.message });
  }
});

router.get('/admin/clv-stats', requireAdminToken, (req, res) => {
  try {
    const from = req.query.from;
    const to   = req.query.to;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!from || !dateRe.test(from)) return res.status(400).json({ error: 'from (YYYY-MM-DD) required' });
    if (!to   || !dateRe.test(to))   return res.status(400).json({ error: 'to (YYYY-MM-DD) required' });
    if (from > to) return res.status(400).json({ error: 'from must be <= to' });
    const includeSourceDetection = !(req.query.no_source === '1' || req.query.no_source === 'true');
    // Verified closes only unless asked (#525): ?include_unverified=1.
    const includeUnverified = req.query.include_unverified === '1' || req.query.include_unverified === 'true';
    const { buildClvStats } = require('../services/clv-stats');
    const out = buildClvStats({ from, to, includeSourceDetection, includeUnverified });
    res.json(out);
  } catch (e) {
    console.error('[admin/clv-stats] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Manual trigger for runSeasonRosterJob — backtest-only roster pull
// (statsapi rosterType=fullSeason). Same pattern as
// /admin/refresh/baserunning so the operator can seed immediately
// after this branch deploys without waiting for the 6AM PT cron.
router.post('/admin/refresh/season-rosters', requireAdminToken, async (req, res) => {
  try {
    const { runSeasonRosterJob } = require('../services/jobs');
    const out = await runSeasonRosterJob();
    res.json(out);
  } catch (e) {
    console.error('[admin/refresh/season-rosters] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Manual trigger for runPlayerBaserunningJob — FG player-level
// leaderboard with ind=1. Returns ~700-900 individual rows aggregated
// by xMLBAMID (mid-season trade splits summed). Same pattern as
// /admin/refresh/baserunning. Required before the player-level
// backtest can resolve lineup BsR sums.
router.post('/admin/refresh/player-baserunning', requireAdminToken, async (req, res) => {
  try {
    const { runPlayerBaserunningJob } = require('../services/jobs');
    const season = req.body && req.body.season ? Number(req.body.season) : undefined;
    const out = await runPlayerBaserunningJob({ season });
    res.json(out);
  } catch (e) {
    console.error('[admin/refresh/player-baserunning] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Trailing-1yr player BsR refresh. Default window: today − 365d → today.
// Override via body { startdate, enddate } (YYYY-MM-DD).
router.post('/admin/refresh/player-baserunning-trailing', requireAdminToken, async (req, res) => {
  try {
    const { runPlayerBaserunningTrailingJob } = require('../services/jobs');
    const startdate = req.body && req.body.startdate ? String(req.body.startdate) : undefined;
    const enddate   = req.body && req.body.enddate   ? String(req.body.enddate)   : undefined;
    const out = await runPlayerBaserunningTrailingJob({ startdate, enddate });
    res.json(out);
  } catch (e) {
    console.error('[admin/refresh/player-baserunning-trailing] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Trailing-1yr FG probe (read-only). Hits the FG player leaderboard
// with a custom startdate/enddate spanning across the season boundary
// (default: trailing 365 days from today, e.g. 2025-06-15..2026-06-14)
// to verify the response carries BaseRunning the same way the
// season-aligned pull does.
//
// Verification gates (the operator reads these in the response):
//   - HTTP 200 + JSON shape with rows[].BaseRunning populated
//   - season=YYYY in the URL — does FG override startdate/enddate to
//     just the listed season, or honor the custom range?
//   - Sample of top 10 rows sorted by BaseRunning so we can eyeball
//     whether the values look like trailing-1yr (≈ full-season magnitude
//     for healthy regulars) or still capped at YTD (~70 games worth)
//
// If trailing data looks right we'll build the full ingest + table;
// if FG only returns the season-aligned slice, we'll need to fetch
// each season separately and combine.
router.get('/admin/player-bsr-trailing-probe', requireAdminToken, async (req, res) => {
  try {
    const today = new Date();
    const oneYearAgo = new Date(today);
    oneYearAgo.setFullYear(today.getFullYear() - 1);
    const fmt = (d) => d.toISOString().slice(0, 10);
    const startdate = req.query.startdate || fmt(oneYearAgo);
    const enddate   = req.query.enddate   || fmt(today);
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!dateRe.test(startdate) || !dateRe.test(enddate)) {
      return res.status(400).json({ error: 'startdate / enddate must be YYYY-MM-DD' });
    }

    // Need FG cookie — same setting the projection / team-BsR scrapes
    // already use.
    const cookieRow = q.getSetting.get('fangraphs_session_cookie');
    const cookieValue = cookieRow && cookieRow.value ? String(cookieRow.value).trim() : '';
    if (!cookieValue) {
      return res.status(503).json({
        error: 'fangraphs_session_cookie not configured — paste via Model tab first',
      });
    }

    // season param is the END year — FG may use this to gate the
    // result-set even when startdate/enddate ask for a wider range.
    // That asymmetry is exactly what the probe is checking.
    const endYear = Number(enddate.slice(0, 4));
    const startYear = Number(startdate.slice(0, 4));
    const url = 'https://www.fangraphs.com/api/leaders/major-league/data'
      + '?age='
      + '&pos=all'
      + '&stats=bat'
      + '&lg=all'
      + '&qual=0'
      + '&season='   + endYear
      + '&season1='  + startYear
      + '&startdate=' + startdate
      + '&enddate='   + enddate
      + '&month=0'
      + '&hand='
      + '&team=0'
      + '&pageitems=2000'
      + '&pagenum=1'
      + '&ind=1'
      + '&rost=0'
      + '&players=0'
      + '&type=8'
      + '&postseason='
      + '&sortdir=default'
      + '&sortstat=WAR';

    const fetch = require('node-fetch');
    const COOKIE_NAME = 'wordpress_logged_in_0cae6f5cb929d209043cb97f8c2eee44';
    const headers = {
      'Cookie': COOKIE_NAME + '=' + cookieValue,
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
      'Accept': '*/*',
      'Accept-Language': 'en-US,en;q=0.9',
      'Referer': 'https://www.fangraphs.com/leaders/splits-leaderboards',
      'Origin': 'https://www.fangraphs.com',
      'X-Requested-With': 'XMLHttpRequest',
    };

    const resp = await fetch(url, { headers });
    const status = resp.status;
    if (!resp.ok) {
      const respDiag = {};
      for (const h of ['cf-ray', 'server', 'content-type', 'x-amz-cf-id', 'cf-cache-status']) {
        const v = resp.headers.get(h);
        if (v) respDiag[h] = v;
      }
      return res.json({ url, status, response_headers: respDiag, error: 'non-200' });
    }
    const text = await resp.text();
    let body;
    try { body = JSON.parse(text); }
    catch (e) { return res.json({ url, status, error: 'non-JSON (first 200): ' + text.slice(0, 200) }); }
    const rows = Array.isArray(body) ? body : (body && Array.isArray(body.data) ? body.data : null);
    if (!rows || !rows.length) {
      return res.json({ url, status, error: 'zero rows', top_level_keys: Object.keys(body || {}) });
    }

    // Sanity probe: sort by BaseRunning DESC (raw, no aggregation),
    // return top 10 + bottom 5 + a few sentinel-name rows so the
    // operator can eyeball whether the values look trailing-1yr-sized
    // or still YTD-sized.
    const withBsr = rows
      .filter(r => r.BaseRunning != null && r.BaseRunning !== '')
      .map(r => ({
        name: r.PlayerName || r.PlayerNameRoute || r.Name,
        team: r.TeamNameAbb || r.TeamName,
        mlbam_id: r.xMLBAMID,
        BaseRunning: Number(r.BaseRunning),
        G: r.G != null ? Number(r.G) : null,
        SB: r.SB != null ? Number(r.SB) : null,
        startdate_param: r.startdate,
        enddate_param: r.enddate,
      }))
      .sort((a, b) => (b.BaseRunning || 0) - (a.BaseRunning || 0));

    res.json({
      url,
      status,
      params: { startdate, enddate, season: endYear, season1: startYear },
      row_count_raw: rows.length,
      row_count_with_bsr: withBsr.length,
      row_0_keys: Object.keys(rows[0] || {}).slice(0, 60),
      top_10_by_BaseRunning: withBsr.slice(0, 10),
      bottom_5_by_BaseRunning: withBsr.slice(-5),
      verification_notes: [
        'CHECK 1: row_count_with_bsr should be in the hundreds (~700 for a full season window, ~400-500 for trailing 1yr depending on roster churn).',
        'CHECK 2: top_10 G (games) values — if they\'re in the 130-160 range, the window pulled the full trailing year. If 60-80, FG ignored startdate/enddate and returned YTD only.',
        'CHECK 3: top names should be elite runners (Witt, De La Cruz, Acuña pre-IL, Carroll, Doyle) with BaseRunning values around 8-12 for the full trailing year vs 4-6 for YTD-only.',
        'CHECK 4: row_0_keys should still include BaseRunning, UBR, wBsR, GDPRuns, SB, CS, G, xMLBAMID, PlayerName, TeamNameAbb. If any are missing, the type=8 view doesn\'t carry those over a custom range and we need a different type code.',
      ],
    });
  } catch (e) {
    console.error('[admin/player-bsr-trailing-probe] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Player-BsR residual diagnostic (read-only). For each team, compares
// team_baserunning.bsr (FG team=0,ts aggregate) to Σ(team's POS roster
// players' bsr from player_baserunning). The residual is the non-
// starter / bench / pinch-runner contribution the 9-starter lineup sum
// structurally misses. Decides whether the player-level backtest needs
// a bench-residual blend term.
//
// CAVEAT: team_rosters_season returns everyone who's been on a team
// this season (fullSeason), so a mid-season-traded player appears on
// BOTH teams' rosters. Summing player_baserunning's aggregated-
// across-stints bsr against either team's roster double-counts the
// traded player's other-team contribution. League-wide mean partially
// averages out the bias; per-team residuals for teams with active
// trade-window swaps are noisy. For a clean per-team residual we'd
// need per-team-stint player BsR from FG (one row per player per
// team, no aggregation) — flagged as follow-up if the league mean
// turns out load-bearing.
router.get('/admin/player-bsr-residual', requireAdminToken, (req, res) => {
  try {
    const season = req.query.season ? Number(req.query.season) : new Date().getFullYear();

    // Team BsR map
    const teamBsrRows = db.prepare(
      "SELECT team, bsr FROM team_baserunning WHERE season=? AND bsr IS NOT NULL"
    ).all(season);
    if (!teamBsrRows.length) {
      return res.json({
        season,
        error: 'team_baserunning empty for season ' + season + ' — seed via POST /admin/refresh/baserunning first',
      });
    }
    const teamBsrMap = new Map();
    for (const r of teamBsrRows) teamBsrMap.set(r.team, Number(r.bsr));

    // Player BsR map
    const playerBsrRows = db.prepare(
      "SELECT mlbam_id, bsr FROM player_baserunning WHERE season=? AND bsr IS NOT NULL"
    ).all(season);
    if (!playerBsrRows.length) {
      return res.json({
        season,
        error: 'player_baserunning empty for season ' + season + ' — seed via POST /admin/refresh/player-baserunning first',
      });
    }
    const playerBsrMap = new Map();
    for (const r of playerBsrRows) playerBsrMap.set(Number(r.mlbam_id), Number(r.bsr));

    // Season roster — POS players per team. Mid-season trades show up
    // in both teams' rosters (caveat above).
    const rosters = db.prepare(
      "SELECT team, mlb_id FROM team_rosters_season WHERE role='POS' AND mlb_id IS NOT NULL"
    ).all();
    if (!rosters.length) {
      return res.json({
        season,
        error: 'team_rosters_season empty — seed via POST /admin/refresh/season-rosters first',
      });
    }

    const playerSumByTeam = new Map();
    const playerCountByTeam = new Map();
    for (const r of rosters) {
      const id = Number(r.mlb_id);
      const bsr = playerBsrMap.get(id);
      if (bsr == null) continue;
      playerSumByTeam.set(r.team, (playerSumByTeam.get(r.team) || 0) + bsr);
      playerCountByTeam.set(r.team, (playerCountByTeam.get(r.team) || 0) + 1);
    }

    const perTeam = [];
    let sumAbsTeamBsr = 0, sumAbsResidual = 0;
    for (const [team, tBsr] of teamBsrMap) {
      const sumPlayers = playerSumByTeam.get(team) || 0;
      const residual = tBsr - sumPlayers;
      const denom = Math.abs(tBsr);
      const residualPct = denom > 0.001 ? Number((100 * Math.abs(residual) / denom).toFixed(2)) : null;
      perTeam.push({
        team,
        team_bsr: Number(tBsr.toFixed(3)),
        sum_players_bsr: Number(sumPlayers.toFixed(3)),
        residual: Number(residual.toFixed(3)),
        residual_pct_of_team: residualPct,
        players_summed: playerCountByTeam.get(team) || 0,
      });
      sumAbsTeamBsr += Math.abs(tBsr);
      sumAbsResidual += Math.abs(residual);
    }
    perTeam.sort((a, b) => Math.abs(b.residual) - Math.abs(a.residual));

    // Robust league-wide stat: total |residual| / total |team_BsR|.
    // Less sensitive to per-team trade-window noise than averaging
    // per-team percentages.
    const leagueWideAbsResidualPct = sumAbsTeamBsr > 0
      ? Number((100 * sumAbsResidual / sumAbsTeamBsr).toFixed(2)) : null;

    // Signed mean (does sum_of_players systematically UNDER or OVER
    // count team total? Negative mean = players sum > team total =
    // double-counting from traded players. Positive mean = team total >
    // players sum = genuine non-starter residual.)
    const signedResiduals = perTeam.map(r => r.residual);
    const meanSignedResidual = signedResiduals.length
      ? Number((signedResiduals.reduce((s, x) => s + x, 0) / signedResiduals.length).toFixed(3))
      : null;
    const sortedSigned = signedResiduals.slice().sort((a, b) => a - b);
    const medianSignedResidual = sortedSigned.length
      ? Number(sortedSigned[Math.floor(sortedSigned.length / 2)].toFixed(3))
      : null;

    res.json({
      season,
      distribution: {
        n_teams: perTeam.length,
        league_wide_abs_residual_pct: leagueWideAbsResidualPct,
        mean_signed_residual: meanSignedResidual,
        median_signed_residual: medianSignedResidual,
        mean_per_team_abs_residual_pct: perTeam
          .filter(r => r.residual_pct_of_team != null)
          .reduce((s, r) => s + r.residual_pct_of_team, 0) / Math.max(1, perTeam.length),
        gate: 'league_wide_abs_residual_pct ≤ 5% = lineup-sum-alone is fine, skip blend. 15-25% = residual is load-bearing, blend matters. >25% = trade-window double-counting dominating — need per-stint BsR.',
      },
      by_team: perTeam,
      caveats: [
        'Mid-season-traded players appear on BOTH teams\' season rosters (fullSeason captures team history). Their player_baserunning bsr is aggregated-across-stints, so summing it against either team\'s roster double-counts the other team\'s portion.',
        'A NEGATIVE mean_signed_residual is a tell that this double-counting dominates (players sum exceeds team total league-wide).',
        'A POSITIVE mean_signed_residual is the clean read — players sum systematically UNDER-counts team total = there\'s a real bench/non-starter contribution the 9-starter sum misses.',
        'For a per-team stint-clean residual, would need to fetch per-team-stint BsR from FG (no xMLBAMID aggregation). Flagged as follow-up if league_wide_abs_residual_pct is load-bearing.',
      ],
    });
  } catch (e) {
    console.error('[admin/player-bsr-residual] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Read-back diagnostic: direct SELECT from team_baserunning so the
// operator can confirm the seed actually committed without running
// the full backtest. Surfaces row counts, distinct seasons, and
// sample rows — pinpoints write-commit vs read-key-mismatch vs
// FG-field-name-mismatch (sample rows show whether bsr is populated
// or null on committed rows).
router.get('/admin/team-baserunning/peek', requireAdminToken, (req, res) => {
  try {
    const total = db.prepare("SELECT COUNT(*) AS n FROM team_baserunning").get();
    const bySeason = db.prepare(
      "SELECT season, COUNT(*) AS n, "
      + "       SUM(CASE WHEN bsr IS NOT NULL THEN 1 ELSE 0 END) AS n_with_bsr, "
      + "       MAX(refreshed_at) AS latest_refresh "
      + "FROM team_baserunning GROUP BY season ORDER BY season DESC"
    ).all();
    const sample = db.prepare(
      "SELECT season, team, bsr, ubr, wsb, wgdp, sb, cs, g, refreshed_at "
      + "FROM team_baserunning ORDER BY season DESC, team LIMIT 10"
    ).all();
    res.json({
      total_rows: total ? total.n : 0,
      by_season: bySeason,
      sample,
      notes: [
        'total_rows = COUNT(*) over team_baserunning. If 0, no upsert has committed (or DB file mismatch).',
        'by_season.n_with_bsr = rows where bsr IS NOT NULL. If n_with_bsr < n, the FG parser dropped bsr values — check Render logs for "[fg-baserunning] FG response field keys" to see actual FG field names.',
        'sample rows show committed values directly. Compare against POST /admin/refresh/baserunning sample_parsed to spot write-side drops.',
      ],
    });
  } catch (e) {
    console.error('[admin/team-baserunning/peek] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Lineup coverage + name-to-mlb_id resolve-rate audit (read-only).
// GET /api/admin/lineup-coverage?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// Gate for the player-level baserunning backtest. Reports:
//   - games:   completeness counts (total, both_present,
//              both_complete_9, partial)
//   - resolve: total slots, resolved, unresolved, resolve_rate_pct
//              using the SAME resolveCatcherMlbId production resolver
//              that FRV/framing already exercise. Iterates every
//              batting-order slot in both lineups (all 9, no position
//              filter — every batter runs the bases).
//   - by_team: resolve rate broken down by team so we can see if
//              misses concentrate on stale rosters around call-ups
//              (per the prior FRV experience).
//   - unresolved_sample: up to 20 entries {game_date, game_id, team,
//              name, slot_pos} so the operator can eyeball WHY they
//              miss (call-up not in team_rosters, ambiguous last-
//              name+initial, normalization edge case).
//
// Disposition gate (operator decides):
//   resolve_rate_pct >= 90  → green-light player-BsR build
//   resolve_rate_pct <  80  → stop; player-level too contaminated
//   80-90                   → discuss
// Polymarket vs Kalshi at-size odds comparison (Stage 3 display feed).
//
// Wraps services/odds-comparison.runComparison behind a 60s in-memory
// cache keyed on (date, stake). Cache TTL keeps the matchup view snappy
// during a browsing session without hammering Poly/Kalshi — each full
// run pulls ~14 games × 2 sides of orderbooks (~5-10s) and the numbers
// are only useful to the eyeball for a few seconds anyway.
//
// GET /api/admin/odds-comparison?date=YYYY-MM-DD&stake=100
// Response shape (see services/odds-comparison.runComparison):
//   { window: { date, stake_usd }, rows: [{game_id, poly, kalshi, winner, ...}], fetched_at, cached }
//
// SAFETY: any failure inside runComparison returns { rows: [], error: '...' }
// with HTTP 200 so the matchup UI can gracefully show "comparison
// unavailable" per-side rather than a broken page. Never throws to the
// route handler.
const _oddsComparisonCache = new Map();  // key = date + '|' + stake → { at, data }
const ODDS_COMPARISON_TTL_MS = 60 * 1000;
router.get('/admin/odds-comparison', requireAdminToken, async (req, res) => {
  try {
    const date = req.query.date;
    const stake = Number(req.query.stake) || 100;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!date || !dateRe.test(date)) return res.status(400).json({ error: 'date (YYYY-MM-DD) required' });
    if (!(stake > 0)) return res.status(400).json({ error: 'stake must be > 0' });
    // Optional filter for Stage 3b slate-card use: comma-separated
    // game_ids limits the per-game orderbook fetches to the games the
    // owner actually needs (those with emitted signals). Bounded set
    // per slate; cache key includes the sorted set so different filter
    // shapes don't clobber each other.
    const gameIdsCsv = (req.query.game_ids || '').toString().trim();
    const gameIds = gameIdsCsv
      ? gameIdsCsv.split(',').map(s => s.trim()).filter(Boolean).sort()
      : null;
    // Per-game totals lines: `?total_lines=game_id:line,game_id:line`.
    // e.g. `total_lines=lad-ath:8.5,cin-mil:9.0`. When present, engine
    // depth-walks the specified strike on both venues per game and
    // attaches row.totals_priced with the {matched, over, under}
    // shape. Malformed / empty ignored.
    const totalLinesCsv = (req.query.total_lines || '').toString().trim();
    const totalRequests = {};
    if (totalLinesCsv) {
      for (const pair of totalLinesCsv.split(',')) {
        const [gid, lineStr] = pair.split(':');
        if (!gid || !lineStr) continue;
        const line = Number(lineStr);
        if (!Number.isFinite(line)) continue;
        totalRequests[gid.trim()] = line;
      }
    }
    const totalReqKey = Object.keys(totalRequests).length
      ? Object.entries(totalRequests).sort().map(([k, v]) => k + ':' + v).join(',')
      : 'none';

    const key = date + '|' + stake + '|' + (gameIds ? gameIds.join(',') : 'all')
      + '|totals:' + totalReqKey;
    const cached = _oddsComparisonCache.get(key);
    const now = Date.now();
    if (cached && (now - cached.at) < ODDS_COMPARISON_TTL_MS) {
      return res.json(Object.assign({}, cached.data, {
        cached: true, cached_age_ms: now - cached.at,
      }));
    }

    // Pregame-freeze rule (feat/venue-freeze-and-labels). MIL@STL 2026-07-08
    // bug: mid-game Poly +496 leaked into the venue flag while the odds
    // capture side correctly stayed frozen at Kalshi +173. Root cause: the
    // odds-capture path respects game_log.odds_locked_at (set 10 min before
    // scheduled first pitch); runComparison does not, and always fetches
    // live orderbooks. Fix: at the ROUTE, split the requested game_ids
    // into {locked, unlocked} sets. Locked games: serve last snapshot from
    // venue_comparison_snapshot marked frozen. Unlocked games: fetch live
    // and persist the row into venue_comparison_snapshot as a side effect.
    // Locked rows without a snapshot fall through to a { frozen: true,
    // no_snapshot: true } sentinel so the UI can render honestly instead
    // of a stale live number.
    const lockedRows = db.prepare(
      "SELECT game_id, odds_locked_at FROM game_log "
    + "WHERE game_date = ? AND odds_locked_at IS NOT NULL"
    ).all(date);
    const lockedByGid = new Map();
    for (const r of lockedRows) lockedByGid.set(r.game_id, r.odds_locked_at);
    // If a gameIds filter was supplied, only the intersection is relevant
    // for the freeze split — otherwise every game_log-locked game on this
    // date is in scope.
    const inScopeLocked = gameIds
      ? [...lockedByGid.keys()].filter(g => gameIds.includes(g))
      : [...lockedByGid.keys()];
    const inScopeUnlocked = gameIds
      ? gameIds.filter(g => !lockedByGid.has(g))
      : null; // null = "fetch whatever polyRows has that isn't locked"
    // Only skip the runComparison call when caller asked for a specific
    // set AND every one of those is locked — otherwise we still need the
    // fetch for the unlocked subset.
    const skipLiveFetch = gameIds && inScopeUnlocked.length === 0;

    let data;
    try {
      if (skipLiveFetch) {
        data = { window: { date, stake_usd: stake }, rows: [] };
      } else {
        // Shared 60s cache in services/odds-comparison.js (with in-flight
        // promise dedup) replaces the previous route-level cache. Ensures
        // route + odds-cron tail + matchup-tab fetches all coalesce onto
        // one upstream fetch per (date, stake, gameIds, totals) window.
        // See feat/venue-comparison-resilience for the 07-10 incident that
        // motivated consolidation.
        const { runComparisonCached } = require('../services/odds-comparison');
        data = await runComparisonCached(date, {
          stakeUsd: stake,
          gameIds: inScopeUnlocked || undefined,
          totalRequests: Object.keys(totalRequests).length ? totalRequests : undefined,
        });
      }
      data.fetched_at = new Date().toISOString();

      // Persist snapshots for unlocked rows so a subsequent lock has a
      // pregame row to serve, AND so future transient live-fetch failures
      // (Poly 429, Kalshi 5xx, etc.) have a last-good to fall back to
      // instead of downgrading signal baselines to tier-3 raw captures
      // (07-10 incident).
      const snapNow = new Date().toISOString();
      const persistStmt = db.prepare(
        "INSERT OR REPLACE INTO venue_comparison_snapshot "
      + "(game_date, game_id, snapshot_at, snapshot_json) VALUES (?, ?, ?, ?)"
      );
      const persistedCount = { poly: 0, kalshi: 0, both: 0 };
      for (const row of (data.rows || [])) {
        if (!row.game_id) continue;
        if (lockedByGid.has(row.game_id)) continue; // paranoia: never write a locked snapshot
        // Only persist rows that actually carry venue pricing for at least
        // one side of one venue. A partial row with only game_id + errors
        // would poison the snapshot table for the day.
        const hasPolyAny   = row.poly   && (row.poly.away   || row.poly.home);
        const hasKalshiAny = row.kalshi && (row.kalshi.away || row.kalshi.home);
        if (!hasPolyAny && !hasKalshiAny) continue;
        try {
          persistStmt.run(date, row.game_id, snapNow, JSON.stringify(row));
          if (hasPolyAny && hasKalshiAny) persistedCount.both++;
          else if (hasPolyAny) persistedCount.poly++;
          else persistedCount.kalshi++;
        } catch (e) {
          console.warn('[venue-snapshot] persist failed for ' + row.game_id + ': ' + e.message);
        }
      }

      // Snapshot-fallback tier (feat/venue-comparison-resilience). Every
      // in-scope game_id not covered by data.rows (either locked, or the
      // live fetch simply didn't return a row for it because Poly/Kalshi
      // was down or the game_id wasn't matched) gets served from
      // venue_comparison_snapshot with a labeled staleness marker.
      //
      // Serve_source semantics:
      //   'live'       — data.rows entry from this fetch
      //   'frozen'     — snapshot served because game is at T-10 (odds_locked_at set)
      //   'stale'      — snapshot served because live fetch didn't cover this
      //                  game_id (fetch failed for either venue OR game_id
      //                  didn't match in fetched rows). Marks a transient
      //                  failure vs the intentional T-10 freeze.
      //   'no_snapshot' — no snapshot exists AT ALL for this game today.
      //                   Only then does the UI render "unavailable".
      //
      // Staleness gate: STALE_MAX_AGE_MS caps how old a snapshot can be
      // for the 'stale' serve_source. Beyond that, we serve it labeled
      // as 'stale' but with an age_stale=true flag so the UI can call
      // out that it's ancient. Default 30 min per owner ruling.
      const STALE_MAX_AGE_MS = 30 * 60 * 1000;
      const covered = new Set((data.rows || []).map(r => r.game_id));
      // Mark all live rows explicitly so the UI can distinguish.
      for (const row of (data.rows || [])) row.serve_source = 'live';
      const loadSnap = db.prepare(
        "SELECT snapshot_at, snapshot_json FROM venue_comparison_snapshot "
      + "WHERE game_date = ? AND game_id = ?"
      );
      const injectSnapshot = (gid, kind, extra) => {
        const s = loadSnap.get(date, gid);
        if (s) {
          try {
            const row = JSON.parse(s.snapshot_json);
            row.serve_source = kind;
            row.snapshot_at = s.snapshot_at;
            const ageMs = Date.now() - new Date(s.snapshot_at).getTime();
            row.age_stale = (kind === 'stale') && (ageMs > STALE_MAX_AGE_MS);
            row.frozen = (kind === 'frozen'); // preserve back-compat for callers already reading .frozen
            Object.assign(row, extra || {});
            data.rows.push(row);
          } catch (e) {
            data.rows.push({ game_id: gid, serve_source: 'no_snapshot', no_snapshot: true, snapshot_parse_error: e.message, ...(extra || {}) });
          }
        } else {
          data.rows.push({ game_id: gid, serve_source: 'no_snapshot', no_snapshot: true, ...(extra || {}) });
        }
      };
      // Locked games not covered by live rows → frozen-serve
      for (const gid of inScopeLocked) {
        if (covered.has(gid)) continue;
        injectSnapshot(gid, 'frozen', { locked_at: lockedByGid.get(gid) || null });
        covered.add(gid);
      }
      // Unlocked games not covered by live rows → stale-serve. When
      // gameIds is null we don't have a bounded set of "in-scope
      // unlocked", so infer from the odds source (game_log rows on this
      // date without odds_locked_at). This handles the transient
      // Poly-down case: refresh cadence hit an empty runComparison, we
      // want to fall through to snapshot rather than "unavailable".
      const unlockedTargets = gameIds
        ? gameIds.filter(g => !lockedByGid.has(g))
        : db.prepare(
            "SELECT game_id FROM game_log WHERE game_date=? AND odds_locked_at IS NULL"
          ).all(date).map(r => r.game_id);
      for (const gid of unlockedTargets) {
        if (covered.has(gid)) continue;
        injectSnapshot(gid, 'stale', {
          stale_reason: data.poly_error && data.kalshi_error ? 'both_venues_failed'
                     : data.poly_error   ? 'poly_failed'
                     : data.kalshi_error ? 'kalshi_failed'
                     : 'game_not_matched_in_live_fetch',
        });
      }
      // Slate-wide stats so the log line is useful for incident forensics.
      data._serve_stats = {
        live: (data.rows || []).filter(r => r.serve_source === 'live').length,
        frozen: (data.rows || []).filter(r => r.serve_source === 'frozen').length,
        stale: (data.rows || []).filter(r => r.serve_source === 'stale').length,
        no_snapshot: (data.rows || []).filter(r => r.serve_source === 'no_snapshot').length,
        persisted: persistedCount,
      };
    } catch (e) {
      // Total failure — still return a shaped response so the UI's
      // per-game null path handles it (never blocks the matchup page).
      console.warn('[admin/odds-comparison] runComparison failed: ' + e.message);
      // Try snapshot-only mode. Same shape as the success path, but every
      // in-scope game_id gets served from the snapshot table if available.
      // Preserves the "unavailable" bar so operators aren't fooled: if
      // NO snapshot exists at all, the UI still shows unavailable.
      try {
        const loadSnap = db.prepare(
          "SELECT snapshot_at, snapshot_json FROM venue_comparison_snapshot "
        + "WHERE game_date = ? AND game_id = ?"
        );
        const targets = gameIds
          ? gameIds
          : db.prepare("SELECT game_id FROM game_log WHERE game_date=?").all(date).map(r => r.game_id);
        const rows = [];
        for (const gid of targets) {
          const s = loadSnap.get(date, gid);
          if (s) {
            try {
              const row = JSON.parse(s.snapshot_json);
              row.serve_source = 'stale';
              row.snapshot_at = s.snapshot_at;
              row.stale_reason = 'runComparison_threw';
              rows.push(row);
            } catch (pe) {
              rows.push({ game_id: gid, serve_source: 'no_snapshot', snapshot_parse_error: pe.message });
            }
          } else {
            rows.push({ game_id: gid, serve_source: 'no_snapshot' });
          }
        }
        return res.json({
          window: { date, stake_usd: stake },
          rows,
          error: e.message,
          fetched_at: new Date().toISOString(),
          cached: false,
          _serve_stats: {
            live: 0,
            frozen: 0,
            stale: rows.filter(r => r.serve_source === 'stale').length,
            no_snapshot: rows.filter(r => r.serve_source === 'no_snapshot').length,
          },
        });
      } catch (snapErr) {
        console.warn('[venue-snapshot fallback] failed: ' + snapErr.message);
        return res.json({
          window: { date, stake_usd: stake },
          rows: [], error: e.message,
          fetched_at: new Date().toISOString(),
          cached: false,
        });
      }
    }
    _oddsComparisonCache.set(key, { at: now, data });
    // Trim cache if it grows unbounded — should never happen with per-day
    // TTL but defensive against long-running processes.
    if (_oddsComparisonCache.size > 32) {
      const oldest = [..._oddsComparisonCache.entries()]
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) _oddsComparisonCache.delete(oldest[0]);
    }
    res.json(Object.assign({}, data, { cached: false }));
  } catch (e) {
    console.error('[admin/odds-comparison] error:', e);
    // 200 so the UI can render "unavailable" instead of erroring out.
    res.status(200).json({ rows: [], error: e.message });
  }
});

router.get('/admin/lineup-coverage', requireAdminToken, (req, res) => {
  try {
    const from = req.query.from;
    const to   = req.query.to;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!from || !dateRe.test(from)) return res.status(400).json({ error: 'from (YYYY-MM-DD) required' });
    if (!to   || !dateRe.test(to))   return res.status(400).json({ error: 'to (YYYY-MM-DD) required' });
    if (from > to) return res.status(400).json({ error: 'from must be <= to' });

    // BACKTEST resolver — UNIONs active 26-man + season fullSeason.
    // Currently-IL stars (Acuña/Judge/Ramirez) are absent from active
    // but present in season, so historical lineups containing them
    // now resolve. Production live signal generation continues to use
    // resolveCatcherMlbId (active only) — released players can't
    // accidentally appear in tonight's live calc.
    const { resolveBacktestMlbId } = require('../services/jobs');
    function tryParse(s) { try { return s ? JSON.parse(s) : null; } catch (e) { return null; } }

    // Pull completed games in the window. Note: we score on COMPLETED
    // games (scores non-null) since that's what the backtest itself
    // would iterate — postponed/upcoming games with null lineups
    // shouldn't drag the coverage rate down for the use-case we care
    // about.
    const rows = db.prepare(
      "SELECT game_date, game_id, away_lineup_json, home_lineup_json "
      + "FROM game_log "
      + "WHERE game_date >= ? AND game_date <= ? "
      + "  AND away_score IS NOT NULL AND home_score IS NOT NULL "
      + "ORDER BY game_date, game_id"
    ).all(from, to);

    // Game completeness counts
    let total = rows.length;
    let bothPresent = 0, bothComplete9 = 0, partial = 0;
    // Resolve aggregates
    let totalSlots = 0, resolved = 0;
    const byTeam = new Map(); // team → { total, resolved }
    const unresolvedSample = [];
    const UNRESOLVED_CAP = 20;

    function bumpTeam(team, isResolved) {
      if (!team) return;
      let agg = byTeam.get(team);
      if (!agg) { agg = { total: 0, resolved: 0 }; byTeam.set(team, agg); }
      agg.total++;
      if (isResolved) agg.resolved++;
    }

    for (const r of rows) {
      const a = tryParse(r.away_lineup_json) || [];
      const h = tryParse(r.home_lineup_json) || [];
      const bothPresentRow = (a.length > 0 && h.length > 0);
      const bothComplete9Row = (a.length === 9 && h.length === 9);
      const partialRow = (a.length > 0 && a.length < 9) || (h.length > 0 && h.length < 9);
      if (bothPresentRow) bothPresent++;
      if (bothComplete9Row) bothComplete9++;
      if (partialRow) partial++;

      const parts = (r.game_id || '').split('-');
      const awayTeam = (parts[0] || '').toUpperCase();
      const homeTeam = (parts[1] || '').toUpperCase();

      function processLineup(lu, team) {
        if (!Array.isArray(lu) || !team) return;
        for (const p of lu) {
          if (!p || !p.name) continue;
          totalSlots++;
          const mlbId = resolveBacktestMlbId(team, p.name);
          const ok = (mlbId != null);
          if (ok) resolved++;
          bumpTeam(team, ok);
          if (!ok && unresolvedSample.length < UNRESOLVED_CAP) {
            unresolvedSample.push({
              game_date: r.game_date,
              game_id: r.game_id,
              team,
              name: p.name,
              slot_pos: p.pos || null,
            });
          }
        }
      }
      processLineup(a, awayTeam);
      processLineup(h, homeTeam);
    }

    const resolveRatePct = totalSlots > 0
      ? Number((100 * resolved / totalSlots).toFixed(2))
      : null;

    // Per-team breakdown, sorted by resolve rate ascending (worst
    // first — where the call-ups / stale-roster damage concentrates).
    const byTeamArr = Array.from(byTeam.entries()).map(([team, agg]) => ({
      team,
      total_slots: agg.total,
      resolved: agg.resolved,
      resolve_rate_pct: agg.total > 0
        ? Number((100 * agg.resolved / agg.total).toFixed(2))
        : null,
    })).sort((x, y) => {
      // Nulls last, then ascending rate.
      if (x.resolve_rate_pct == null) return 1;
      if (y.resolve_rate_pct == null) return -1;
      return x.resolve_rate_pct - y.resolve_rate_pct;
    });

    // Confirm season_roster is populated before reporting. If it
    // isn't, the operator likely forgot POST /admin/refresh/season-
    // rosters and the rate will misleadingly equal what live
    // resolution gives.
    const seasonRosterTotal = db.prepare(
      "SELECT COUNT(*) AS n FROM team_rosters_season"
    ).get();
    const seasonRosterTeams = db.prepare(
      "SELECT COUNT(DISTINCT team) AS n FROM team_rosters_season"
    ).get();
    const seasonRosterSeeded = (seasonRosterTotal && seasonRosterTotal.n > 0);

    res.json({
      window: { from, to },
      games: {
        total,
        both_present: bothPresent,
        both_complete_9: bothComplete9,
        partial,
      },
      resolve: {
        total_slots: totalSlots,
        resolved,
        unresolved: totalSlots - resolved,
        resolve_rate_pct: resolveRatePct,
        gate: 'resolve_rate_pct >= 90 = green-light player-BsR build; < 80 = stop; 80-90 = discuss',
      },
      by_team: byTeamArr,
      unresolved_sample: unresolvedSample,
      unresolved_sample_capped_at: UNRESOLVED_CAP,
      season_roster_state: {
        seeded: seasonRosterSeeded,
        total_rows: seasonRosterTotal ? seasonRosterTotal.n : 0,
        distinct_teams: seasonRosterTeams ? seasonRosterTeams.n : 0,
        warning: seasonRosterSeeded ? null
          : 'team_rosters_season is EMPTY — hit POST /admin/refresh/season-rosters first. Without it the backtest resolver falls back to active-only and the rate will undercount.',
      },
      notes: [
        'Resolver = resolveBacktestMlbId(team, name) from services/jobs.js — UNIONs active 26-man + season fullSeason. Recovers IL\'d / AAA stars (Acuña/Judge/etc.) that the live resolver correctly misses.',
        'Live signal generation (catcher framing, FRV in processGameSignals) continues to use resolveCatcherMlbId (active only) — released players can\'t accidentally appear in tonight\'s calc.',
        'Every batting-order slot in both lineups is resolved (no position filter — every batter runs the bases).',
        'by_team is sorted worst-first so concentration shows up at the top.',
        'unresolved_sample is a HEAD sample (first 20 encountered, not random). If concentration is by date, the sample skews to early-window games.',
        'If season_roster_state.seeded is false, this endpoint will report a deceptively low rate (active-only behavior).',
      ],
    });
  } catch (e) {
    console.error('[admin/lineup-coverage] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Name-resolver trace (read-only). Diagnoses WHY a specific
// (team, name) pair fails resolveCatcherMlbId.
// GET /api/admin/resolver-trace?team=ATL&name=Ronald%20Acuna
//
// Background: the lineup-coverage audit reported 87.84% resolve rate
// with concentration on STAR REGULARS (Acuña, Judge, Ramirez, etc.).
// Code review of resolveCatcherMlbId + normName shows accent folding
// and first-initial matching ARE implemented — so the empirical
// failures must come from data state (roster gap, encoding edge,
// ingest issue) rather than missing logic. This endpoint shows the
// actual data state for one pair so the fix can target the real
// cause rather than guess.
//
// Output:
//   input                       echoed team+name
//   normalized_input            full_norm, last, first_init
//   roster_team_total           how many POS players we have for
//                                 this team (0 = stale ingest)
//   strict_candidates           PASS-1 logic: matching last AND
//                                 first_init. Empty = no roster
//                                 entry survives both filters.
//   by_last_name_only           Roster entries with matching last
//                                 name, regardless of first init.
//                                 Reveals first-init mismatches
//                                 ("R. Acuña" → first_init "r", but
//                                  roster might store as
//                                  "Ronald A. Acuña" → first_init "r"
//                                  still — unless the first name is
//                                  encoded oddly).
//   by_first_init_only          Roster entries with matching first
//                                 init, regardless of last name.
//                                 Reveals last-name encoding issues
//                                 (NFD-resistant characters like ø,
//                                  æ, œ stripped to nothing by the
//                                  [^a-z\s] regex, breaking match).
//   raw_roster_sample           First 5 roster entries' raw +
//                                 normalized names so the operator
//                                 can eyeball encoding quirks.
//   final_result                What resolveCatcherMlbId actually
//                                 returned for this input.
//   diagnosis                   Human-readable cause: 'no_strict_
//                                 match_no_last_name_match',
//                                 'no_strict_match_last_name_only',
//                                 'ambiguous_last_first_init',
//                                 'empty_roster', etc.
router.get('/admin/resolver-trace', requireAdminToken, (req, res) => {
  try {
    const team = (req.query.team || '').toString().trim().toUpperCase();
    const name = (req.query.name || '').toString().trim();
    if (!team) return res.status(400).json({ error: 'team required (e.g. ATL)' });
    if (!name) return res.status(400).json({ error: 'name required (e.g. "Ronald Acuna")' });

    const { resolveCatcherMlbId, resolveBacktestMlbId } = require('../services/jobs');
    const { normName, stripSfx } = require('../utils/names');

    // Reproduce the resolver's normalization steps in-place so the
    // operator can see the EXACT intermediate values.
    const norm = stripSfx(normName(name));
    const parts = norm.split(' ');
    const last = parts.length >= 2 ? parts[parts.length - 1] : null;
    const first_init = parts.length >= 2 && parts[0] ? parts[0][0] : null;

    // Pull BOTH roster sources. team_rosters is active 26-man only
    // (correctly excludes IL/AAA); team_rosters_season is the full-
    // season superset that backtest resolution falls back to.
    const activeRaw = db.prepare(
      "SELECT player_name, mlb_id, position FROM team_rosters "
      + "WHERE team=? AND role='POS' ORDER BY player_name"
    ).all(team);
    const seasonRaw = db.prepare(
      "SELECT player_name, mlb_id, position FROM team_rosters_season "
      + "WHERE team=? AND role='POS' ORDER BY player_name"
    ).all(team);

    function normalizeRoster(rows) {
      return rows.map(p => {
        const pn = stripSfx(normName(p.player_name || ''));
        const pp = pn.split(' ');
        return {
          raw_name: p.player_name,
          mlb_id: p.mlb_id,
          position: p.position,
          normalized: pn,
          normalized_last: pp.length >= 1 ? pp[pp.length - 1] : null,
          normalized_first_init: pp.length >= 1 && pp[0] ? pp[0][0] : null,
          parts_count: pp.length,
        };
      });
    }
    function findCandidates(rosterNorm) {
      return {
        strict: rosterNorm.filter(p =>
          p.parts_count >= 2 && p.normalized_last === last && p.normalized_first_init === first_init),
        by_last: rosterNorm.filter(p =>
          p.parts_count >= 1 && p.normalized_last === last),
        by_first: first_init ? rosterNorm.filter(p =>
          p.parts_count >= 1 && p.normalized_first_init === first_init) : [],
      };
    }
    const activeNorm = normalizeRoster(activeRaw);
    const seasonNorm = normalizeRoster(seasonRaw);
    const active = findCandidates(activeNorm);
    const season = findCandidates(seasonNorm);

    // Run BOTH resolvers so the operator sees what live signal
    // generation gets vs what backtest gets for the same input.
    const live_mlb_id     = resolveCatcherMlbId(team, name);
    const backtest_mlb_id = resolveBacktestMlbId(team, name);

    // Diagnosis — distinguishes temporal-mismatch (player missing
    // from active but present in season) from genuine
    // unresolvable cases. Stops misdiagnosing IL'd plain-ASCII
    // players as "non-NFD char" issues.
    let diagnosis;
    if (parts.length < 2) {
      diagnosis = 'single_token_input (normalized to ' + JSON.stringify(parts) + '; resolver requires ≥2 tokens for first+last)';
    } else if (activeRaw.length === 0 && seasonRaw.length === 0) {
      diagnosis = 'empty_rosters_both (no POS players in either team_rosters or team_rosters_season for ' + team + ' — ingest hasn\'t fired or team abbr mismatch)';
    } else if (active.strict.length === 1) {
      diagnosis = 'strict_match_active (resolveCatcherMlbId returns ' + active.strict[0].mlb_id + ', live signals work)';
    } else if (active.strict.length === 0 && season.strict.length === 1) {
      diagnosis = 'absent_from_active_present_in_season (resolveCatcherMlbId fails (correctly — player not on current 26-man, likely IL/AAA), resolveBacktestMlbId returns ' + season.strict[0].mlb_id + '. THIS IS THE TEMPORAL MISMATCH the season-roster union was built to fix.)';
    } else if (active.strict.length === 0 && season.strict.length === 0
            && active.by_last.length === 1) {
      diagnosis = 'unique_last_active_fallback (PASS 1b: only one ' + team + ' active player with last="' + last + '", resolves via fallback to mlb_id ' + active.by_last[0].mlb_id + ')';
    } else if (active.strict.length === 0 && season.strict.length === 0
            && season.by_last.length === 1) {
      diagnosis = 'unique_last_season_fallback (PASS 1b: only one ' + team + ' season player with last="' + last + '", resolves via fallback to mlb_id ' + season.by_last[0].mlb_id + ')';
    } else if (active.strict.length > 1 || season.strict.length > 1) {
      diagnosis = 'ambiguous_last_first_init (active=' + active.strict.length
        + ', season=' + season.strict.length + ' candidates — resolver returns null by design)';
    } else if (active.by_last.length === 0 && season.by_last.length === 0
            && active.by_first.length === 0 && season.by_first.length === 0) {
      diagnosis = 'absent_from_both (player not in active OR season roster — released, never-rostered, or season_roster ingest hasn\'t populated this team yet. seed via POST /admin/refresh/season-rosters first if season_roster_team_total=0.)';
    } else if (active.by_last.length > 0 || season.by_last.length > 0) {
      const sources = [];
      if (active.by_last.length > 0) sources.push('active first_inits=[' + active.by_last.map(p => p.normalized_first_init).join(',') + ']');
      if (season.by_last.length > 0) sources.push('season first_inits=[' + season.by_last.map(p => p.normalized_first_init).join(',') + ']');
      diagnosis = 'last_name_match_but_first_init_mismatch (rows share last="' + last + '" but first_init differs from input first_init="' + first_init + '". ' + sources.join('; ') + '. Likely a first-name normalization edge on the roster side.)';
    } else {
      const seasonHasFirstInit = season.by_first.length > 0;
      const activeHasFirstInit = active.by_first.length > 0;
      diagnosis = 'first_init_match_but_last_name_mismatch (rows share first_init "' + first_init + '" but lasts differ. active.by_first=' + activeHasFirstInit + ' season.by_first=' + seasonHasFirstInit + '. Could be a non-NFD-decomposable char in the last name on one side.)';
    }

    res.json({
      input: { team, name },
      normalized_input: { full_norm: norm, parts, last, first_init },
      roster_sizes: {
        active_team_total: activeRaw.length,
        season_team_total: seasonRaw.length,
        season_team_seeded: seasonRaw.length > 0,
      },
      active_roster: {
        strict_candidates: active.strict,
        by_last_name_only: active.by_last,
        by_first_init_only_total: active.by_first.length,
        raw_sample: activeRaw.slice(0, 3),
      },
      season_roster: {
        strict_candidates: season.strict,
        by_last_name_only: season.by_last,
        by_first_init_only_total: season.by_first.length,
        raw_sample: seasonRaw.slice(0, 3),
      },
      final_result: {
        live: { mlb_id: live_mlb_id, resolved: live_mlb_id != null },
        backtest: { mlb_id: backtest_mlb_id, resolved: backtest_mlb_id != null },
      },
      diagnosis,
      notes: [
        'live = resolveCatcherMlbId (active 26-man, used by production signal generation).',
        'backtest = resolveBacktestMlbId (active ∪ season, used by /admin/lineup-coverage + all *-backtest services).',
        'absent_from_active_present_in_season = the IL/AAA temporal-mismatch case. Live correctly misses (player not playing tonight); backtest correctly recovers (player WAS playing historically).',
        'If season_team_seeded is false, hit POST /admin/refresh/season-rosters first — the season table is empty until the job runs.',
      ],
    });
  } catch (e) {
    console.error('[admin/resolver-trace] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Empirical market-capture coverage diagnostic (read-only).
// GET /api/admin/empirical-capture/coverage?from=YYYY-MM-DD&to=YYYY-MM-DD
//
// Per (market_type, capture_track): row counts and orphan analysis.
// An "orphan" is a morning capture with no gametime sibling — the
// CLV-blocking case that motivates the snapshot fallback. Orphans
// bucketed by the current eligibility state in game_log:
//   null_model_lines    — model_*_ml or model_total null
//   null_ml_prices      — ML row missing market_home_ml/market_away_ml
//   null_total_line     — totals row missing market_total
//   null_total_prices   — totals row missing over_price or under_price
//   eligibility_ok_now  — all fields present now (gametime pass
//                         skipped for a reason no longer visible —
//                         likely cron-timing miss or transient null)
//
// per_date trajectory + sample orphan list (capped at 200) with
// game_date, game_id, current_state, bucket — lets the operator
// spot structural patterns (same 7pm games every day) vs scatter.
//
// Logic inline in routes/api.js since it's a single-query diagnostic
// — no need for a service module. SELECTs only, no writes.
router.get('/admin/empirical-capture/coverage', requireAdminToken, (req, res) => {
  try {
    const from = req.query.from;
    const to   = req.query.to;
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    if (!from || !dateRe.test(from)) return res.status(400).json({ error: 'from (YYYY-MM-DD) required' });
    if (!to   || !dateRe.test(to))   return res.status(400).json({ error: 'to (YYYY-MM-DD) required' });
    if (from > to) return res.status(400).json({ error: 'from must be <= to' });

    // 1. Per (market_type, capture_track) row counts.
    const trackCounts = db.prepare(
      "SELECT market_type, capture_track, COUNT(DISTINCT game_date || '|' || game_id) AS n_games "
      + "FROM empirical_market_captures "
      + "WHERE game_date >= ? AND game_date <= ? "
      + "GROUP BY market_type, capture_track"
    ).all(from, to);
    const counts = { ml: { morning: 0, gametime: 0 }, total: { morning: 0, gametime: 0 } };
    for (const r of trackCounts) {
      if (counts[r.market_type] && counts[r.market_type][r.capture_track] != null) {
        counts[r.market_type][r.capture_track] = r.n_games;
      }
    }

    // 2. Orphan morning captures — morning rows whose (game_date,
    //    game_id, market_type) has no capture_track='gametime' row.
    //    LEFT JOIN'd against current game_log so we can attribute
    //    each orphan to a current-state eligibility bucket.
    const orphans = db.prepare(
      "SELECT m.game_date, m.game_id, m.market_type, "
      + "       g.model_home_ml, g.model_away_ml, g.model_total, "
      + "       g.market_home_ml, g.market_away_ml, "
      + "       g.market_total, g.over_price, g.under_price, "
      + "       g.odds_locked_at, g.ml_source, g.total_source, "
      + "       g.away_team, g.home_team, g.game_time "
      + "FROM empirical_market_captures m "
      + "LEFT JOIN game_log g ON g.game_date = m.game_date AND g.game_id = m.game_id "
      + "WHERE m.game_date >= ? AND m.game_date <= ? "
      + "  AND m.capture_track = 'morning' "
      + "  AND NOT EXISTS ( "
      + "    SELECT 1 FROM empirical_market_captures m2 "
      + "    WHERE m2.game_date = m.game_date "
      + "      AND m2.game_id = m.game_id "
      + "      AND m2.market_type = m.market_type "
      + "      AND m2.capture_track = 'gametime' "
      + "  ) "
      + "ORDER BY m.game_date, m.game_id, m.market_type"
    ).all(from, to);

    function bucketize(o) {
      const nullModel = o.model_home_ml == null || o.model_away_ml == null || o.model_total == null;
      if (nullModel) return 'null_model_lines';
      if (o.market_type === 'ml') {
        if (o.market_home_ml == null || o.market_away_ml == null) return 'null_ml_prices';
      } else if (o.market_type === 'total') {
        if (o.market_total == null) return 'null_total_line';
        if (o.over_price == null || o.under_price == null) return 'null_total_prices';
      }
      return 'eligibility_ok_now';
    }

    // Bucket counts + per-date + per-bucket sample list (capped 200
    // entries total to keep response readable).
    const bucketCounts = { ml: {}, total: {} };
    const perDate = {}; // date → { ml_orphans, total_orphans }
    const sample = [];
    const SAMPLE_CAP = 200;
    for (const o of orphans) {
      const b = bucketize(o);
      if (!bucketCounts[o.market_type][b]) bucketCounts[o.market_type][b] = 0;
      bucketCounts[o.market_type][b]++;
      if (!perDate[o.game_date]) perDate[o.game_date] = { ml_orphans: 0, total_orphans: 0 };
      if (o.market_type === 'ml')    perDate[o.game_date].ml_orphans++;
      if (o.market_type === 'total') perDate[o.game_date].total_orphans++;
      if (sample.length < SAMPLE_CAP) {
        sample.push({
          game_date: o.game_date, game_id: o.game_id,
          market_type: o.market_type, bucket: b,
          game_time: o.game_time,
          teams: o.away_team + '@' + o.home_team,
          current_state: {
            model_home_ml: o.model_home_ml, model_away_ml: o.model_away_ml,
            model_total: o.model_total,
            market_home_ml: o.market_home_ml, market_away_ml: o.market_away_ml,
            market_total: o.market_total,
            over_price: o.over_price, under_price: o.under_price,
            odds_locked_at: o.odds_locked_at,
            ml_source: o.ml_source, total_source: o.total_source,
          },
        });
      }
    }
    const perDateArr = Object.keys(perDate).sort().map(d => ({
      date: d,
      ml_orphans: perDate[d].ml_orphans,
      total_orphans: perDate[d].total_orphans,
    }));

    // 3. Total captures (all rows, not distinct games) — surface
    //    multi-pass gametime counts so the operator can see if the
    //    gametime cron is running normally on most games.
    const rawCounts = db.prepare(
      "SELECT market_type, capture_track, COUNT(*) AS n_rows "
      + "FROM empirical_market_captures "
      + "WHERE game_date >= ? AND game_date <= ? "
      + "GROUP BY market_type, capture_track"
    ).all(from, to);
    const rowCounts = { ml: { morning: 0, gametime: 0 }, total: { morning: 0, gametime: 0 } };
    for (const r of rawCounts) {
      if (rowCounts[r.market_type] && rowCounts[r.market_type][r.capture_track] != null) {
        rowCounts[r.market_type][r.capture_track] = r.n_rows;
      }
    }

    const totalOrphans = { ml: 0, total: 0 };
    for (const o of orphans) totalOrphans[o.market_type]++;

    res.json({
      window: { from, to },
      games_captured: counts,
      rows_captured: rowCounts,
      orphan_morning_counts: totalOrphans,
      orphan_buckets: bucketCounts,
      bucket_legend: {
        null_model_lines:   'model_home_ml / model_away_ml / model_total null in game_log NOW — game lost model lines after morning lock',
        null_ml_prices:     'market_home_ml or market_away_ml null in game_log NOW (ML row)',
        null_total_line:    'market_total null in game_log NOW (totals row)',
        null_total_prices:  'over_price or under_price null in game_log NOW (totals row, likely Kalshi-direct skip)',
        eligibility_ok_now: 'all fields populated NOW — gametime pass skipped for a reason no longer visible (likely cron-timing miss, transient null at gametime, or pass never ran for this game)',
      },
      per_date: perDateArr,
      sample_orphans: sample,
      sample_capped_at: SAMPLE_CAP,
      notes: [
        'Orphan = morning capture row with no capture_track=gametime sibling.',
        'Buckets reflect game_log state NOW (not at the failed gametime pass time) — useful for "still missing now" patterns; transient gametime nulls that have since been backfilled show as eligibility_ok_now.',
        'per_date.ml_orphans / total_orphans counts let you spot date-specific spikes (cron miss for one day) vs steady-state misses (structural).',
      ],
    });
  } catch (e) {
    console.error('[admin/empirical-capture/coverage] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Morning-capture eligibility funnel (read-only diagnostic).
// GET /api/admin/morning-capture/eligibility-funnel?date=YYYY-MM-DD
//
// Counts rows that survive each stage of generateMorningCapture's
// eligibility filter for a given date. Lets the operator pinpoint
// which gate drops the candidates to zero when a morning capture
// returns morning.written=0 despite the chain succeeding.
//
// Stage order mirrors empirical-spread-edge.js:
//   1. Total game_log rows for the date.
//   2. Rows with all three model_* columns non-null (model line
//      computed — what fix/morning-capture-ingest-and-model-lines
//      stage 2b ensures).
//   3. Rows whose game has ANY kalshi_spread_markets coverage
//      (the EXISTS clause in generateEmpiricalSpreadSignals's pull
//      at services/empirical-spread-edge.js:431-432).
//   4. Rows whose game has a kalshi_spread_markets row at one of the
//      whitelisted spread lines (1.5, 2.5, 3.5) — generateEmpirical
//      SpreadSignals only emits signals for those lines, so a game
//      with ONLY 0.5 or 4.5 coverage drops in the per-game spread
//      pull at empirical-spread-edge.js:440-441 even though it
//      passed stage 3.
//   5. morning_capture_state lock — if a row exists for the date,
//      the engine SKIPS games already locked. Reported as a count
//      of already-locked games for the date.
//
// Also samples up to 10 raw kalshi_spread_markets rows for the date
// so the operator can see what's in the table (market lines, ML
// values, team formatting) when stage 3/4 indicates missing data.
router.get('/admin/morning-capture/eligibility-funnel', requireAdminToken, (req, res) => {
  try {
    const date = req.query.date;
    if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) {
      return res.status(400).json({ error: 'date (YYYY-MM-DD) required' });
    }
    const out = { date };

    // Stage 1: every game_log row for the date.
    out.stage_1_game_log_total = db.prepare(
      "SELECT COUNT(*) AS n FROM game_log WHERE game_date = ?"
    ).get(date).n;

    // Stage 2: model line computed.
    out.stage_2_model_lines_populated = db.prepare(
      "SELECT COUNT(*) AS n FROM game_log "
      + "WHERE game_date = ? "
      + "  AND model_home_ml IS NOT NULL "
      + "  AND model_away_ml IS NOT NULL "
      + "  AND model_total   IS NOT NULL"
    ).get(date).n;

    // Stage 3: ANY kalshi_spread_markets coverage. EXACT clause from
    // empirical-spread-edge.js's eligibility query — same predicate so
    // count drift between this and the engine is impossible.
    out.stage_3_kalshi_spread_any_coverage = db.prepare(
      "SELECT COUNT(*) AS n FROM game_log g "
      + "WHERE g.game_date = ? "
      + "  AND g.model_home_ml IS NOT NULL "
      + "  AND g.model_away_ml IS NOT NULL "
      + "  AND g.model_total   IS NOT NULL "
      + "  AND EXISTS (SELECT 1 FROM kalshi_spread_markets k "
      + "              WHERE k.game_date = g.game_date AND k.game_id = g.game_id)"
    ).get(date).n;

    // Stage 4: kalshi_spread_markets coverage at the whitelisted
    // lines (1.5, 2.5, 3.5) the engine actually consumes. A game
    // with only 0.5 / 4.5 / etc. would pass stage 3 but get a
    // 0-length spread pull at empirical-spread-edge.js:447 and be
    // continued past.
    out.stage_4_kalshi_spread_whitelisted_lines = db.prepare(
      "SELECT COUNT(*) AS n FROM game_log g "
      + "WHERE g.game_date = ? "
      + "  AND g.model_home_ml IS NOT NULL "
      + "  AND g.model_away_ml IS NOT NULL "
      + "  AND g.model_total   IS NOT NULL "
      + "  AND EXISTS (SELECT 1 FROM kalshi_spread_markets k "
      + "              WHERE k.game_date = g.game_date AND k.game_id = g.game_id "
      + "                AND k.spread_line IN (1.5, 2.5, 3.5))"
    ).get(date).n;

    // Stage 5: morning_capture_state lock + already-locked games count.
    // morning_capture_state is one row per game_date — its presence
    // doesn't drop candidates by itself; it just records when the
    // first morning capture for that date opened. What actually
    // skips a game is q.existsMorningSignalForGame (per-game lock).
    const stateRow = db.prepare(
      "SELECT game_date, opened_at FROM morning_capture_state WHERE game_date = ?"
    ).get(date);
    out.stage_5_morning_capture_state = stateRow || null;
    out.stage_5_already_locked_games_count = db.prepare(
      "SELECT COUNT(DISTINCT game_id) AS n FROM empirical_spread_signals "
      + "WHERE game_date = ? AND capture_track = 'morning'"
    ).get(date).n;

    // ML + totals eligibility (feat/morning-capture-ml-totals).
    // Mirrors the spread stages but for empirical_market_captures.
    // ML needs market_*_ml on game_log; totals needs market_total +
    // over_price + under_price. Partial-posting reality: a game can
    // be ML-eligible at 7:35AM and totals-eligible at 3PM as weather
    // posts. Lock counts are per-market_type because the brief
    // requires per-market_type eligibility.
    out.market_ml = {
      stage_2_game_log_with_ml_prices: db.prepare(
        "SELECT COUNT(*) AS n FROM game_log "
        + "WHERE game_date = ? "
        + "  AND model_home_ml IS NOT NULL AND model_away_ml IS NOT NULL "
        + "  AND market_home_ml IS NOT NULL AND market_away_ml IS NOT NULL"
      ).get(date).n,
      already_locked_games_count: db.prepare(
        "SELECT COUNT(*) AS n FROM empirical_market_captures "
        + "WHERE game_date = ? AND market_type = 'ml' AND capture_track = 'morning'"
      ).get(date).n,
    };
    out.market_total = {
      stage_2_game_log_with_total_prices: db.prepare(
        "SELECT COUNT(*) AS n FROM game_log "
        + "WHERE game_date = ? "
        + "  AND model_total IS NOT NULL "
        + "  AND market_total IS NOT NULL "
        + "  AND over_price  IS NOT NULL "
        + "  AND under_price IS NOT NULL"
      ).get(date).n,
      already_locked_games_count: db.prepare(
        "SELECT COUNT(*) AS n FROM empirical_market_captures "
        + "WHERE game_date = ? AND market_type = 'total' AND capture_track = 'morning'"
      ).get(date).n,
    };

    // Raw kalshi_spread_markets sample for the date — surface up to
    // 10 rows so the operator can eyeball line / team / ML values
    // when stages 3/4 read zero. Also surface counts by spread_line
    // so the operator can see which lines were ingested.
    out.kalshi_spread_markets_total_rows_for_date = db.prepare(
      "SELECT COUNT(*) AS n FROM kalshi_spread_markets WHERE game_date = ?"
    ).get(date).n;
    out.kalshi_spread_markets_by_line = db.prepare(
      "SELECT spread_line, COUNT(*) AS n FROM kalshi_spread_markets "
      + "WHERE game_date = ? GROUP BY spread_line ORDER BY spread_line"
    ).all(date);
    out.kalshi_spread_markets_sample = db.prepare(
      "SELECT game_id, spread_team, spread_line, yes_ask_ml, no_ask_ml, "
      + "       updated_at "
      + "FROM kalshi_spread_markets "
      + "WHERE game_date = ? "
      + "ORDER BY game_id, spread_team, spread_line LIMIT 10"
    ).all(date);

    // Same shape as the readout's debug funnel diagnostics — call
    // out which gate is the failure when one of the counts is zero.
    let interpretation;
    if (out.stage_1_game_log_total === 0) {
      interpretation = 'no game_log rows for date — schedule not bootstrapped';
    } else if (out.stage_2_model_lines_populated === 0) {
      interpretation = 'model lines empty — morning-capture chain (2b) did not rescore';
    } else if (out.stage_3_kalshi_spread_any_coverage === 0) {
      interpretation = 'kalshi_spread_markets has zero rows for ' + date
        + ' — runOddsJob\'s spread ingest at services/jobs.js:2826 either was never '
        + 'invoked, threw, or getKalshiMlbSpreads returned empty (Kalshi may not have '
        + 'posted markets for this date yet — they typically appear ~14:48 PT on D-1)';
    } else if (out.stage_4_kalshi_spread_whitelisted_lines === 0) {
      interpretation = 'kalshi_spread_markets has rows but none at lines 1.5 / 2.5 / 3.5 '
        + '— check kalshi_spread_markets_by_line to see what was ingested';
    } else {
      interpretation = 'eligibility funnel clean — '
        + (out.stage_4_kalshi_spread_whitelisted_lines
            - out.stage_5_already_locked_games_count)
        + ' game(s) should pass to capture';
    }
    out.interpretation = interpretation;
    res.json(out);
  } catch (e) {
    console.error('[morning-capture eligibility-funnel] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// Empirical regrade backfill — covers spreads AND ML/totals captures.
// POST /api/admin/empirical-spread/regrade
//   body: { from?: YYYY-MM-DD, to?: YYYY-MM-DD, dryRun?: boolean }
//
// Per fix/empirical-spread-grading-wiring: the grader was historically
// only invoked inside processGameSignals's game-final branch, which no
// cron path entered. runScoreJob now grades empirical rows directly,
// but historical games need a one-time catch-up. Iterates every game
// with at least one ungraded row in EITHER empirical_spread_outcomes
// OR empirical_market_captures and calls both graders.
//
// Endpoint path is /empirical-spread/regrade for back-compat with the
// previous shape — body schema unchanged. The response adds
// total_market_graded + total_market_by_type alongside the existing
// spread fields so a caller can see both backfills in one row.
//
// Idempotent on the grader side (only rows with outcome IS NULL are
// touched), so re-running is safe. dryRun=true returns the per-game
// counts without writing.
router.post('/admin/empirical-spread/regrade', requireAdminToken, (req, res) => {
  try {
    const b = req.body || {};
    const dateRe = /^\d{4}-\d{2}-\d{2}$/;
    const from = b.from || null;
    const to   = b.to   || null;
    if (from != null && !dateRe.test(from)) return res.status(400).json({ error: 'from must be YYYY-MM-DD' });
    if (to   != null && !dateRe.test(to))   return res.status(400).json({ error: 'to must be YYYY-MM-DD' });
    if (from && to && from > to)            return res.status(400).json({ error: 'from must be <= to' });
    const dryRun = b.dryRun === true || b.dryRun === 'true';

    // Union of games with ungraded rows across BOTH tables.
    const games = db.prepare(
      "SELECT DISTINCT g.game_date, g.game_id, g.home_team, g.away_team, "
      + "                g.home_score, g.away_score "
      + "FROM game_log g "
      + "WHERE g.home_score IS NOT NULL AND g.away_score IS NOT NULL "
      + "  AND (? IS NULL OR g.game_date >= ?) "
      + "  AND (? IS NULL OR g.game_date <= ?) "
      + "  AND ( "
      + "    EXISTS (SELECT 1 FROM empirical_spread_outcomes e "
      + "            WHERE e.game_date = g.game_date AND e.game_id = g.game_id "
      + "              AND e.outcome IS NULL) "
      + "    OR EXISTS (SELECT 1 FROM empirical_market_captures m "
      + "               WHERE m.game_date = g.game_date AND m.game_id = g.game_id "
      + "                 AND m.outcome IS NULL) "
      + "  ) "
      + "ORDER BY g.game_date, g.game_id"
    ).all(from, from, to, to);

    const { gradeEmpiricalSpreadOutcomesForGame } = require('../services/empirical-spread-edge');
    const { gradeMarketCapturesForGame }          = require('../services/empirical-market-capture');
    const { nowPtIso } = require('../services/jobs');
    const gradedAt = nowPtIso();

    const perGame = [];
    let totalSpreadGraded  = 0;
    let totalSpreadSkipped = 0;
    let totalMarketGraded  = 0;
    const totalByTrack  = {};
    const totalByType   = {};
    const totalByOutcome = {};
    for (const g of games) {
      if (dryRun) {
        const nSpread = db.prepare(
          "SELECT COUNT(*) AS n FROM empirical_spread_outcomes "
          + "WHERE game_date=? AND game_id=? AND outcome IS NULL"
        ).get(g.game_date, g.game_id).n;
        const nMarket = db.prepare(
          "SELECT COUNT(*) AS n FROM empirical_market_captures "
          + "WHERE game_date=? AND game_id=? AND outcome IS NULL"
        ).get(g.game_date, g.game_id).n;
        perGame.push({
          game_date: g.game_date, game_id: g.game_id,
          would_grade_spread: nSpread, would_grade_market: nMarket,
        });
        totalSpreadGraded += nSpread;
        totalMarketGraded += nMarket;
        continue;
      }
      const entry = { game_date: g.game_date, game_id: g.game_id };
      try {
        const r = gradeEmpiricalSpreadOutcomesForGame(db, q, g, gradedAt);
        entry.spread = { graded: r.graded, skipped: r.skipped, by_track: r.byTrack };
        totalSpreadGraded  += r.graded;
        totalSpreadSkipped += r.skipped;
        for (const k of Object.keys(r.byTrack)) {
          totalByTrack[k] = (totalByTrack[k] || 0) + r.byTrack[k];
        }
      } catch (e) { entry.spread_error = e.message; }
      try {
        const mr = gradeMarketCapturesForGame(db, q, g, gradedAt);
        entry.market = { graded: mr.graded, by_type: mr.byType, by_outcome: mr.byOutcome };
        totalMarketGraded += mr.graded;
        for (const k of Object.keys(mr.byType))    totalByType[k]    = (totalByType[k]    || 0) + mr.byType[k];
        for (const k of Object.keys(mr.byOutcome)) totalByOutcome[k] = (totalByOutcome[k] || 0) + mr.byOutcome[k];
      } catch (e) { entry.market_error = e.message; }
      perGame.push(entry);
    }

    res.json({
      window: { from, to },
      dry_run: dryRun,
      games_processed: games.length,
      total_spread_graded:  totalSpreadGraded,
      total_spread_skipped: totalSpreadSkipped,
      total_spread_by_track: totalByTrack,
      total_market_graded:  totalMarketGraded,
      total_market_by_type: totalByType,
      total_market_by_outcome: totalByOutcome,
      per_game: perGame,
    });
  } catch (e) {
    console.error('[empirical regrade] error:', e);
    res.status(500).json({ error: e.message });
  }
});

// ----------------------------------------------------------------------
// Snapshot listing + replay endpoints. See services/snapshot.js for the
// capture pipeline. Snapshots persist only within a single Render uptime
// window — see CAVEAT in snapshot.js.
// ----------------------------------------------------------------------

router.get('/snapshots/:date', (req, res) => {
  try {
    const list = listSnapshots(req.params.date);
    res.json(list);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Resolve { date, snapshot? } from req.body to a parsed raw payload + chosen
// filename. snapshot is optional — if omitted, picks the latest for jobtype.
function loadSnapshotForReplay(req, jobtype) {
  const { date, snapshot } = req.body || {};
  if (!date || !/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('valid date (YYYY-MM-DD) required');
  let filename = snapshot;
  if (!filename) {
    const latest = findLatestSnapshot(date, jobtype);
    if (!latest) throw new Error('no ' + jobtype + ' snapshot found for ' + date);
    filename = latest.filename;
  }
  const raw = readSnapshot(date, filename);
  return { date, filename, raw };
}

// POST /replay/odds WAS HERE. (2026-09-17) It re-parsed a captured Unabated
// feed snapshot through parseUnabatedOdds. The Unabated fetch, its parser
// and the odds snapshot write were all removed together, so there is nothing
// left to replay. Lineups and scores replay below are unaffected.

router.post('/replay/lineups', requireAdminToken, async (req, res) => {
  try {
    const { date, filename, raw } = loadSnapshotForReplay(req, 'lineups');
    if (!raw || !raw.html) throw new Error('snapshot missing html field');
    const parsed = parseLineupsHtml(raw.html, date);
    if (parsed && parsed.skipped) {
      return res.json({ success: false, replayed_from: filename, date, skipped: true, reason: parsed.reason, message: parsed.message });
    }
    // Replay only re-runs the RotoWire parse — the upsert + lock + signal
    // logic in runLineupJob is intermixed with statsapi bootstrap and is
    // out of scope for this PR. Returning the parsed game list lets the
    // caller verify the parser is doing the right thing on the captured
    // payload, which is the most common debugging case.
    res.json({
      success: true,
      replayed_from: filename,
      date,
      games: parsed.length,
      sample: parsed.slice(0, 3),
      note: 'lineups replay returns parsed game list only; full upsert/signal pipeline replay is a follow-up',
    });
  } catch (err) {
    const status = /required|not found|invalid|missing/.test(err.message) ? 400 : 500;
    res.status(status).json({ error: err.message });
  }
});

router.post('/replay/scores', requireAdminToken, async (req, res) => {
  try {
    const { date, filename, raw } = loadSnapshotForReplay(req, 'scores');
    const parsed = parseScoresJson(raw);
    let updated = 0;
    for (const s of parsed) {
      const gameId = s.gameId || makeGameId(s.away || s.away_team, s.home || s.home_team);
      try {
        q.updateScores.run({
          game_date: date,
          game_id: gameId,
          away_score: s.awayScore,
          home_score: s.homeScore,
          scores_source: 'replay',
        });
        updated++;
      } catch (e) {
        console.warn('[replay-scores] skip ' + gameId + ': ' + e.message);
      }
    }
    res.json({
      success: true,
      replayed_from: filename,
      date,
      updated,
      finals_in_snapshot: parsed.length,
    });
  } catch (err) {
    const status = /required|not found|no .+ snapshot|invalid|missing/.test(err.message) ? 400 : 500;
    res.status(status).json({ error: err.message });
  }
});

// Recent cron rows. (filters added 2026-09-21)
//
// WHY: this was `LIMIT 20` with no parameters, which is the whole of what
// production exposes about its own jobs without a DB download. Twenty
// rows is roughly half a morning, so the 5:30AM PT FG sync -- the one
// that writes pitcher_batted_ball_snapshot -- has already fallen off the
// end by mid-morning. Three separate questions this week ("did the
// batted-ball snapshot take a live row", "what do the odds passes report
// for anchors", "did the weather job run before the lineup job") each
// needed a full refresh-analysis-db.sh run to answer something the
// server already knew.
//
// GATING. The no-parameter call is UNCHANGED and stays open: it is what
// the cron panel in public/index.html renders, and gating it would break
// that panel for anyone whose admin token is not in localStorage. Asking
// for MORE than the default window requires the token. So the publicly
// reachable surface is exactly what it was, and the operator gets the
// rest. That split is why this is not simply `requireAdminToken` on the
// whole route.
//
// ZONE, because this schema mixes them: `ran_at` is UTC (SQL
// datetime('now')), `run_date` is the PT slate date the job was working
// on. They are NOT the same day for evening passes -- an 8PM PT pull for
// tomorrow's slate has a `ran_at` of the next UTC day. `from`/`to`
// filter `run_date`, which is the one a human means by "that day's
// games"; use `job_type` + `limit` when you want recency instead.
const CRON_LOG_DEFAULT_LIMIT = 20;
const CRON_LOG_MAX_LIMIT = 500;
router.get('/cron-log', (req, res) => {
  const qs = req.query || {};
  const FILTER_KEYS = ['limit', 'job_type', 'status', 'from', 'to'];
  const asked = FILTER_KEYS.filter(k => qs[k] !== undefined);

  // Unfiltered = the historical behaviour, byte for byte.
  if (asked.length === 0) return res.json(q.getRecentCronLogs.all());

  // Anything beyond it is admin-gated. requireAdminToken is middleware,
  // so it is invoked directly here rather than mounted on the route.
  return requireAdminToken(req, res, () => {
    try {
      let limit = CRON_LOG_DEFAULT_LIMIT;
      if (qs.limit !== undefined) {
        if (!/^\d{1,5}$/.test(String(qs.limit))) {
          return res.status(400).json({ error: 'limit must be a positive integer' });
        }
        limit = Number(qs.limit);
        if (limit < 1) return res.status(400).json({ error: 'limit must be >= 1' });
        // Capped rather than rejected: a caller asking for everything gets
        // the most it can have, and is told so in the response.
        limit = Math.min(limit, CRON_LOG_MAX_LIMIT);
      }
      const where = [], vals = [];
      // job_type and status are BOUND, never matched against a
      // hand-maintained list. A list would have to decide what an
      // unrecognised value means, and the answer that keeps being wrong
      // in this repo is "ignore it and return everything". Bound, an
      // unknown job_type returns zero rows, which is the honest answer.
      if (qs.job_type !== undefined) { where.push('job_type = ?'); vals.push(String(qs.job_type)); }
      if (qs.status !== undefined) { where.push('status = ?'); vals.push(String(qs.status)); }
      for (const [k, op] of [['from', '>='], ['to', '<=']]) {
        if (qs[k] === undefined) continue;
        if (!/^\d{4}-\d{2}-\d{2}$/.test(String(qs[k]))) {
          return res.status(400).json({ error: k + ' must be YYYY-MM-DD' });
        }
        where.push('run_date ' + op + ' ?');
        vals.push(String(qs[k]));
      }
      const sql = 'SELECT * FROM cron_log'
        + (where.length ? ' WHERE ' + where.join(' AND ') : '')
        + ' ORDER BY ran_at DESC LIMIT ?';
      const rows = db.prepare(sql).all(...vals, limit);
      res.set('X-Cron-Log-Limit', String(limit));
      res.set('X-Cron-Log-Capped', rows.length >= limit ? '1' : '0');
      res.json(rows);
    } catch (e) {
      console.error('[cron-log] query failed:', e);
      res.status(500).json({ error: e.message });
    }
  });
});

router.get('/settings', (req, res) => {
  const rows = q.getAllSettings.all();
  const s = {};
  rows.forEach(r => { s[r.key] = r.value; });
  res.json(s);
});

// Schema view for the settings UI. Drops invariant functions (not
// JSON-serializable) but keeps min/max/default/help/invariantMsg/dependsOn
// so the form can render inputs + show client-side warnings.
router.get('/settings/schema', (req, res) => {
  const { getSchemaForClient } = require('../services/settings-schema');
  res.json(getSchemaForClient());
});

// WRITE side of /settings is authenticated; GET /settings + GET
// /settings/schema above remain open (UI + read commands depend on
// them, reading is not sensitive). See requireAdminToken near the
// top of this file for the auth contract.
router.post('/settings', requireAdminToken, (req, res) => {
  const { validateAll } = require('../services/settings-schema');
  const updates = req.body || {};
  // Strip undefined values so a missing form field doesn't trigger
  // a "cannot be blank" error for a key the client didn't intend to update.
  const cleanUpdates = {};
  for (const [k, v] of Object.entries(updates)) {
    if (v === undefined) continue;
    cleanUpdates[k] = v;
  }
  const currentRows = q.getAllSettings.all();
  const current = {};
  currentRows.forEach(r => { current[r.key] = r.value; });
  const result = validateAll(cleanUpdates, current);
  if (!result.ok) return res.status(400).json({ errors: result.errors });
  for (const [key, value] of Object.entries(cleanUpdates)) {
    q.setSetting.run(key, String(value));
  }
  res.json({ success: true });
});

router.get('/export/csv', (req, res) => {
  const { from, to } = req.query;
  const fromDate = from || '2026-01-01';
  const toDate = to || '2099-12-31';
  const rows = q.getSignalsByDateRange.all(fromDate, toDate);
  const headers = ['date','game_id','signal_type','side','label','category','market_line','model_line','edge_pct','outcome','pnl'];
  const csv = [headers.join(','), ...rows.map(r => headers.map(h => r[h] ?? '').join(','))].join('\n');
  res.setHeader('Content-Type', 'text/csv');
  res.setHeader('Content-Disposition', 'attachment; filename=mlb_backtest_' + fromDate + '_' + toDate + '.csv');
  res.send(csv);
});

// ===== DELETE GAME =====
router.delete('/games/:date/:gameId', requireAdminToken, (req, res) => {
  try {
    const { date, gameId } = req.params;
    db.prepare('DELETE FROM bet_signals WHERE game_date=? AND game_id=?').run(date, gameId);
    db.prepare('DELETE FROM game_log WHERE game_date=? AND game_id=?').run(date, gameId);
    res.json({ success: true, deleted: gameId });
  } catch(err) {
    res.status(500).json({ success: false, error: err.message });
  }
});

// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ WOBA LOOKUP FOR MATCHUP TAB ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
router.get('/woba/game/:date/:gameId', (req, res) => {
  try {
    const { date, gameId } = req.params;
    const game = q.getGameById.get(date, gameId);
    if (!game) return res.status(404).json({ error: 'Game not found' });
    const wobaIdx = getWobaIndex();
    const settings = getSettings();
    // weightOr, not `|| 0.65`: zero is falsy, and this display path must
    // resolve the weights EXACTLY as services/model.js:blendWoba does or
    // the Matchups tab shows a different blend than the model priced.
    const W_PROJ = weightOr(settings.W_PROJ, 0.65);
    const W_ACT  = weightOr(settings.W_ACT,  0.35);
      // Treat null/undefined/'' as missing — see note in services/jobs.js.
      const num = (v,d) => {
        if (v == null || v === '') return d;
        const n = Number(v);
        return isNaN(n) ? d : n;
      };
      const SP_WT  = num(settings.SP_WEIGHT,   0.77);
      const REL_WT     = num(settings.RELIEF_WEIGHT,     0.23);
      const SP_PIT_WT  = num(settings.SP_PIT_WEIGHT,     0.80);
      const REL_PIT_WT = num(settings.RELIEF_PIT_WEIGHT, 0.20);
      // Apply same minPA gate to act-* lookups that blendWoba uses in
      // services/model.js — tiny-sample actuals (rookie's 4 PA fluke)
      // should fall back to defaults rather than leak into matchup display.
      const MIN_PA = num(settings.MIN_PA, 60);
    const BAT_DFLT_PLATOON = { R:{vsRHP:0.305,vsLHP:0.325}, L:{vsRHP:0.330,vsLHP:0.290}, S:{vsRHP:0.322,vsLHP:0.308} };
    // Authoritative defaults from the model tab: BAT_DFLT_START is the
    // same-hand exposure value, BAT_DFLT_OPP is the opposite-hand value.
    // For each batter hand, project START/OPP into vsRHP/vsLHP slots.
    // Matches services/model.js getBatterWoba — both code paths now use
    // the same flat defaults for batters without real wOBA data.
    function _bDflt(hand) {
      const start = settings.BAT_DFLT_START != null ? Number(settings.BAT_DFLT_START) : null;
      const opp   = settings.BAT_DFLT_OPP   != null ? Number(settings.BAT_DFLT_OPP)   : null;
      if (start != null && opp != null && !isNaN(start) && !isNaN(opp)) {
        const eff = hand==='S' ? 'R' : (hand||'R');
        // Same-hand (eff matches pitcher hand) gets START; opposite gets OPP.
        return eff === 'L'
          ? { vsLHP: start, vsRHP: opp }
          : { vsLHP: opp,   vsRHP: start };
      }
      return BAT_DFLT_PLATOON[hand] || BAT_DFLT_PLATOON['R'];
    }
    const BAT_DFLT = { R: _bDflt('R'), L: _bDflt('L'), S: _bDflt('S') };
    const PIT_DFLT = { R:{vsLHB:0.320,vsRHB:0.295}, L:{vsLHB:0.285,vsRHB:0.330} };

    // Active-roster gate for the matchup display
    // (fix/matchup-woba-use-shared-resolver, 2026-07-23). Built the
    // same way processGameSignals does (services/jobs.js:737): pull
    // team_rosters WHERE role='POS' for each side. Empty roster on a
    // side leaves the set null and buildRosterGatedIdx opts out for
    // that side -- safer than gating with an empty roster mid-outage.
    // Per-side because away batters price against the away roster,
    // home against home.
    //
    // Rejection accounting is intentionally omitted here -- the
    // signals path (processGameSignals -> getBatterWoba) already
    // increments /health.roster_gate.totalRejections for the same
    // batter+slate; counting again on view render would inflate the
    // health signal with page-view traffic instead of pricing.
    let awayGateSet = null, homeGateSet = null;
    try {
      if (q.getPositionPlayers) {
        const awayRows = q.getPositionPlayers.all((game.away_team || '').toUpperCase()) || [];
        const homeRows = q.getPositionPlayers.all((game.home_team || '').toUpperCase()) || [];
        if (awayRows.length) awayGateSet = new Set(awayRows.map(r => normName(r.player_name)));
        if (homeRows.length) homeGateSet = new Set(homeRows.map(r => normName(r.player_name)));
      }
    } catch (_) { /* leave nulls; buildRosterGatedIdx opts out on null */ }
    const awayGatedIdx = buildRosterGatedIdx(wobaIdx, game.away_team, awayGateSet);
    const homeGatedIdx = buildRosterGatedIdx(wobaIdx, game.home_team, homeGateSet);

    // TEAM MEMBERSHIP FOR THE NEAR-MISS BADGE, and it is deliberately NOT
    // the gate sets above. Those feed buildRosterGatedIdx, which returns
    // its input unchanged -- the roster gate is disabled dead code, so
    // ownGatedIdx is the full league index and any scan over it is
    // league-wide unless something scopes it.
    //
    // SAFE HERE FOR THE REASON THE GATE IS NOT. The gate was disabled
    // because filtering the PRICING path over-rejected on name variants
    // and cost ~90 batters a slate (the #192/#194 hotfixes). This predicate
    // decides nothing about a rate: it only chooses between two sentences
    // on a badge. A false negative prints the ordinary no-row line instead
    // of the loud one; a false positive is the defect being fixed. The
    // blast radii are not comparable.
    //
    // SOURCE CHANGED 2026-09-24: services/season-roster.js, the SAME function
    // getBatterWoba's predicate comes from. It was daily UNION season, built
    // here with utils/near-miss.js rosterPredicate.
    //
    // WHY THE UNION HAD TO GO. #465 wired { minSample, onTeam } into pricing's
    // actuals lookups and nothing else, so production began resolving
    // W. Contreras [MIL] and J. Crawford [PHI] off actuals while this card
    // still showed a near-miss badge and the projection-only rate for the same
    // slot. Wiring the card was the fix -- but wiring it with a DIFFERENT
    // roster than pricing uses would have replaced a card-vs-price
    // disagreement with a subtler one, since daily UNION season is a superset
    // of season and would resolve slots pricing does not.
    //
    // The union's own argument (#450: the daily table drops optioned, traded
    // and shut-down players) argued for INCLUDING the season table, which this
    // does. What it loses is players in the DAILY table but not yet in the
    // season one -- a call-up between the last season-roster write and now.
    // For those the badge stays on the ordinary no-row line instead of
    // resolving, which is the safe direction and is counted in the PR.
    const awayOnTeam = onTeamPredicate(seasonRosterSet(game.away_team));
    const homeOnTeam = onTeamPredicate(seasonRosterSet(game.home_team));

    // WHY A BATTER'S SOURCE NEEDS A BADGE. (2026-09-23) Display only.
    //
    // #434 put the two inputs behind each PITCHER rate on the header.
    // This is the batter side, and the reason it is worth having is the
    // resolver bug #443 fixed: Fernando Tatis Jr., Michael Harris II,
    // Vladimir Guerrero Jr. and Jazz Chisholm Jr. resolved their
    // PROJECTION but not their ACTUALS all season -- their actuals rows
    // are bare, and the bare suffixed key was excluded from the scans by
    // a shape test. The lineup showed a number. Nothing said the actuals
    // term was missing from it.
    //
    // THREE STATES, and the distinction is the whole point:
    //   act_gated            an actuals row resolved and sat below
    //                        MIN_PA. Normal for a rookie; shown with its
    //                        sample and the threshold, like the pitcher
    //                        card.
    //   proj_only_no_row     no actuals row under any plausible key.
    //                        Also normal -- a debut, a callup.
    //   proj_only_near_miss  no actuals row resolved, but something in
    //                        the actuals index shares this batter's
    //                        surname on this team, or is one
    //                        abbreviation away. THAT is a resolver bug
    //                        signature, and it is styled to stand out.
    //
    // The probe reads the same index fuzzyLookup just failed on. It is a
    // linear scan over one map, run for at most 18 batters on one game's
    // page, and it decides nothing -- the rate is already computed.
    //
    // MOVED OUT 2026-09-23 to utils/near-miss.js, because this file and
    // scripts/test-batter-woba-source-flags.js each carried a copy and the
    // test was asserting against its own. The scan is also TEAM-SCOPED
    // now: it was skipping only candidates whose key carried a different
    // team TAG, and actuals tags are collision-only since #438, so every
    // bare same-surname row in the league passed. E. Rodriguez [MIN] was
    // being told about Endy Rodriguez [PIT]. See that file for the rest.

    function lookupBatter(name, hand, oppSpHand, teamHint, ownGatedIdx, onTeam) {
        const vsKey  = oppSpHand==='R' ? 'bat-proj-rhp' : 'bat-proj-lhp';
        const actKey = oppSpHand==='R' ? 'bat-act-rhp'  : 'bat-act-lhp';
        const oppKey    = oppSpHand==='R' ? 'bat-proj-lhp' : 'bat-proj-rhp';
        const oppActKey = oppSpHand==='R' ? 'bat-act-lhp'  : 'bat-act-rhp';
        const dflt = BAT_DFLT[hand]||BAT_DFLT['R'];
        const dfltV    = oppSpHand==='R' ? dflt.vsRHP : dflt.vsLHP;
        const dfltVOpp = oppSpHand==='R' ? dflt.vsLHP : dflt.vsRHP;

        // Resolver: shared utils/names.js fuzzyLookup on the ROSTER-GATED
        // idx (fix/matchup-woba-use-shared-resolver, 2026-07-23). This
        // replaces the local findIn cascade below — a ~40-line fork of
        // fuzzyLookup that had drifted from the canonical version.
        // Drift consequences before this refactor:
        //   * findIn was missing Stage 4 (suffix-append), so any name
        //     that needed "Victor Mesa" -> "Victor Mesa Jr TB" lookup
        //     couldn't resolve here even though services/model.js did.
        //   * findIn was missing Stage 6 (compound-surname fallback),
        //     so "S. Woods Richardson"-style names could default here
        //     while services/model.js resolved them correctly.
        //   * No active-roster gate — every off-roster shadow in
        //     woba_data (VVM MIA, minor leaguers, retirees) could
        //     preempt the real rostered player at Stage 2.
        // Post-refactor, the endpoint resolves through the same
        // fuzzyLookup + rosterSet gate the pricing path uses.
        //
        // MIN_PA gate applies to act-* only, mirroring the previous
        // findIn's minSample argument and blendWoba's internal check:
        // tiny-sample actuals (rookie's 4 PA fluke) get rejected before
        // becoming actV, so 'act' source only fires on real evidence.
        // STAGE 9 REACHES THIS PATH TOO, as of 2026-09-24. #465 wired it into
        // getBatterWoba only, and this card does not go through getBatterWoba
        // -- it has its own cascade (fix/matchup-woba-use-shared-resolver,
        // 2026-07-23). So pricing resolved W. Contreras [MIL] and
        // J. Crawford [PHI] off actuals while the card showed a near-miss
        // badge and the projection alone for the same slot.
        //
        // actOpts is byte-identical to getBatterWoba's, ON PURPOSE: same
        // MIN_PA, same predicate source (services/season-roster.js). If these
        // two ever differ the card stops explaining the price.
        //
        // ACTUALS ONLY, exactly as getBatterWoba does it (model.js:505,510
        // take opts; 504,509 do not). A projection row's `sample` is a
        // fractional PA share -- 0.31, 0.69 -- so a 60-PA floor on bat-proj-*
        // would reject essentially the whole projection index.
        const actOpts = { minSample: MIN_PA, onTeam: onTeam || null };
        function lookupProj(idxKey) {
          const hit = fuzzyLookup(ownGatedIdx[idxKey], name, teamHint);
          return hit ? hit.woba : null;
        }
        function lookupAct(idxKey) {
          const hit = fuzzyLookup(ownGatedIdx[idxKey], name, teamHint, actOpts);
          if (!hit) return null;
          if (hit.sample == null || hit.sample < MIN_PA) return null;
          return hit.woba;
        }
        // Look up vs SP hand (uses gated idx via lookupProj/lookupAct)
        const projV = lookupProj(vsKey);
        const actV  = lookupAct(actKey);
        const wobaVsSPraw = (projV!=null&&actV!=null) ? +(W_PROJ*projV+W_ACT*actV).toFixed(3)
                          : projV!=null ? +projV.toFixed(3) : actV!=null ? +actV.toFixed(3) : null;
        const srcVsSP  = (projV!=null&&actV!=null)?'blend':projV!=null?'proj':actV!=null?'act':'default';
        // Look up vs opposite hand (for bullpen blend)
        const projO = lookupProj(oppKey);
        const actO  = lookupAct(oppActKey);
        const wobaVsOppRaw = (projO!=null&&actO!=null) ? +(W_PROJ*projO+W_ACT*actO).toFixed(3)
                           : projO!=null ? +projO.toFixed(3) : actO!=null ? +actO.toFixed(3) : null;
        const srcVsOpp = (projO!=null&&actO!=null)?'blend':projO!=null?'proj':actO!=null?'act':'default';
        // Per-side default policy: independent by default, with one
        // safety exception. The principle:
        //  - Projections are high-confidence (Steamer regresses small
        //    samples internally). If a batter has a projection on one
        //    side, we trust it even if the opposite side has no data;
        //    the opposite just defaults independently.
        //  - Actuals can be tiny-sample flukes (e.g. a rookie with 4 PA
        //    going 2-for-4 with a HR vs RHP → wOBA 0.529). If a batter
        //    has actuals-only on one side AND the other side defaulted,
        //    force both to default — the actual is likely a fluke
        //    rather than real signal, and treating one side as real
        //    while the other defaults creates an asymmetric distortion.
        //
        // Examples:
        //  - Ewing (act-RHP fluke 0.529 + no LHP data): both sides default ✓
        //  - Shewmake (proj-RHP 0.280, no LHP data): keep proj-RHP, default LHP ✓
        //  - Normal batter (blend both sides): no change ✓
        const wobaVsSP  = wobaVsSPraw  != null ? wobaVsSPraw  : +dfltV.toFixed(3);
        const wobaVsOpp = wobaVsOppRaw != null ? wobaVsOppRaw : +dfltVOpp.toFixed(3);
        // Safety: if one side is actuals-only AND the other defaulted,
        // override both to defaults. Projections are exempt — they're
        // confidence-regressed and trustworthy on their own.
        const oneSideActFluke = (srcVsSP === 'act' && srcVsOpp === 'default')
                             || (srcVsOpp === 'act' && srcVsSP === 'default');
        const finalVsSP  = oneSideActFluke ? +dfltV.toFixed(3)    : wobaVsSP;
        const finalVsOpp = oneSideActFluke ? +dfltVOpp.toFixed(3) : wobaVsOpp;
        // Blended wOBA: SP_WT% vs SP hand + REL_WT% vs opposite
        const blended = +(finalVsSP*SP_WT + finalVsOpp*REL_WT).toFixed(3);
        // Source reports the SP-side classification, OR 'default' if
        // both sides defaulted (no real data anywhere), OR 'default' if
        // the act-fluke safety triggered.
        const bothDefault = (srcVsSP === 'default' && srcVsOpp === 'default');
        const finalSource = (oneSideActFluke || bothDefault) ? 'default' : srcVsSP;
        // The vs-SP side is the one the lineup row displays, so that is
        // the side reported. Read a second time from the same index and
        // the same MIN_PA the lookup above used; nothing is recomputed
        // differently and nothing here feeds pricing.
        const projHit = fuzzyLookup(ownGatedIdx[vsKey], name, teamHint) || null;
        // Same actOpts as lookupAct above -- the badge must describe the rate
        // the row above it shows, so it cannot resolve differently.
        const actHit  = fuzzyLookup(ownGatedIdx[actKey], name, teamHint, actOpts) || null;
        const actSample = actHit && Number.isFinite(Number(actHit.sample)) ? Number(actHit.sample) : null;
        const actUsed = !!(actHit && !isNaN(actHit.woba) && actSample != null && actSample >= MIN_PA);
        // The RAMP, not just the gate. getBatterWoba passes
        // BATTER_ACT_FULL_WEIGHT_PA to blendWoba, so between MIN_PA and
        // that floor the actuals weight smoothsteps in -- and at exactly
        // MIN_PA it is ZERO. Reporting actUsed alone would claim a
        // contribution the model did not make, so the weight rides along.
        const rampW = (() => {
          if (!actUsed) return 0;
          const floor = Number(BATTER_ACT_FULL_WEIGHT_PA);
          if (!(floor > MIN_PA)) return 1;
          const t = (actSample - MIN_PA) / (floor - MIN_PA);
          if (!(t > 0)) return 0;
          if (t >= 1) return 1;
          return t * t * (3 - 2 * t);
        })();
        // teamHint scopes the tagged half, onTeam scopes the untagged half.
        // Without a roster the untagged half is unscopable, and nmScoped
        // says so rather than letting the badge imply the team was checked.
        const nm = actHit ? null
          : nearMissFor(ownGatedIdx[actKey], name, teamHint, { onTeam: onTeam || null });
        // Decided on the RAW ramp, never the rounded one. At 61 PA the
        // weight is 0.00037 -- it rounds to 0.000 for display while the
        // model genuinely did use the actuals term, so rounding first
        // would make the badge contradict the blend by a hair.
        const actContributes = actUsed && rampW > 0;
        let flag;
        if (actUsed) flag = actContributes ? 'ok' : 'act_ramp_zero';
        else if (actHit) flag = 'act_gated';
        else if (nm) flag = 'proj_only_near_miss';
        else flag = 'proj_only_no_row';
        const wobaSrc = {
          flag,
          actUsed,
          act: actHit ? { woba: actHit.woba, sample: actSample } : null,
          proj: projHit ? { woba: projHit.woba } : null,
          actRejectReason: actHit
            ? (actUsed ? null : (actSample == null ? 'no_sample' : 'below_min_pa'))
            : 'no_actuals_row',
          minPa: MIN_PA,
          fullWeightPa: Number(BATTER_ACT_FULL_WEIGHT_PA),
          // Rounded for the badge; actContributes carries the decision.
          rampWeight: +rampW.toFixed(3),
          actContributes,
          sampleUnit: 'PA',
          nearMiss: nm,
          // false => no roster for this team, so an untagged same-surname
          // row could not be confirmed or ruled out. The badge must not
          // claim "no actuals row for this team" on that basis.
          nmScoped: !!onTeam,
          splitKey: actKey,
        };
        return {woba:blended, wobaVsSP: finalVsSP, wobaVsOpp: finalVsOpp, source:finalSource, wobaSrc};
      }
    function lookupPitcher(name, hand, team) {
      // Use model.js getPitcherWoba which has full fuzzyLookup including compound surname fallback
      const { getPitcherWoba } = require('../services/model');
      const result = getPitcherWoba(wobaIdx, name, hand||'R', team, W_PROJ, W_ACT);
      // THE TWO INPUTS BEHIND EACH RATE. (2026-09-21) Display only.
      //
      // getPitcherWoba returns the blended number and ONE aggregate
      // `source` for both hands, so the Matchups header could show a
      // rate without showing what produced it -- and worse, that
      // aggregate reads 'blend' whenever the two hands resolve
      // DIFFERENTLY (services/model.js: `bL.source===bR.source ? ... :
      // 'blend'`). Blade Tidwell resolved vsLHB from a blend and vsRHB
      // from the projection alone, and the header said 'blend' for
      // both. So the per-split source is recomputed here rather than
      // read off the aggregate.
      //
      // Nothing about the blend or the gate changes. These are the same
      // index, the same fuzzyLookup and the same MIN_BF the model uses,
      // read a second time for display. The pricing path is untouched --
      // asserted by scripts/test-matchup-woba-inputs.js.
      //
      // WHY THE REJECTED ACTUAL IS SHOWN RATHER THAN HIDDEN: an actual
      // that exists but sat below the gate is indistinguishable, in the
      // old header, from no actual at all. That is the state that sent
      // the owner looking at Tidwell by hand. It is now labelled with
      // its sample and the threshold that rejected it.
      const MIN_BF = num(settings.MIN_BF, 100);
      const splitOf = (projKey, actKey) => {
        const proj = fuzzyLookup(wobaIdx[projKey], name, team) || null;
        const act  = fuzzyLookup(wobaIdx[actKey],  name, team) || null;
        const sample = act && Number.isFinite(Number(act.sample)) ? Number(act.sample) : null;
        const actUsable = !!(act && !isNaN(act.woba) && sample != null && sample >= MIN_BF);
        // Mirrors blendWoba's own source labels so the header and the
        // model cannot disagree about which term was used.
        const splitSource = (proj && !isNaN(proj.woba))
          ? (actUsable ? 'blend' : 'steamer')
          : (actUsable ? 'actual' : 'fallback');
        return {
          splitSource,
          act: act ? { woba: act.woba, sample } : null,
          proj: proj ? { woba: proj.woba } : null,
          actUsed: actUsable,
          // Named reason rather than a bare boolean, so a future second
          // rejection cause cannot inherit this one's explanation.
          actRejectReason: act
            ? (actUsable ? null : (sample == null ? 'no_sample' : 'below_min_bf'))
            : 'no_actuals_row',
          minBf: MIN_BF,
          // The gate is measured in BATTERS FACED: parseCSV picks the
          // pitcher sample from ['tbf','bf','batters faced'] and the
          // setting is min_bf. Labelled so the number is not read as PA
          // or innings.
          sampleUnit: 'BF',
        };
      };
      return {
        // `source` keeps the aggregate value and meaning -- loadDataQuality
        // tests it against ['default','fallback'] and must not change.
        vsLHB: { woba: result.vsLHB, rawWoba: result.vsLHB, source: result.source,
                 ...splitOf('pit-proj-lhb', 'pit-act-lhb') },
        vsRHB: { woba: result.vsRHB, rawWoba: result.vsRHB, source: result.source,
                 ...splitOf('pit-proj-rhb', 'pit-act-rhb') },
      };
    }
    const awayLineup=tryParse(game.away_lineup_json)||[];
    const homeLineup=tryParse(game.home_lineup_json)||[];
    res.json({
      game_id:gameId,
      away_sp_woba:lookupPitcher(game.away_sp,game.away_sp_hand||'R',game.away_team),
      home_sp_woba:lookupPitcher(game.home_sp,game.home_sp_hand||'R',game.home_team),
      // Away batters priced against home SP hand; use away roster to
      // gate the resolver. Mirror for home.
      away_batters:awayLineup.map(b=>({...b,...lookupBatter(b.name,b.hand,game.home_sp_hand||'R',game.away_team,awayGatedIdx,awayOnTeam)})),
      home_batters:homeLineup.map(b=>({...b,...lookupBatter(b.name,b.hand,game.away_sp_hand||'R',game.home_team,homeGatedIdx,homeOnTeam)})),
    });
  } catch(err) { res.status(500).json({ error: err.message }); }
});


// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ PATCH GAME LINEUP / SP ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
// THE ID TRAVELS WITH THE NAME ON THIS PATH TOO. (2026-09-19)
//
// This handler is a direct UPDATE, so it bypasses q.upsertGame -- and
// with it the away_sp_id CASE that exists precisely to stop an id
// outliving its name (db/schema.js ~2470, "THE ID MUST NEVER OUTLIVE THE
// NAME IT BELONGS TO"). A rename here therefore used to leave the
// PREVIOUS pitcher's MLBAM id sitting beside the new name: a join key
// silently describing somebody else.
//
// So: away_sp_id / home_sp_id are accepted, and a name supplied WITHOUT
// one clears the stored id, which is byte-for-byte what the upsert's
// CASE does on a changed name. The name-based #406 resolver is the
// fallback for a cleared id, exactly as it is for feed rows that never
// carried one.
//
// The card no longer drives the SP through this route -- it posts a
// roster pick to /opener-override, which survives the lineup job's
// delete-and-reinsert. This route stays because it is a public API
// surface and the same defect would sit in it unread.
//
// Not measurable on data/mlb.db: 0 of 2157 rows carry an sp_id there
// (the columns landed 2026-09-14, after that copy). So this is a
// code-read finding, not a counted one. On prod:
//   SELECT COUNT(*) FROM game_log
//    WHERE away_sp_id IS NOT NULL OR home_sp_id IS NOT NULL;
// Re-run the invariant locally: node scripts/test-pitcher-picker.js
router.patch('/games/:date/:gameId/lineup', requireAdminToken, (req, res) => {
  try {
    const { date, gameId } = req.params;
    const b = req.body || {};
    const { away_sp, away_sp_hand, home_sp, home_sp_hand, away_lineup, home_lineup } = b;
    const sets = [], vals = [];
    const idOrNull = (v) => Number.isInteger(v) ? v : null;
    if (away_sp      !== undefined) {
      sets.push('away_sp=?');       vals.push(away_sp);
      sets.push('away_sp_id=?');    vals.push('away_sp_id' in b ? idOrNull(b.away_sp_id) : null);
    } else if ('away_sp_id' in b) { sets.push('away_sp_id=?'); vals.push(idOrNull(b.away_sp_id)); }
    if (away_sp_hand !== undefined) { sets.push('away_sp_hand=?');  vals.push(away_sp_hand); }
    if (home_sp      !== undefined) {
      sets.push('home_sp=?');       vals.push(home_sp);
      sets.push('home_sp_id=?');    vals.push('home_sp_id' in b ? idOrNull(b.home_sp_id) : null);
    } else if ('home_sp_id' in b) { sets.push('home_sp_id=?'); vals.push(idOrNull(b.home_sp_id)); }
    if (home_sp_hand !== undefined) { sets.push('home_sp_hand=?');  vals.push(home_sp_hand); }
    if (away_lineup  !== undefined) { sets.push('away_lineup_json=?'); vals.push(JSON.stringify(away_lineup)); }
    if (home_lineup  !== undefined) { sets.push('home_lineup_json=?'); vals.push(JSON.stringify(home_lineup)); }
    if (!sets.length) return res.status(400).json({error:'No fields to update'});
    vals.push(date, gameId);
    db.prepare('UPDATE game_log SET '+sets.join(',')+' WHERE game_date=? AND game_id=?').run(...vals);
    const gameRow = q.getGameById.get(date, gameId);
    if (gameRow) processGameSignals(gameRow, getWobaIndex(), getSettings());
    res.json({success:true});
  } catch(err) { res.status(500).json({error:err.message}); }
});

// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ PATCH GAME ODDS (safe update ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ only touches columns provided) ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
router.patch('/games/:date/:gameId/odds', requireAdminToken, (req, res) => {
  try {
    const { date, gameId } = req.params;
    const g = req.body;
    const sets = [];
    const vals = [];
    if (g.market_away_ml !== undefined) { sets.push('market_away_ml=?'); vals.push(g.market_away_ml); }
    if (g.market_home_ml !== undefined) { sets.push('market_home_ml=?'); vals.push(g.market_home_ml); }
    if (g.market_total    !== undefined) { sets.push('market_total=?');    vals.push(g.market_total); }
    if (g.over_price      !== undefined) { sets.push('over_price=?');      vals.push(g.over_price); }
    if (g.under_price     !== undefined) { sets.push('under_price=?');     vals.push(g.under_price); }
    if (g.away_score      !== undefined) { sets.push('away_score=?');      vals.push(g.away_score); }
    if (g.home_score      !== undefined) { sets.push('home_score=?');      vals.push(g.home_score); }
    if (g.wind_speed      !== undefined) { sets.push('wind_speed=?');      vals.push(g.wind_speed); }
    if (g.wind_dir        !== undefined) { sets.push('wind_dir=?');        vals.push(g.wind_dir); }
    if (g.wind_factor     !== undefined) { sets.push('wind_factor=?');     vals.push(g.wind_factor); }
    if (g.temp_f          !== undefined) { sets.push('temp_f=?');          vals.push(g.temp_f); }
    if (g.temp_run_adj    !== undefined) { sets.push('temp_run_adj=?');    vals.push(g.temp_run_adj); }
    if (g.roof_status     !== undefined) { sets.push('roof_status=?');     vals.push(g.roof_status); }
    if (g.roof_confidence !== undefined) { sets.push('roof_confidence=?'); vals.push(g.roof_confidence); }
    if (!sets.length) return res.status(400).json({error:'No fields to update'});
    vals.push(date, gameId);
    db.prepare('UPDATE game_log SET '+sets.join(',')+' WHERE game_date=? AND game_id=?').run(...vals);
    // Rerun signals for this game. Isolated try/catch so a signal-gen failure
    // doesn't drop the route into Express's default error handler (which
    // returns HTML) — the row UPDATE already succeeded, so report success
    // with a warning field rather than failing the whole request.
    const gameRow = q.getGameById.get(date, gameId);
    let signalRerunOk = true;
    let signalRerunError = null;
    if (gameRow) {
      try {
        processGameSignals(gameRow, getWobaIndex(), getSettings());
      } catch (sigErr) {
        signalRerunOk = false;
        signalRerunError = sigErr && sigErr.message || String(sigErr);
        console.error('[patch-odds] signal rerun failed for '+date+'/'+gameId+':', signalRerunError);
      }
    }
    res.json({ success: true, signalRerunOk, signalRerunError });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ BACKTEST RESET ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
// Unlock all odds for a date

// Update wind data for a game and rerun model
router.patch('/games/:date/:gameId/wind', requireAdminToken, (req, res) => {
  try {
    const { wind_speed, wind_dir, wind_factor } = req.body;
    const { date, gameId } = req.params;
    db.prepare('UPDATE game_log SET wind_speed=?, wind_dir=?, wind_factor=? WHERE game_date=? AND game_id=?')
      .run(wind_speed, wind_dir, wind_factor, date, gameId);
    // Rerun model with new wind factor
    const { processGameSignals, getWobaIndex, getSettings } = require('../services/jobs');
    const wobaIdx = getWobaIndex();
    const settings = getSettings();
    processGameSignals(date, gameId, wobaIdx, settings);
    res.json({success:true, wind_factor});
  } catch(e) { res.status(500).json({error:e.message}); }
});
// !!! URGENT: this route clears game_log.odds_locked_at, which the 2026-07-12
// post-lock immutability rule (CLAUDE.md) prevents from being written by any
// automated caller. An anonymous POST here reintroduces the exact corruption
// vector we spent weeks fixing — processGameSignals would then rewrite
// market_line/edge_pct/price_venue/venue_stale on frozen bet_signals rows.
// Gated 2026-08-02.
router.post('/games/:date/unlock', requireAdminToken, (req, res) => {
  try {
    const r = db.prepare("UPDATE game_log SET odds_locked_at=NULL WHERE game_date=?").run(req.params.date);
    res.json({success:true, unlocked:r.changes});
  } catch(e) { res.status(500).json({error:e.message}); }
});

router.delete('/backtest/reset-date', requireAdminToken, (req, res) => {
  try {
    const { date } = req.body;
    if (!date) return res.status(400).json({error:'date required'});
    const r = db.prepare("DELETE FROM bet_signals WHERE game_date=?").run(date);
    res.json({success:true, deleted:r.changes, date});
  } catch(err) { res.status(500).json({error:err.message}); }
});

router.delete('/backtest/reset', requireAdminToken, (req, res) => {
  try {
    const { from, to } = req.query;
    if (from && to) {
      db.prepare('DELETE FROM bet_signals WHERE game_date BETWEEN ? AND ?').run(from, to);
    } else {
      db.prepare('DELETE FROM bet_signals').run();
    }
    // Also reset model lines so rerun regenerates fresh signals
    if (from && to) {
      db.prepare("UPDATE game_log SET model_away_ml=NULL,model_home_ml=NULL,model_total=NULL WHERE game_date BETWEEN ? AND ?").run(from, to);
    } else {
      db.prepare("UPDATE game_log SET model_away_ml=NULL,model_home_ml=NULL,model_total=NULL").run();
    }
    res.json({ success: true, message: 'All backtest signals wiped' });
  } catch(err) { res.status(500).json({ error: err.message }); }
});

// Diagnostic: last ~10 pitcher_game_log outings for each requested
// mlb_id, with the PR A columns surfaced. Use to spot-check that the
// backfill landed innings_pitched / batters_faced / was_starter /
// outing_type cleanly.
//   GET /api/debug/pitcher-usage?ids=669947,607259&limit=10
// Returns { <mlb_id>: { count, rows: [...] }, … }.
router.get('/debug/pitcher-usage', (req, res) => {
  try {
    const idsRaw = (req.query.ids || '').toString();
    const ids = idsRaw.split(',').map(s => parseInt(s.trim(), 10)).filter(n => Number.isInteger(n));
    if (!ids.length) {
      return res.status(400).json({ error: 'ids query param required (comma-separated mlb_ids)' });
    }
    const limit = Math.min(parseInt(req.query.limit, 10) || 10, 50);
    const stmt = db.prepare(
      "SELECT game_date, team, pitcher_name, pitcher_mlb_id, pitches_thrown, " +
      "       innings_pitched, batters_faced, was_starter, outing_type " +
      "FROM pitcher_game_log " +
      "WHERE pitcher_mlb_id = ? " +
      "ORDER BY game_date DESC LIMIT ?"
    );
    const out = {};
    for (const id of ids) {
      const rows = stmt.all(id, limit);
      out[id] = { count: rows.length, rows };
    }
    res.json(out);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

router.get('/debug/woba-keys', (req, res) => {
  const q2 = req.query.q || '';
  const idx = getWobaIndex();
  const keys = {};
  for (const [dataKey, players] of Object.entries(idx)) {
    keys[dataKey] = Object.keys(players).filter(k => !q2 || k.includes(q2.toLowerCase())).slice(0,20);
  }
  res.json(keys);
});

// Substring lookup against the pit_proj_ip table — used to verify that
// a bookmarklet upload landed correctly and that a given pitcher's name
// matches the way upstream lookups (q.getPitcherProjIP, the lineup-job
// upsert) will see it. Returns up to 5 matches sorted by season IP.
router.get('/debug/pitcher-proj-ip-lookup', (req, res) => {
  const name = req.query.name || '';
  if (!name) return res.status(400).json({ error: 'name required' });
  const matches = db.prepare(
    "SELECT player_name, player_name_norm, team, ip_per_start, season_ip, season_gs, is_override, uploaded_at " +
    "FROM pit_proj_ip " +
    "WHERE LOWER(player_name) LIKE LOWER(?) OR LOWER(player_name_norm) LIKE LOWER(?) " +
    "ORDER BY season_ip DESC NULLS LAST LIMIT 5"
  ).all('%' + name + '%', '%' + name + '%');
  const total = db.prepare("SELECT COUNT(*) AS n FROM pit_proj_ip").get();
  res.json({ matches, total_rows: total.n });
});

// Debug: exercises the F4 SP IP-per-start forecast (services/model.js
// forecastSpIP). No model-line impact — read-only diagnostic that lets
// you spot-check forecasts before they're wired into the model.
//
// Usage:
//   GET /api/debug/sp-ip-forecast?name=skenes&date=2026-05-07
//   GET /api/debug/sp-ip-forecast?mlb_id=694973&date=2026-05-07
//
// date defaults to today (America/Los_Angeles). One of name or mlb_id
// is required. Substring-matches on pitcher_name; if multiple distinct
// mlb_ids match, returns a 409 listing them so the caller can pick.
//
// Response shape:
//   {
//     meta: { name, mlb_id, game_date, ... },
//     forecast: { forecast, components, source },   // from forecastSpIP
//     settings_used: { ... },                       // the tunables that fed the forecast
//     recent_starts: [ {date, ip, pitches, is_anomaly}, ... ]  // exact priors the function saw
//   }
//
// recent_starts is the killer field for debugging — if a forecast looks
// off, you can see exactly which starts went in (and which were filtered
// as anomalies). No need to query pitcher_game_log separately.
router.get('/debug/sp-ip-forecast', (req, res) => {
  try {
    const nameQ = (req.query.name || '').toString().trim();
    const idQ   = (req.query.mlb_id || '').toString().trim();
    const date  = (req.query.date || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' })).toString();
    if (!nameQ && !idQ) {
      return res.status(400).json({ error: 'name or mlb_id required' });
    }

    let mlbId = null;
    let resolvedName = null;
    if (idQ) {
      mlbId = parseInt(idQ, 10);
      if (!Number.isInteger(mlbId)) {
        return res.status(400).json({ error: 'mlb_id must be an integer' });
      }
      // Resolve canonical name from the most recent appearance.
      const row = db.prepare(
        "SELECT pitcher_name FROM pitcher_game_log " +
        "WHERE pitcher_mlb_id = ? ORDER BY game_date DESC LIMIT 1"
      ).get(mlbId);
      resolvedName = row ? row.pitcher_name : null;
    } else {
      // Substring match on pitcher_name. Group distinct mlb_ids; if more
      // than one matches, return them all for disambiguation.
      const matches = db.prepare(
        "SELECT pitcher_mlb_id, pitcher_name, MAX(game_date) AS last_seen, COUNT(*) AS appearances " +
        "FROM pitcher_game_log " +
        "WHERE pitcher_name LIKE ? COLLATE NOCASE " +
        "  AND pitcher_mlb_id IS NOT NULL " +
        "GROUP BY pitcher_mlb_id " +
        "ORDER BY last_seen DESC LIMIT 10"
      ).all('%' + nameQ + '%');
      if (matches.length === 0) {
        return res.status(404).json({ error: 'no pitcher matches that name in pitcher_game_log', name: nameQ });
      }
      if (matches.length > 1) {
        return res.status(409).json({
          error: 'multiple pitchers match; pass mlb_id to disambiguate',
          name: nameQ,
          matches,
        });
      }
      mlbId = matches[0].pitcher_mlb_id;
      resolvedName = matches[0].pitcher_name;
    }

    const settings = getSettings();
    const index = buildSpStartIndex(db, settings);
    if (index.buildError) {
      return res.status(500).json({ error: 'index build failed', detail: index.buildError });
    }

    const forecast = forecastSpIP({
      index,
      pitcherMlbId: mlbId,
      gameDate: date,
      settings,
    });

    // Pull the same starts the forecast saw: priors strictly before
    // game_date, oldest to newest. Anomaly flag included so the user can
    // see which were excluded from the EWMA.
    const priorsAll = index.byPitcher[mlbId] || [];
    const priorsBefore = priorsAll.filter(p => p.game_date < date);
    const recent_starts = priorsBefore.slice(-15); // last 15 for context (forecast uses last 10 clean)

    res.json({
      meta: {
        name: resolvedName,
        mlb_id: mlbId,
        game_date: date,
        total_starts_in_history: priorsAll.length,
        priors_before_date: priorsBefore.length,
      },
      forecast,
      settings_used: {
        FORECAST_TRAILING_N: settings.FORECAST_TRAILING_N,
        FORECAST_DECAY_LAMBDA: settings.FORECAST_DECAY_LAMBDA,
        FORECAST_SHRINKAGE_K: settings.FORECAST_SHRINKAGE_K,
        FORECAST_LEAGUE_WINDOW_DAYS: settings.FORECAST_LEAGUE_WINDOW_DAYS,
        FORECAST_ANOMALY_PITCH_THRESHOLD: settings.FORECAST_ANOMALY_PITCH_THRESHOLD,
        FORECAST_ANOMALY_IP_THRESHOLD: settings.FORECAST_ANOMALY_IP_THRESHOLD,
        FORECAST_FALLBACK_IP: settings.FORECAST_FALLBACK_IP,
      },
      recent_starts,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ BET LINE TRACKING ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
// Delete all signals for a date where the underlying game has no market
// odds at all (no moneyline, no total). market_* columns live on game_log,
// not bet_signals — the EXISTS subquery joins through. Locked bets (bet_line
// set) are preserved as a safety net, since a locked bet implies someone
// staked against a known line at some point.
router.post('/signals/delete-no-odds', requireAdminToken, (req, res) => {
  try {
    const game_date = req.body && req.body.game_date;
    if (!game_date) return res.status(400).json({ error: 'game_date required' });
    const info = db.prepare(
      "DELETE FROM bet_signals " +
      "WHERE game_date = ? " +
      "  AND (bet_line IS NULL OR bet_line = 0) " +
      "  AND EXISTS (" +
      "    SELECT 1 FROM game_log gl " +
      "    WHERE gl.game_date = bet_signals.game_date AND gl.game_id = bet_signals.game_id" +
      "      AND gl.market_away_ml IS NULL " +
      "      AND gl.market_home_ml IS NULL " +
      "      AND gl.market_total   IS NULL" +
      "  )"
    ).run(game_date);
    res.json({ success: true, deleted: info.changes, game_date: game_date });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Dedup bet_signals: for every (game_date, game_id, signal_type, signal_side)
// tuple with more than one row, keep only the MAX(id) — the most recent
// insert, since id is AUTOINCREMENT. Locked bets (bet_line set) are never
// deleted, even if they aren't the most-recent row for their natural key —
// manual overrides survive processGameSignals regenerations.
router.post('/signals/dedup', requireAdminToken, (req, res) => {
  try {
    const before = db.prepare('SELECT COUNT(*) AS n FROM bet_signals').get().n;
    const info = db.prepare(
      "DELETE FROM bet_signals " +
      "WHERE id NOT IN (" +
      "  SELECT MAX(id) FROM bet_signals " +
      "  GROUP BY game_date, game_id, signal_type, signal_side" +
      ") " +
      "AND (bet_line IS NULL OR bet_line = 0)"
    ).run();
    const after = db.prepare('SELECT COUNT(*) AS n FROM bet_signals').get().n;
    res.json({ success: true, deleted: info.changes, rows_before: before, rows_after: after });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Lock your actual bet line for a signal
router.post('/signals/recalc', requireAdminToken, (req, res) => {
  try {
    // Recalculate pnl for all resolved signals using to-win-$100 logic.
    // For ML: use bet_line (manual) else market_line as the American odds.
    // For Total: bet_line/closing_line/market_line are the line NUMBER (e.g.
    // 8.5), not the juice — so pull over_price/under_price from game_log
    // and fall back to -110. Without this join, totals pnl is computed from
    // the total line as if it were an American odds price (very wrong).
    const sigs = db.prepare(
      "SELECT bs.*, gl.over_price AS gl_over_price, gl.under_price AS gl_under_price " +
      "FROM bet_signals bs " +
      "LEFT JOIN game_log gl ON gl.id = bs.game_log_id " +
      "WHERE bs.outcome IN ('win','loss')"
    ).all();
    let updated = 0;
    const upd = db.prepare(`UPDATE bet_signals SET pnl=? WHERE id=?`);
    for (const sig of sigs) {
      let pnl;
      if (sig.signal_type === 'ML') {
        const ml = parseFloat(sig.bet_line || sig.market_line);
        if (isNaN(ml) || ml === 0) continue;
        const stake = ml > 0 ? parseFloat((10000/ml).toFixed(2)) : Math.abs(ml);
        pnl = sig.outcome === 'win' ? 100 : parseFloat((-stake).toFixed(2));
      } else {
        // Total — price is on game_log, not on the signal. Side (over/under)
        // picks which price applies; default -110 when neither is known.
        const isOver = sig.signal_side === 'over';
        const priceRaw = isOver ? sig.gl_over_price : sig.gl_under_price;
        const price = parseFloat(priceRaw);
        const p = (!isNaN(price) && price !== 0) ? price : -110;
        const stake = p > 0 ? parseFloat((10000/p).toFixed(2)) : Math.abs(p);
        pnl = sig.outcome === 'win' ? 100 : parseFloat((-stake).toFixed(2));
      }
      upd.run(parseFloat(pnl.toFixed(2)), sig.id);
      updated++;
    }
    res.json({success:true, updated});
  } catch(e) { res.status(500).json({error:e.message}); }
});

router.post('/signals/manual', requireAdminToken, (req, res) => {
  try {
    // Hoisted above the recalc branch, which now uses it too. As a
    // `const` it is in the temporal dead zone until its declaration,
    // so leaving it further down made the recalc path throw
    // ReferenceError at runtime while parsing cleanly.
    const { calcPnl } = require('../services/model');
    // If recalc:true, recalculate all resolved signal P&L with to-win-100 math
    if (req.body.recalc) {
      // ONE GRADING IMPLEMENTATION, NOT TWO. (2026-09-23)
      //
      // This branch re-derived P&L by hand and, for Totals, deliberately
      // ignored the struck price: "bet_line/closing_line for totals store
      // the line NUMBER, which is not the juice. Default to -110." True
      // about bet_line, and it skipped bet_price -- which DOES hold the
      // juice and has since 2026-08-23. So pressing recalc rewrote every
      // graded Total at the market price and silently undid
      // regrade-stale-totals-pnl's work.
      //
      // It now calls calcPnl, the same function live grading uses, so the
      // two cannot drift again. Scores and market_total are joined in for
      // that reason.
      const sigs = db.prepare(
        "SELECT bs.*, gl.over_price AS gl_over_price, gl.under_price AS gl_under_price, " +
        "       gl.away_score AS gl_away_score, gl.home_score AS gl_home_score, " +
        "       gl.market_total AS gl_market_total " +
        "FROM bet_signals bs " +
        "LEFT JOIN game_log gl ON gl.id = bs.game_log_id " +
        "WHERE bs.outcome IN ('win','loss')"
      ).all();
      let updated = 0, skipped = 0, flipped = [];
      const upd = db.prepare("UPDATE bet_signals SET pnl=? WHERE id=?");
      for (const sig of sigs) {
        if (sig.gl_away_score == null || sig.gl_home_score == null) { skipped++; continue; }
        const r = calcPnl({
          type: sig.signal_type, side: sig.signal_side,
          marketLine: sig.market_line, bet_line: sig.bet_line, bet_price: sig.bet_price,
          overPrice: sig.gl_over_price, underPrice: sig.gl_under_price,
        }, sig.gl_away_score, sig.gl_home_score, sig.gl_market_total);
        // recalc is a P&L tool. A row whose OUTCOME would move is a
        // different problem -- the line on file disagrees with the one it
        // was graded at -- and gets reported, never silently rewritten.
        if (r.outcome !== sig.outcome) { flipped.push(sig.id); skipped++; continue; }
        const pnl = Number(r.pnl);
        if (!Number.isFinite(pnl)) { skipped++; continue; }
        upd.run(parseFloat(pnl.toFixed(2)), sig.id);
        updated++;
      }
      return res.json({success:true, recalculated:updated, skipped,
        outcome_would_change: flipped});
    }
    const { game_date, game_id, signal_type, signal_side, market_line, bet_line, bet_price } = req.body;
    if (!game_date||!game_id||!signal_type||!signal_side||market_line==null)
      return res.status(400).json({error:'Missing required fields'});
    const gl = q.getGameById.get(game_date, game_id);
    if (!gl) return res.status(404).json({error:'Game not found: '+game_date+'/'+game_id});
    // Direction-only category (feat/continuous-edge-score).
    // Pre-cutover manual posts built compound categories like
    // '2star-dog' from a signal_label request field; that field is
    // deprecated. signal_label is stored as NULL for all new rows.
    const category = signal_type === 'ML'
      ? (Number(market_line) < 0 ? 'fav' : 'dog')
      : signal_side;
    // model line from current DB
    const model_line = signal_type==='ML'
      ? (signal_side==='away' ? gl.model_away_ml : gl.model_home_ml)
      : gl.model_total;
    // Raw probability-point edge (4-decimal float). Was an integer
    // edge%-times-100 pre-cutover; the column is in pp for both ML
    // and Total post-cutover. See bet_signals.edge_pct comment in
    // db/schema.js.
    function iP(ml){ml=Number(ml);return ml<0?Math.abs(ml)/(Math.abs(ml)+100):100/(ml+100);}
    const edge_pct = model_line
      ? parseFloat(Math.abs(iP(Number(market_line)) - iP(Number(model_line))).toFixed(4))
      : null;
    // outcome if already scored
    let outcome='pending', pnl=0;
    if (gl.away_score!=null){
      const r=calcPnl({
        type:signal_type, side:signal_side,
        marketLine:Number(market_line),
        bet_line: bet_line != null ? Number(bet_line) : null,
        // bet_price too (2026-09-23) -- without it a manually logged
        // Total was graded at the market's juice, not the operator's.
        bet_price: bet_price != null ? Number(bet_price) : null,
        overPrice: gl.over_price, underPrice: gl.under_price,
      }, gl.away_score, gl.home_score, gl.market_total);
      outcome=r.outcome; pnl=r.pnl;
    }
    // Cohort must match the epoch the game_date falls in — hardcoded 'v3'
    // was a stale copy from the v3 era and made every manually-logged bet
    // invisible under later default cohort filters. See
    // docs/locked-bet-visibility-fix-2026-07-06.md.
    const cohort = cohortForGameDate(game_date);
    // ON CONFLICT clause (feat/upsert-signal-refresh, 2026-07-08). Manual
    // logs no longer explode against the new UNIQUE (game_date, game_id,
    // signal_type, signal_side) index — if a row already exists (e.g. the
    // signal fired earlier and the operator is manually recording the
    // fill), UPDATE the lock/pnl/outcome fields onto it. bet_line and
    // bet_locked_at ALWAYS overwrite from the manual log; edge_pct/
    // model_line/market_line only overwrite when the manual log carries
    // fresher/explicit values (assumed here — manual log is authoritative
    // for a locked bet). is_active=1 so the row surfaces on Games tab
    // even if the auto-refresh had deactivated it.
    const info = db.prepare(`INSERT INTO bet_signals
      (game_log_id,game_date,game_id,signal_type,signal_side,signal_label,category,
       market_line,model_line,edge_pct,outcome,pnl,bet_line,cohort,bet_locked_at,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'),datetime('now'))
      ON CONFLICT(game_date, game_id, signal_type, signal_side) DO UPDATE SET
        market_line   = excluded.market_line,
        model_line    = excluded.model_line,
        edge_pct      = excluded.edge_pct,
        category      = excluded.category,
        outcome       = excluded.outcome,
        pnl           = excluded.pnl,
        bet_line      = excluded.bet_line,
        bet_locked_at = datetime('now'),
        is_active     = 1,
        notes         = NULL,
        updated_at    = datetime('now')`)
      .run(gl.id,game_date,game_id,signal_type,signal_side,null,category,
           Number(market_line),model_line,edge_pct,outcome,pnl,
           bet_line!=null?Number(bet_line):null,cohort);
    // On INSERT: info.lastInsertRowid is the new row's rowid. On the
    // ON CONFLICT DO UPDATE path: lastInsertRowid is meaningless (0 or
    // stale). Resolve the row id via the unique tuple in both cases so
    // audit + response stay consistent.
    const resolvedRow = db.prepare(
      'SELECT id FROM bet_signals WHERE game_date=? AND game_id=? AND signal_type=? AND signal_side=?'
    ).get(game_date, game_id, signal_type, signal_side);
    const rowId = resolvedRow ? resolvedRow.id : info.lastInsertRowid;
    try {
      q.insertBetSignalAudit({
        signal_id: rowId,
        game_date,
        game_id,
        signal_type,
        signal_side,
        action: 'manual_log',
        bet_line: bet_line != null ? Number(bet_line) : null,
        closing_line: null,
        clv: null,
        source: 'api_signals_post',
        detail: 'category=' + category + (bet_price != null ? ', bet_price=' + bet_price : ''),
      });
    } catch(e) { /* audit failure must not block insert */ }
    res.json({success:true,id:rowId,outcome,pnl,category});
  } catch(e){res.status(500).json({error:e.message});}
});

router.post('/signals/:id/bet-line', requireAdminToken, (req, res) => {
  try {
    const { id } = req.params;
    const { bet_line, bet_price } = req.body;
    if (bet_line == null) return res.status(400).json({error:'bet_line required'});
    // Recalculate CLV if closing_line already exists
    const sig = db.prepare('SELECT * FROM bet_signals WHERE id=?').get(id);
    if (!sig) return res.status(404).json({error:'Signal not found'});
    // CLV in implied-prob percentage points; ML only — Total signals stay clv=NULL.
    // EXTENDED 2026-08-23 for totals. On ML the line IS the price, so this is
    // unchanged. On a Total the CLV is bet_price vs closing_price: the price is
    // the primary term because it moves in 97.4% of games against 39.9% for the
    // line. The bet_price being written in THIS request is spliced in, so logging
    // a bet against an already-captured close yields CLV immediately rather than
    // on some later pass.
    const _sigForClv = Object.assign({}, sig, { bet_line: bet_line });
    if (sig.signal_type === 'Total' && bet_price != null && bet_price !== '') {
      _sigForClv.bet_price = Number(bet_price);
    }
    const { clv } = clvForSignal(sig.signal_type, _sigForClv, sig.closing_line, sig.closing_price);
    // bet_price is the totals juice. Only meaningful on Total rows -- on ML
    // the line IS the price and bet_line already holds it, so accepting one
    // here would create a second, conflicting source of truth.
    const price = (sig.signal_type === 'Total' && bet_price != null && bet_price !== '')
      ? Number(bet_price) : null;
    if (price != null) {
      db.prepare("UPDATE bet_signals SET bet_line=?, bet_price=?, bet_locked_at=datetime('now'), clv=? WHERE id=?")
        .run(bet_line, price, clv, id);
    } else {
      db.prepare("UPDATE bet_signals SET bet_line=?, bet_locked_at=datetime('now'), clv=? WHERE id=?")
        .run(bet_line, clv, id);
    }
    try {
      const ua = (req.headers && req.headers['user-agent']) || '';
      q.insertBetSignalAudit({
        signal_id: Number(id),
        game_date: sig.game_date,
        game_id: sig.game_id,
        signal_type: sig.signal_type,
        signal_side: sig.signal_side,
        action: 'lock',
        bet_line: bet_line,
        closing_line: sig.closing_line,
        clv: clv,
        source: 'ui_lock_button',
        detail: 'bet_line=' + bet_line + (price != null ? ' bet_price=' + price : '') + ' | UA=' + ua,
      });
    } catch(e) { /* audit failure must not block lock */ }
    res.json({success:true, id, bet_line, bet_price: price, clv});
  } catch(err) { res.status(500).json({error:err.message}); }
});

// Fetch a single signal — used by the UI lock flow to verify the write persisted.
router.get('/signals/:id', (req, res) => {
  try {
    const { id } = req.params;
    const sig = db.prepare('SELECT * FROM bet_signals WHERE id=?').get(id);
    if (!sig) return res.status(404).json({error:'Signal not found'});
    res.json(sig);
  } catch(err) { res.status(500).json({error:err.message}); }
});

// Audit trail: every lock/unlock/auto_delete/auto_deactivate/set_closing_line/manual_log
// event written by the lifecycle paths in jobs.js + routes/api.js.
router.get('/audit/bet-signals/:date', (req, res) => {
  try {
    const rows = db.prepare(
      'SELECT * FROM bet_signal_audit WHERE game_date=? ORDER BY created_at ASC, id ASC'
    ).all(req.params.date);
    res.json({date: req.params.date, count: rows.length, rows});
  } catch(err) { res.status(500).json({error:err.message}); }
});

router.get('/audit/by-game/:date/:game_id', (req, res) => {
  try {
    const rows = db.prepare(
      'SELECT * FROM bet_signal_audit WHERE game_date=? AND game_id=? ORDER BY created_at ASC, id ASC'
    ).all(req.params.date, req.params.game_id);
    res.json({date: req.params.date, game_id: req.params.game_id, count: rows.length, rows});
  } catch(err) { res.status(500).json({error:err.message}); }
});

// Set closing line for a signal (called when odds lock fires)
router.post('/signals/:id/closing-line', requireAdminToken, (req, res) => {
  try {
    const { id } = req.params;
    const { closing_line } = req.body;
    if (closing_line == null) return res.status(400).json({error:'closing_line required'});
    const sig = db.prepare('SELECT * FROM bet_signals WHERE id=?').get(id);
    if (!sig) return res.status(404).json({error:'Signal not found'});
    // Recalculate CLV if bet_line exists (ML only ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ not meaningful for totals)
    // CLV in implied-prob percentage points; ML only — Total signals stay clv=NULL.
    // Totals handled since 2026-08-23. closing_price is optional in the body;
    // when absent on a Total the CLV stays null rather than being derived from
    // the line alone, which would be quietly wrong rather than honestly absent.
    const _cp = (req.body.closing_price != null && req.body.closing_price !== '')
      ? Number(req.body.closing_price) : null;
    const { clv, lineMove } = clvForSignal(sig.signal_type, sig, closing_line,
      _cp != null ? _cp : sig.closing_price);
    // A close entered by hand is not classified (closing_quality NULL, #525):
    // nothing confirms it was the last pre-start price.
    db.prepare("UPDATE bet_signals SET closing_line=?, closing_price=COALESCE(?, closing_price), clv=?, closing_quality=NULL WHERE id=?")
      .run(closing_line, _cp, clv, id);
    res.json({success:true, id, closing_line, closing_price: _cp, clv, line_move: lineMove});
  } catch(err) { res.status(500).json({error:err.message}); }
});

// Bulk-set closing lines when odds lock fires (called from jobs.js)
router.post('/signals/closing-lines', requireAdminToken, (req, res) => {
  try {
    const { game_date, game_id, closing_line } = req.body;
    // ML filter removed 2026-08-23. Totals take their closing quantities from
    // the body; without them only ML rows update, so an existing caller that
    // posts just closing_line behaves exactly as before.
    const sigs = db.prepare("SELECT * FROM bet_signals WHERE game_date=? AND game_id=? AND closing_line IS NULL").all(game_date, game_id);
    let updated = 0;
    const { closing_total, closing_over_price, closing_under_price } = req.body;
    for (const sig of sigs) {
      const isTot = String(sig.signal_type).toLowerCase() === 'total';
      const line = isTot ? closing_total : closing_line;
      if (line == null) continue;
      const raw = isTot
        ? (String(sig.signal_side).toLowerCase() === 'over' ? closing_over_price : closing_under_price)
        : null;
      const cp = (raw != null && raw !== '') ? Number(raw) : null;
      const { clv } = clvForSignal(sig.signal_type, sig, line, cp);
      // Posted values, not a confirmed pre-start row: not classified (#525).
      db.prepare("UPDATE bet_signals SET closing_line=?, closing_price=?, clv=?, closing_quality=NULL WHERE id=?")
        .run(line, cp, clv, sig.id);
      updated++;
    }
    res.json({success:true, updated});
  } catch(err) { res.status(500).json({error:err.message}); }
});

// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ LOOKUP DEBUG ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
router.get('/debug/lookup', (req, res) => {
  try {
    const name = req.query.name || 'S. Woods Richardson';
    const team = req.query.team || 'MIN';
    const { normName, getPitcherWoba } = require('../services/model');
    const wobaIdx = getWobaIndex();
    // Check what's in the index for this name
    const k = normName(name);
    const kTeam = k + ' ' + team.toLowerCase();
    const pitLhb = wobaIdx['pit-proj-lhb'] || {};
    const directHit = pitLhb[k];
    const teamHit = pitLhb[kTeam];
    // Run actual getPitcherWoba
    const { runModel } = require('../services/model');
    const result = getPitcherWoba(wobaIdx, name, 'R', team, 0.7, 0.3);
    // Also run full model for min-tor
    const gameRow = q.getGameById.get('2026-04-10', 'min-tor');
    let modelResult = null;
    if (gameRow) {
      const settings = getSettings();
      const gameObj = {...gameRow,
        awayLineup: gameRow.away_lineup_json ? JSON.parse(gameRow.away_lineup_json) : [],
        homeLineup: gameRow.home_lineup_json ? JSON.parse(gameRow.home_lineup_json) : [],
      };
      try { modelResult = runModel(gameObj, wobaIdx, settings); } catch(e) { modelResult = {error:e.message}; }
    }
    // Count keys in index
    const allKeys = Object.keys(pitLhb).filter(k2=>k2.includes(k.split(' ').pop()));
    res.json({name, k, kTeam, directHit:!!directHit, teamHit:!!teamHit,
      matchingKeys:allKeys.slice(0,10), result, modelResult});
  } catch(err) { res.status(500).json({error:err.message, stack:err.stack?.split('\n').slice(0,5)}); }
});

// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ SCORE DEBUG ENDPOINT ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
router.get('/debug/scores', async (req, res) => {
  try {
    const date = req.query.date || '2026-04-08';
    const [year,month,day] = date.split('-');
    const fetch2 = require('node-fetch');
    const url = 'https://www.baseball-reference.com/boxes/index.fcgi?month='+parseInt(month)+'&day='+parseInt(day)+'&year='+year;
    const resp = await fetch2(url, {headers:{'User-Agent':'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0.0.0 Safari/537.36','Accept':'text/html'}});
    const html = await resp.text();
    const status = resp.status;
    // Check if Final appears in text
    const hasFinal = html.includes('Final');
    const finalCount = (html.match(/Final/g)||[]).length;
    // Try to find team names
    const hasPadres = html.includes('San Diego Padres');
    // Get a 500 char snippet around first Final
    const finalIdx = html.indexOf('Final');
    const snippet = finalIdx > 0 ? html.substring(finalIdx-100, finalIdx+200) : 'Final not found';
    res.json({date, status, hasFinal, finalCount, hasPadres, textLength:html.length, snippet});
  } catch(err) { res.status(500).json({error:err.message}); }
});

// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ KALSHI TEST ENDPOINT (sandbox/debug) ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ

// Manual weather pull for a date
router.post('/jobs/weather', requireAdminToken, async (req, res) => {
  try {
    const { runWeatherJob } = require('../services/jobs');
    const dateStr = req.body.date || new Date().toLocaleDateString('en-CA',{timeZone:'America/New_York'});
    const result = await runWeatherJob(dateStr);
    res.json(result);
  } catch(e) { res.status(500).json({error:e.message}); }
});

// ===== DELETE GAME =====
// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ WOBA LOOKUP FOR MATCHUP TAB ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ

// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ PATCH GAME LINEUP / SP ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ PATCH GAME ODDS (safe update ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ only touches columns provided) ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ BACKTEST RESET ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
// Unlock all odds for a date

// Update wind data for a game and rerun model
// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ BET LINE TRACKING ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
// Lock your actual bet line for a signal
// Set closing line for a signal (called when odds lock fires)
// Bulk-set closing lines when odds lock fires (called from jobs.js)
// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ LOOKUP DEBUG ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ SCORE DEBUG ENDPOINT ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ KALSHI TEST ENDPOINT (removed debug endpoint) ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ

// Team abbr ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ FanGraphs depth chart slug
const FG_SLUGS = {
  ari:'diamondbacks',phi:'phillies',mia:'marlins',det:'tigers',pit:'pirates',chc:'cubs',
  min:'twins',tor:'blue-jays',ath:'athletics',nym:'mets',cws:'white-sox',kc:'royals',
  laa:'angels',cin:'reds',nyy:'yankees',tb:'rays',was:'nationals',mil:'brewers',
  bos:'red-sox',stl:'cardinals',cle:'guardians',atl:'braves',sf:'giants',bal:'orioles',
  col:'rockies',sd:'padres',tex:'rangers',lad:'dodgers',hou:'astros',sea:'mariners'
};

router.get('/debug/bullpen', (req, res) => {
  try {
    const team = (req.query.team||'').toUpperCase();
    const sp   = req.query.sp||'';
    const hand = req.query.hand||'rhb';
    if (!team) return res.json({ error: 'team required' });
    // SHARED NORMALIZER. (2026-09-18) This was a local copy that SHADOWED
    // the module-level normName imported at the top of this file, and it
    // lacked the NORM_TRANSLIT fold -- "Bjørn" normalized to "bjrn" here
    // and "bjorn" in every production lookup, so this endpoint would have
    // reported a missing act match for a pitcher the model matches fine.
    // An alias rather than a rename so the ~20 call sites below are
    // untouched; the implementation is now the one in utils/names.
    const norm = normName;
    const projRows = db.prepare("SELECT player_name,woba,sample_size,fg_player_id,mlbam_id FROM woba_data WHERE data_key=? AND player_name LIKE ?").all('pit-proj-'+hand,'% '+team);
    const actRows  = db.prepare("SELECT player_name,woba,sample_size,fg_player_id,mlbam_id FROM woba_data WHERE data_key=?").all('pit-act-'+hand);
    // Apply pitcher_woba_override entries to projRows. The raw SQL above
    // bypasses getWobaIndex(), so manually overlay overrides here so the
    // bullpen report reflects the same projections the model uses.
    try {
      const idxForOverride = getWobaIndex();
      const overrideKey = 'pit-proj-' + hand;
      const overrideSection = idxForOverride[overrideKey] || {};
      for (const r of projRows) {
        // Normalize like the index key — getWobaIndex stores under normName
        const nameNorm = norm(r.player_name);
        const entry = overrideSection[nameNorm];
        if (entry && entry.sample === 600) {
          // sample=600 is the override marker (see services/jobs.js getWobaIndex)
          r.woba = entry.woba;
          r.sample_size = entry.sample;
        }
      }
    } catch (e) {
      console.warn('[bullpen-report] override overlay failed (non-fatal): ' + e.message);
    }
    // By id first, as the pricing pool does (#473): a twin stored as
    // "Name #m<id> TEAM" is shown under its plain name with its OWN actuals.
    const { idOf: _idOf, stripIdMark: _stripMark, hasIdMark: _hasMark } = require('../utils/player-identity');
    const actIdx={}, actById={};
    for(const r of actRows){ const i=_idOf(r); if(i&&!actById[i]) actById[i]=r; if(!_hasMark(r.player_name)) actIdx[norm(r.player_name)]=r; }
    const sets=getSettings(); const WP=weightOr(sets.W_PROJ,0.65), WA=weightOr(sets.W_ACT,0.35);
    const starterLast=sp?norm(sp).split(' ').pop():'';
    const pitchers=projRows.map(proj=>{
      const nameClean=_stripMark(proj.player_name).replace(/ [A-Z]{2,3}$/,'');
      const pNorm=norm(nameClean); const lastName=pNorm.split(' ').pop();
      const isStarter=!!starterLast&&pNorm.includes(starterLast);
      // SHARED fuzzyLookup, not a fourth staging copy. (2026-09-18)
      //
      // What stood here re-implemented stages 1-5 and 7 of
      // utils/names fuzzyLookup, inline and minified, and was MISSING
      // stage 6 compound-surname fallback and stage 6.5 (full-name
      // lookup against an abbrev-form index). Verified identical on
      // 7,581 proj rows across both hands and all 30 teams before the
      // swap -- 0 gained, 0 lost, 0 different -- so this endpoint
      // reports what it reported yesterday, minus the drift surface.
      // Re-run: node scripts/test-normalizer-single-source.js
      const fuzzyLookupAct = (name, teamHint) => fuzzyLookup(actIdx, name, teamHint);
      const _pi=_idOf(proj); let actMatch = _pi ? (actById[_pi]||null) : null;
      if (!actMatch) { const _n = fuzzyLookupAct(pNorm, team); actMatch = (_n && _pi && _idOf(_n) && _idOf(_n) !== _pi) ? null : _n; }      const blended=actMatch?WP*proj.woba+WA*actMatch.woba:proj.woba;
      return{name:nameClean,role:isStarter?'SP':'RP',proj_woba:+proj.woba.toFixed(4),proj_sample:+proj.sample_size.toFixed(1),act_woba:actMatch?+actMatch.woba.toFixed(4):null,act_sample:actMatch?+actMatch.sample_size:null,act_match:actMatch?norm(actMatch.player_name||''):null,blended_woba:+blended.toFixed(4),calc:actMatch?WP+'ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ'+proj.woba.toFixed(4)+' + '+WA+'ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ'+actMatch.woba.toFixed(4)+' = '+blended.toFixed(4):'proj only (no act match) = '+proj.woba.toFixed(4)};
    });
    // Load active roster ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ prefer RP-tagged pitchers from team_rosters
    const rosterRows = db.prepare("SELECT player_name,role FROM team_rosters WHERE team=?").all(team);
    const activeRPs = new Set(rosterRows.filter(r=>r.role==='RP').map(r=>norm(r.player_name)));
    const hasRoster = activeRPs.size > 0;
    // Tag each pitcher with roster role
    // EXACT NAME ONLY, matching q.getBullpenWoba. (2026-08-30)
    //
    // This was the third copy of the surname-only identity match. It read:
    //   activeRPs.has(norm(p.name)) || [...activeRPs].some(n=>n.endsWith(' '+last))
    // and tagged any same-surname projection row as role 'RP', which put
    // non-roster players into this endpoint's displayed pool.
    //
    // The role lookup underneath had the same flaw and is now exact too, so a
    // player who is genuinely absent reads 'not_on_roster' instead of
    // borrowing a namesake's role.
    pitchers.forEach(p => {
      if (hasRoster) {
        const pn = norm(p.name);
        const inRoster = activeRPs.has(pn);
        p.role = inRoster
          ? 'RP'
          : (rosterRows.find(r => norm(r.player_name) === pn)?.role || 'not_on_roster');
      }
    });
    const pool=pitchers.filter(p=>p.role==='RP'&&p.proj_sample>=5);
    const use=pool.length>=3?pool:pitchers.filter(p=>p.role==='RP').slice(0,8);
    const tw=use.reduce((s,p)=>s+p.proj_sample,0);
    const bpW=tw>0?+(use.reduce((s,p)=>s+p.blended_woba*p.proj_sample,0)/tw).toFixed(4):null;
    res.json({team,hand,sp,W_PROJ:WP,W_ACT:WA,total_pitchers:projRows.length,pitchers,bullpen_woba:bpW,pool_size:use.length,pool_pitchers:use.map(p=>p.name)});
  } catch(e){res.status(500).json({error:e.message,stack:e.stack});}
});


// ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ MODEL COMPARISON: old params vs new params ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ
// GET /api/model-compare?from=2026-04-09&to=2026-04-12
// Re-simulates model totals/signals under configurable old vs new parameters
// and shows which signals would fire/disappear and record impact
router.get('/model-compare', (req, res) => {
  try {
    const from = req.query.from || new Date().toISOString().slice(0,10);
    const to   = req.query.to   || from;

    // Old params (baseline ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ what was hardcoded before today's changes)
    const OLD_PF  = { ATH:0.96, KC:0.97 }; // all others unchanged
    const oldTempAdj = t => t == null ? 0 :
      (t < 55 ? -0.5 : t < 70 ? 0 : t < 80 ? 0.3 : 0.6);

    // New params (today's changes)
    const NEW_PF  = { ATH:1.12, KC:1.00 };
    const newTempAdj = t => t == null ? 0 :
      Math.max(-1.3, Math.min(1.3, (t - 65) * 0.052));

    // Get resolved signals with game context
    const sigs = q.getSignalsInRange.all(from, to)
      .filter(s => s.outcome && s.outcome !== 'pending');

    const games = {};
    const gameRows = db.prepare(
      'SELECT * FROM game_log WHERE game_date >= ? AND game_date <= ?'
    ).all(from, to);
    gameRows.forEach(g => { games[g.game_date + '_' + g.game_id] = g; });

    // Continuous-edge audit (feat/continuous-edge-score). The legacy
    // tier-based comparator (totLabel/mlLabel from ml_/tot_*_edge
    // settings) was replaced with raw probability-point edges; the
    // audit now reports old vs new edge directly, and "flipped" means
    // the rounded 0.5pp score changed, not that a star-tier moved.
    function impliedP(price) {
      price = parseFloat(price);
      return price < 0 ? Math.abs(price)/(Math.abs(price)+100) : 100/(price+100);
    }
    function modelOverP(estTot, mkt) {
      return Math.min(Math.max(0.5 + (estTot - mkt) * 0.08, 0.20), 0.80);
    }
    function roundedScorePp(edge) {
      return Math.round(edge * 100 / 0.5) * 0.5; // 0.5pp precision, ties up
    }

    const results = [];
    let oldW=0, oldL=0, oldPnl=0;
    let newW=0, newL=0, newPnl=0;
    const flipped = [];

    sigs.forEach(s => {
      const gm = games[s.game_date + '_' + s.game_id];
      if (!gm || !gm.model_total) return;

      const roofClosed = gm.roof_status === 'closed';
      const temp = gm.temp_f;

      // Old/new temp adjustments
      const oldTA = roofClosed ? 0 : oldTempAdj(temp);
      const newTA = roofClosed ? 0 : newTempAdj(temp);
      const tempDelta = newTA - oldTA;

      // Old/new park factor impact on run base
      const homePFchange = gm.home_team === 'ATH' ? (NEW_PF.ATH - OLD_PF.ATH)
                         : gm.home_team === 'KC'  ? (NEW_PF.KC  - OLD_PF.KC)  : 0;
      const windAdj = (gm.wind_factor || 0) * 2.0;
      const estRunsBase = gm.model_total - windAdj - oldTA;
      const pfRunDelta = homePFchange !== 0
        ? estRunsBase * (homePFchange / (gm.park_factor || 1.0)) : 0;

      const oldEst = gm.model_total;
      const newEst = oldEst + pfRunDelta + tempDelta;
      // Calibration path: mirror services/model.js — use PRIMARY totals as
      // a group when all three are present (the user bets at the primary
      // venue, so EV must be measured against the primary's juice), else
      // fall back to xcheck. Never mix primary's line with xcheck's juice.
      const usePrimary = gm.market_total != null && gm.over_price != null && gm.under_price != null;
      const mkt    = usePrimary ? gm.market_total : gm.xcheck_total;
      const overP  = usePrimary ? gm.over_price   : (gm.xcheck_over_price  || -110);
      const underP = usePrimary ? gm.under_price  : (gm.xcheck_under_price || -110);
      const overImp  = impliedP(overP);
      const underImp = impliedP(underP);

      // Edge-based audit (feat/continuous-edge-score). Total signals
      // get a fresh edge under hypothetical new park/temp; ML signals
      // are treated as unchanged at these deltas. "oldEdge" comes
      // from the stored bet_signals.edge_pct so historical-cohort
      // comparisons work even when the stored row's units predate the
      // cutover (raw edge_pct is the source of truth either way).
      let oldEdge, newEdge;
      if (s.signal_type === 'Total') {
        oldEdge = s.signal_side === 'over'
          ? modelOverP(oldEst, mkt) - overImp
          : (1 - modelOverP(oldEst, mkt)) - underImp;
        newEdge = s.signal_side === 'over'
          ? modelOverP(newEst, mkt) - overImp
          : (1 - modelOverP(newEst, mkt)) - underImp;
      } else {
        oldEdge = s.edge_pct != null ? Number(s.edge_pct) : 0;
        newEdge = oldEdge; // park factor barely moves ML at these deltas
      }
      const oldScore = roundedScorePp(oldEdge);
      const newScore = roundedScorePp(newEdge);

      // PnL helper: to-win-$100
      function pnl(ml, won) {
        ml = parseFloat(ml); if (!ml) return 0;
        const stake = ml > 0 ? 10000/ml : Math.abs(ml);
        return parseFloat((won ? 100 : -stake).toFixed(2));
      }
      const actualWon = s.outcome === 'win';
      const betLine = parseFloat(s.bet_line) || parseFloat(s.market_line) || 0;
      const sigPnl = pnl(betLine, actualWon);

      // Continuous-edge audit (feat/continuous-edge-score):
      // count every historical signal in oldW (they all fired
      // under the prior thresholds). newW counts only those whose
      // refreshed edge stays above the current emit floor (0.01pp
      // default) — refreshed edge IS the new park/temp output.
      const EMIT_FLOOR = 0.01;
      if (oldEdge >= EMIT_FLOOR) { oldW += actualWon?1:0; oldL += actualWon?0:1; oldPnl += sigPnl; }
      if (newEdge >= EMIT_FLOOR) { newW += actualWon?1:0; newL += actualWon?0:1; newPnl += sigPnl; }

      const didFlip = oldScore !== newScore;
      if (didFlip || Math.abs(newEst - oldEst) > 0.05) {
        results.push({
          date: s.game_date, game: s.game_id.toUpperCase(),
          type: s.signal_type, side: s.signal_side,
          home: gm.home_team, temp: temp ? Math.round(temp) : null,
          roofClosed,
          mktTotal: mkt, oldModelTotal: parseFloat(oldEst.toFixed(2)),
          newModelTotal: parseFloat(newEst.toFixed(2)),
          totalDelta: parseFloat((newEst - oldEst).toFixed(3)),
          tempDelta: parseFloat(tempDelta.toFixed(3)),
          pfDelta: parseFloat(pfRunDelta.toFixed(3)),
          oldEdge: parseFloat(oldEdge.toFixed(4)),
          newEdge: parseFloat(newEdge.toFixed(4)),
          oldScore, newScore, flipped: didFlip,
          outcome: s.outcome, pnl: sigPnl
        });
      }
    });

    res.json({
      from, to,
      old: { wins: oldW, losses: oldL, pnl: parseFloat(oldPnl.toFixed(2)), record: oldW+'-'+oldL },
      new: { wins: newW, losses: newL, pnl: parseFloat(newPnl.toFixed(2)), record: newW+'-'+newL },
      flippedCount: results.filter(r=>r.flipped).length,
      changes: results,
      params: {
        old: { parkFactors: OLD_PF, tempFormula: 'step: <55ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ-0.5, <70ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ0, <80ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ+0.3, else +0.6' },
        new: { parkFactors: NEW_PF, tempFormula: 'continuous: clamp((T-65)*0.052, -1.3, +1.3)' }
      }
    });
  } catch(e) { res.status(500).json({error: e.message}); }
});


// DELETE /api/signals/:id ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ¢ÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂÃÂ hard delete a specific signal (bypasses bet_line protection)
router.delete('/signals/:id', requireAdminToken, (req, res) => {
  try {
    const id = parseInt(req.params.id);
    if(isNaN(id)) return res.status(400).json({error:'invalid id'});
    const info = db.prepare('DELETE FROM bet_signals WHERE id=?').run(id);
    res.json({success: info.changes > 0, deleted: id, changes: info.changes});
  } catch(e) { res.status(500).json({error:e.message}); }
});


// Debug: show raw Kalshi+DK parse results
router.get('/debug/odds-raw', async (req, res) => {
  try {
    const { fetchOddsAPI } = require('../services/scraper');
    const { getOddsApiKey } = require('../services/jobs');
    const results = await fetchOddsAPI(getOddsApiKey(), req.query.date || '2026-04-14');
    res.json({ count: results.length, results: results.map(r=>({
      game_id: r.game_id, away: r.market_away_ml, home: r.market_home_ml,
      total: r.market_total, source: r.source
    }))});
  } catch(e) { res.status(500).json({error: e.message}); }
});


// Debug: look up a player in the live wOBA index (matches what the
// model sees — including any active pitcher_woba_override entries).
// Previously queried woba_data directly; was misleading because the
// override layer only applies inside getWobaIndex().
router.get('/debug/woba-lookup', (req, res) => {
  const { name, team, key } = req.query;
  const keys = key ? [key] : ['pit-proj-lhb','pit-proj-rhb','pit-act-lhb','pit-act-rhb'];
  const idx = getWobaIndex();
  const needle = (name || '').toLowerCase();
  const results = {};
  keys.forEach(k => {
    const section = idx[k] || {};
    const matches = [];
    for (const [indexKey, entry] of Object.entries(section)) {
      if (!needle || indexKey.includes(needle)) {
        matches.push({ player_name: indexKey, woba: entry.woba, sample_size: entry.sample });
        if (matches.length >= 5) break;
      }
    }
    results[k] = matches;
  });
  res.json(results);
});


// Debug: per-pitcher bullpen wOBA breakdown for each game on a date
router.get('/debug/bullpen-report', (req, res) => {
  try {
    const date = req.query.date || new Date().toLocaleDateString('en-CA', { timeZone: 'America/New_York' });
    const settings = getSettings();
    const W_PROJ_GLOBAL = settings.W_PROJ != null ? Number(settings.W_PROJ) : 0.65;
    const W_ACT_GLOBAL  = settings.W_ACT  != null ? Number(settings.W_ACT)  : 0.35;
    // Bullpen path uses its own blend (Path B, default 0.25/0.75) so the
    // displayed per-RP proj+act blend column matches what the model actually
    // feeds. Null → fall back to the global for byte-identical legacy.
    const W_PROJ = settings.BULLPEN_W_PROJ != null ? Number(settings.BULLPEN_W_PROJ) : W_PROJ_GLOBAL;
    const W_ACT  = settings.BULLPEN_W_ACT  != null ? Number(settings.BULLPEN_W_ACT)  : W_ACT_GLOBAL;
    // Per-handedness bullpen strong/weak weights — the blended wOBA below
    // mirrors the primary branch of q.getBullpenWobaBlended so the report
    // number matches what runModel will feed into perBatterEW for this game.
    const BP_SR = settings.BP_STRONG_WEIGHT_R != null ? Number(settings.BP_STRONG_WEIGHT_R) : 0.55;
    const BP_WR = settings.BP_WEAK_WEIGHT_R   != null ? Number(settings.BP_WEAK_WEIGHT_R)   : 0.45;
    const BP_SL = settings.BP_STRONG_WEIGHT_L != null ? Number(settings.BP_STRONG_WEIGHT_L) : 0.35;
    const BP_WL = settings.BP_WEAK_WEIGHT_L   != null ? Number(settings.BP_WEAK_WEIGHT_L)   : 0.65;
    const UNKNOWN_PITCHER_WOBA = settings.UNKNOWN_PITCHER_WOBA != null ? Number(settings.UNKNOWN_PITCHER_WOBA) : 0.335;
    // MIN_BF gate mirrors q.getBullpenWoba so the displayed report number
    // matches what the model actually feeds into perBatterEW for the game.
    // Bullpen path uses BULLPEN_MIN_BF (default 50 in schema), which falls
    // back to the SP-facing MIN_BF for legacy DBs missing the new row.
    const SP_MIN_BF = settings.MIN_BF != null ? Number(settings.MIN_BF) : 100;
    const MIN_BF = settings.BULLPEN_MIN_BF != null ? Number(settings.BULLPEN_MIN_BF) : SP_MIN_BF;

    // The wOBA-index machinery that used to live here (KEYS, fullIdx, idx,
    // stripSfx, lookup, blend, mean) has been DELETED. It existed only to
    // let this endpoint compute its own per-pitcher blends and its own team
    // average -- i.e. it was the mirror. q.getBullpenWobaBlended returns the
    // pre-blend components now, so there is nothing left to recompute.

    // Chronological order — parse game_time ("7:05 PM" / "10:05 AM") to
    // minutes-since-midnight so strings like "10:05 PM" don't sort before
    // "7:05 PM". NULL game_times sort last. Matches the q.getGamesByDate
    // pattern in schema.js.
    const games = db.prepare(
      "SELECT game_id, away_team, home_team, away_sp, home_sp, game_time, away_lineup_json, home_lineup_json FROM game_log " +
      "WHERE game_date=? " +
      "ORDER BY " +
      "  CASE " +
      "    WHEN game_time IS NULL THEN 9999 " +
      "    WHEN game_time LIKE '%AM%' THEN " +
      "      (CAST(SUBSTR(game_time,1,INSTR(game_time,':')-1) AS INT)%12)*60 + " +
      "      CAST(TRIM(SUBSTR(game_time,INSTR(game_time,':')+1,2)) AS INT) " +
      "    ELSE " +
      "      ((CAST(SUBSTR(game_time,1,INSTR(game_time,':')-1) AS INT)%12)+12)*60 + " +
      "      CAST(TRIM(SUBSTR(game_time,INSTR(game_time,':')+1,2)) AS INT) " +
      "  END ASC, game_id ASC"
    ).all(date);
    // Dependencies of the shared-source path. The bullpen blend weights
    // are read here rather than defaulted inside the call, so the report
    // and the pricing path are demonstrably fed the same settings.
    const _mdl = require('../services/model');
    const _pfw = require('../services/park-factors-woba');
    // Mirrors services/jobs.js:607 exactly -- strict opt-in, not opt-out.
    // A looser test here would silently re-diverge the report from pricing
    // whenever the settings row is absent.
    const DOWNWEIGHT_STARTERS = !!(settings && (settings.BULLPEN_DOWNWEIGHT_STARTERS === true
      || settings.BULLPEN_DOWNWEIGHT_STARTERS === 'true'));

    const rosterStmt = db.prepare('SELECT player_name, role, hand FROM team_rosters WHERE team=? ORDER BY role, player_name');

    // SINGLE SOURCE. The report consumes q.getBullpenWobaBlended and renders
    // its output; it no longer recomputes the blend. (2026-08-31)
    //
    // WHAT THE MIRROR COST. This function used to re-derive the pool from
    // scratch, and its own comments said so -- "mirrors q.getBullpenWoba",
    // "mirrors q.getBullpenWobaBlended's primary branch". Six behaviours
    // were duplicated and FOUR had already drifted out of step:
    //
    //   missing: the no-lineup fallback branch
    //   missing: the downweight-starters weighting
    //   missing: the qualified>=3 else slice(0,8) pool-selection rule
    //   missing: park neutralization (2026-08-31)
    //
    // plus the doubleheader leg, which had to be fixed here twice. Every one
    // was the same failure: the report is a second implementation, so a
    // change to the model reaches it only if someone remembers.
    //
    // in_pool IS PRESERVED AND IS NOW HONEST. The old flag was
    // `role==='RP' && !isSP && !fatigued`, i.e. CANDIDACY -- everything that
    // passed those three tests read as in-pool whether or not the model
    // actually averaged it. The shared function reports true pool
    // membership. Measured on 2026-08-30 the difference is small (1 dropped,
    // 1 added across 30 teams) but it was never visible before.
    //
    // EVERY RP IS STILL LISTED. Excluded arms are rows with in_pool=false
    // and their reasons attached, not omissions -- seeing who is unavailable
    // and why is most of what this report is for.
    const buildTeamReport = (teamAbbr, spName, opposingLineup, gameNumber) => {
      const teamU = (teamAbbr || '').toUpperCase();

      // The resolver, built exactly as services/jobs.js builds it for the
      // pricing path, so the report neutralizes identically. Returns null
      // when the flag is off, leaving the actuals raw.
      const neutralizeFor = (pitcherName, rawWoba) => {
        try {
          const fac = _mdl.resolveNeutralizationFactor(teamU, settings,
            { playerName: pitcherName, isPitcher: true });
          return fac == null ? null : _pfw.neutralizeWoba(rawWoba, fac);
        } catch (e) { return null; }
      };

      const res = q.getBullpenWobaBlended(
        teamU, spName || '', opposingLineup || [],
        BP_SR, BP_WR, BP_SL, BP_WL, W_PROJ_GLOBAL, W_ACT_GLOBAL,
        date, UNKNOWN_PITCHER_WOBA, MIN_BF, DOWNWEIGHT_STARTERS,
        W_PROJ, W_ACT, gameNumber, neutralizeFor);

      // Roster metadata the pool function does not carry, joined here. role
      // and hand are attributes of the player, not of the calculation, so
      // reading them from team_rosters is not a second implementation of
      // anything.
      const rosterRows = rosterStmt.all(teamU).filter(p => p.role === 'SP' || p.role === 'RP');
      // Members carry NORMALISED names. When the roster join misses, the
      // raw normalised form would render lowercase. Title-case the
      // fallback so the table stays readable -- and note that a missing
      // roster row is itself information: see the last-name-fallback
      // open item in the gate registry.
      const titleCase = n => String(n).split(' ')
        .map(w => w ? w[0].toUpperCase() + w.slice(1) : w).join(' ');
      const metaByName = {};
      for (const p of rosterRows) metaByName[normName(p.player_name)] = p;

      const excludedByName = {};
      for (const e of (res && res.excluded) || []) excludedByName[e.name] = e.reasons;

      const members = (res && res.members) || [];
      const seen = new Set();
      const pitchers = members.map(m => {
        seen.add(m.name);
        const meta = metaByName[m.name] || {};
        const L = m.vs_lhb || {}, Rr = m.vs_rhb || {};
        return {
          name: meta.player_name || titleCase(m.name),
          // True when this arm is a pool candidate but has no roster row --
          // i.e. it was admitted by the last-name fallback in getBullpenWoba.
          on_roster: !!meta.player_name,
          role: meta.role || 'RP',
          hand: meta.hand || null,
          proj_vs_lhb: L.proj ?? null,
          proj_vs_rhb: Rr.proj ?? null,
          act_vs_lhb: L.used_act ? L.act : null,
          act_vs_rhb: Rr.used_act ? Rr.act : null,
          act_sample_lhb: L.act_sample ?? null,
          act_sample_rhb: Rr.act_sample ?? null,
          blended_vs_lhb: L.blended ?? null,
          blended_vs_rhb: Rr.blended ?? null,
          // What neutralization did to this pitcher's actuals, per hand.
          // Null when the flag is off or he has no qualifying actuals.
          neutralized_vs_lhb: (L.act_raw != null && L.act_neutralized != null
            && L.act_raw !== L.act_neutralized) ? L.act_neutralized : null,
          neutralized_vs_rhb: (Rr.act_raw != null && Rr.act_neutralized != null
            && Rr.act_raw !== Rr.act_neutralized) ? Rr.act_neutralized : null,
          no_projection: !!m.fallback,
          fatigued: false,
          fatigue_reasons: [],
          in_pool: !!m.in_pool,
          // PER-HAND MEMBERSHIP, because `in_pool` is the OR across hands
          // and `pool_size` is the MAX of the two per-hand pools. Those
          // are different quantities: the qualified>=3 rule is applied per
          // hand, so a union of two 8-arm pools is 9 when the hands are
          // asymmetric. Without these two fields the only checkable
          // relation is an inequality; with them the real identity
          // -- pool_size === max(count(rhb), count(lhb)) -- is assertable.
          // scripts/test-bullpen-report-single-source.js does exactly that.
          in_pool_vs_lhb: !!(m.vs_lhb && m.vs_lhb.in_pool),
          in_pool_vs_rhb: !!(m.vs_rhb && m.vs_rhb.in_pool),
        };
      });

      // Excluded arms appear as rows too, with their reasons. They are not
      // in `members` -- the pool function drops them before building it --
      // so they are added here rather than silently missing.
      for (const [name, reasons] of Object.entries(excludedByName)) {
        if (seen.has(name)) continue;
        const meta = metaByName[name] || {};
        pitchers.push({
          name: meta.player_name || titleCase(name),
          on_roster: !!meta.player_name,
          role: meta.role || 'RP',
          hand: meta.hand || null,
          proj_vs_lhb: null, proj_vs_rhb: null,
          act_vs_lhb: null, act_vs_rhb: null,
          act_sample_lhb: null, act_sample_rhb: null,
          blended_vs_lhb: null, blended_vs_rhb: null,
          neutralized_vs_lhb: null, neutralized_vs_rhb: null,
          no_projection: false,
          fatigued: true,
          fatigue_reasons: reasons || [],
          in_pool: false,
          in_pool_vs_lhb: false,
          in_pool_vs_rhb: false,
        });
      }

      pitchers.sort((a, b) => (b.in_pool - a.in_pool) || String(a.name).localeCompare(String(b.name)));

      return {
        sp_name: spName || null,
        pitchers,
        team_bullpen_woba: res ? res.woba : null,
        team_bullpen_woba_vs_lhb: res ? res.vsLHB : null,
        team_bullpen_woba_vs_rhb: res ? res.vsRHB : null,
        // Surfaced so a reader can see the pool the number came from
        // without counting rows.
        pool_size: res ? res.pitchers : null,
        pool_fallbacks: res ? res.fallbacks : null,
        excluded_count: res ? (res.excluded || []).length : null,
      };
    };


    const tryParseLineup = j => { try { return j ? JSON.parse(j) : null; } catch(e) { return null; } };
    const report = games.map(g => {
      // Away bullpen faces home batters; home bullpen faces away batters.
      const homeLU = tryParseLineup(g.home_lineup_json) || [];
      const awayLU = tryParseLineup(g.away_lineup_json) || [];
      return {
        game_id: g.game_id,
        away_team: g.away_team,
        home_team: g.home_team,
        away: buildTeamReport(g.away_team, g.away_sp, homeLU, legOf(g.game_id)),
        home: buildTeamReport(g.home_team, g.home_sp, awayLU, legOf(g.game_id)),
      };
    });

    res.json({
      date,
      weights: { W_PROJ, W_ACT, BP_SR, BP_WR, BP_SL, BP_WL },
      game_count: games.length,
      games: report,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

// Debug: full model computation trace for a single game. Returns every
// intermediate value runModel computes — pitcher wOBA reads, per-batter
// expected wOBA, team aggregates, run/wOBA conversion components,
// Pythagorean inputs, ML conversion — alongside what runModel actually
// produced when called with the same inputs. The two should match to
// within float-rounding; any divergence indicates this trace logic has
// drifted from runModel and the trace block should be reconciled.
//
// Usage: GET /api/debug/model-trace?date=YYYY-MM-DD&game_id=tor-tb
//        (optional) &mode=opener_aware  — default 'standard'
//
// Returns the trace as JSON; designed to be paste-friendly for offline
// analysis. Read-only: never mutates game_log or signals.
router.get('/debug/model-trace', (req, res) => {
  try {
    const date = req.query.date;
    const gameId = req.query.game_id;
    const mode = req.query.mode || 'standard';
    if (!date || !gameId) return res.status(400).json({ error: 'date and game_id required' });

    const gameRow = q.getGameById.get(date, gameId);
    if (!gameRow) return res.status(404).json({ error: 'game not found', date, game_id: gameId });

    const settings = getSettings();
    const wobaIdx = getWobaIndex();

    const tryParseLocal = (s) => { try { return JSON.parse(s); } catch { return null; } };
    const num = (v, def) => { if (v == null || v === '') return def; const n = Number(v); return isNaN(n) ? def : n; };

    // Mirror processGameSignals' game-row prep so the trace runs against
    // the same `game` object runModel sees. Bullpen wOBA comes from
    // q.getBullpenWobaBlended exactly as in jobs.js processGameSignals.
    const awayParts = (gameRow.game_id || '').split('-');
    const awayAbbr = awayParts[0] || '';
    const homeAbbr = awayParts[1] || '';
    const W_PROJ_ = num(settings.W_PROJ, 0.65);
    const W_ACT_  = num(settings.W_ACT,  0.35);
    const BP_SR_  = num(settings.BP_STRONG_WEIGHT_R, 0.55);
    const BP_WR_  = num(settings.BP_WEAK_WEIGHT_R,   0.45);
    const BP_SL_  = num(settings.BP_STRONG_WEIGHT_L, 0.35);
    const BP_WL_  = num(settings.BP_WEAK_WEIGHT_L,   0.65);
    const UNK_    = num(settings.UNKNOWN_PITCHER_WOBA, 0.335);
    const MIN_BF_ = num(settings.MIN_BF, 100);
    const BP_MIN_BF_ = num(settings.BULLPEN_MIN_BF, MIN_BF_);
    const BP_DWS_ = settings.BULLPEN_DOWNWEIGHT_STARTERS === true
                 || settings.BULLPEN_DOWNWEIGHT_STARTERS === 'true'
                 || settings.BULLPEN_DOWNWEIGHT_STARTERS === '1'
                 || settings.BULLPEN_DOWNWEIGHT_STARTERS === 1;
    const BP_WP_ = num(settings.BULLPEN_W_PROJ, W_PROJ_);
    const BP_WA_ = num(settings.BULLPEN_W_ACT,  W_ACT_);
    const LEAGUE_BP = 0.318;
    let awayBpVsR = LEAGUE_BP, awayBpVsL = LEAGUE_BP, awayBpWoba = LEAGUE_BP;
    let homeBpVsR = LEAGUE_BP, homeBpVsL = LEAGUE_BP, homeBpWoba = LEAGUE_BP;
    const homeLineupArr = tryParseLocal(gameRow.home_lineup_json) || [];
    const awayLineupArr = tryParseLocal(gameRow.away_lineup_json) || [];
    try {
      if (q.getBullpenWobaBlended) {
        // THE LEG, same as processGameSignals. Without it this trace
        // recomputes leg-1 numbers for a nightcap and reports them as
        // what the model used -- which is exactly how a working exclusion
        // was mistaken for a broken one on the 2026-08-29 BOS g2: the
        // trace showed NYY identical across both legs while the model had
        // already dropped five arms.
        const aBp = q.getBullpenWobaBlended(awayAbbr, gameRow.away_sp || gameRow.away_pitcher || '', homeLineupArr, BP_SR_, BP_WR_, BP_SL_, BP_WL_, W_PROJ_, W_ACT_, gameRow.game_date, UNK_, BP_MIN_BF_, BP_DWS_, BP_WP_, BP_WA_, legOf(gameRow.game_id));
        const hBp = q.getBullpenWobaBlended(homeAbbr, gameRow.home_sp || gameRow.home_pitcher || '', awayLineupArr, BP_SR_, BP_WR_, BP_SL_, BP_WL_, W_PROJ_, W_ACT_, gameRow.game_date, UNK_, BP_MIN_BF_, BP_DWS_, BP_WP_, BP_WA_, legOf(gameRow.game_id));
        if (aBp?.vsRHB) awayBpVsR = aBp.vsRHB;
        if (aBp?.vsLHB) awayBpVsL = aBp.vsLHB;
        if (hBp?.vsRHB) homeBpVsR = hBp.vsRHB;
        if (hBp?.vsLHB) homeBpVsL = hBp.vsLHB;
        awayBpWoba = aBp?.woba || LEAGUE_BP;
        homeBpWoba = hBp?.woba || LEAGUE_BP;
      }
    } catch(e) { /* fallback */ }

    // Active-roster gate (fix/batter-woba-active-roster-gate). Same
    // build pattern as jobs.js:737; null on missing roster leaves the
    // side ungated so the trace still runs on legacy games without
    // roster snapshots.
    // Same source as processGameSignals and the harness (2026-09-24) -- the
    // trace must explain the price the model actually produced, so it cannot
    // build this set differently from the path that produced it.
    let awayRosterSet = null, homeRosterSet = null;
    try {
      {
        awayRosterSet = seasonRosterSet(awayAbbr);
        homeRosterSet = seasonRosterSet(homeAbbr);
      }
    } catch (_) { /* leave nulls */ }
    // Lineup BsR: the same function and resolver processGameSignals uses,
    // so the trace's `actual` runModel call sees the term production priced.
    const _bsrT = { away: null, home: null };
    try {
      const { lineupBsrTerm } = require('../utils/bsr-term');
      const { resolveCatcherMlbId } = require('../services/jobs');
      _bsrT.away = lineupBsrTerm(q, awayAbbr, gameRow.away_lineup_json, date, resolveCatcherMlbId);
      _bsrT.home = lineupBsrTerm(q, homeAbbr, gameRow.home_lineup_json, date, resolveCatcherMlbId);
    } catch (_) { /* leave nulls: priced at 0, shown below as status 'error' */ }
    const game = {
      ...gameRow,
      awayLineup: awayLineupArr,
      homeLineup: homeLineupArr,
      awayBullpenWoba: awayBpWoba, homeBullpenWoba: homeBpWoba,
      awayBullpenVsR: awayBpVsR, awayBullpenVsL: awayBpVsL,
      homeBullpenVsR: homeBpVsR, homeBullpenVsL: homeBpVsL,
      awayRosterSet, homeRosterSet,
      awayBsRPerGame: _bsrT.away ? _bsrT.away.value : null,
      homeBsRPerGame: _bsrT.home ? _bsrT.home.value : null,
    };

    // Pull all settings constants now so the trace can show them alongside
    // the computed values — these are exactly the constants runModel reads.
    const RUN_MULT  = num(settings.RUN_MULT,  48);
    const HFA_BOOST = num(settings.HFA_BOOST, 0.02);
    const FAV_ADJ   = num(settings.FAV_ADJ,   0);
    const DOG_ADJ   = num(settings.DOG_ADJ,   0);
    const W_PIT     = num(settings.W_PIT,     0.5);
    const W_BAT     = num(settings.W_BAT,     0.5);
    const SP_WEIGHT     = num(settings.SP_WEIGHT,     0.77);
    const RELIEF_WEIGHT = num(settings.RELIEF_WEIGHT, 0.23);
    const SP_PIT_WEIGHT     = num(settings.SP_PIT_WEIGHT,     0.80);
    const RELIEF_PIT_WEIGHT = num(settings.RELIEF_PIT_WEIGHT, 0.20);
    const WOBA_BASELINE  = num(settings.WOBA_BASELINE,   0.230);
    const PYTH_EXP       = num(settings.PYTH_EXP,        1.83);
    const WIND_SCALE     = num(settings.WIND_SCALE,      2.0);
    const MIN_PA         = num(settings.MIN_PA,          60);
    const BAT_DFLT_START = num(settings.BAT_DFLT_START,  0.315);
    const BAT_DFLT_OPP   = num(settings.BAT_DFLT_OPP,    0.320);
    const WP_CLAMP_LO = num(settings.WP_CLAMP_LO, 0.25);
    const WP_CLAMP_HI = num(settings.WP_CLAMP_HI, 0.75);

    const PA_WEIGHTS = (Array.isArray(settings.PA_WEIGHTS) && settings.PA_WEIGHTS.length === 9)
      ? settings.PA_WEIGHTS
      : require('../utils/pa-weights').PA_WEIGHTS_DEFAULT;

    // PR 4 (v4 cohort): per-side SP pitching weights derived from F4
    // forecast IP. Mirrors model.js's computeSpPitWeightFromForecast.
    // The trace endpoint must mirror runModel exactly so
    // trace_vs_actual_diff stays at zero. Anchor + slope + clamp values
    // read from settings with the same defaults model.js uses.
    const fcAnchor = num(settings.FORECAST_WEIGHT_ANCHOR_IP, 5.5);
    const fcBase   = num(settings.FORECAST_WEIGHT_ANCHOR_VALUE, 0.75);
    const fcSlope  = num(settings.FORECAST_WEIGHT_SLOPE, 0.10);
    const fcMin    = num(settings.FORECAST_WEIGHT_MIN, 0.50);
    const fcMax    = num(settings.FORECAST_WEIGHT_MAX, 0.95);
    const computeSpPitW = (forecastIp) => {
      if (forecastIp == null) return null;
      return Math.max(fcMin, Math.min(fcMax, fcBase + (forecastIp - fcAnchor) * fcSlope));
    };
    const awayFc = game.away_sp_forecast_ip != null ? parseFloat(game.away_sp_forecast_ip) : null;
    const homeFc = game.home_sp_forecast_ip != null ? parseFloat(game.home_sp_forecast_ip) : null;
    const awaySpPitW = computeSpPitW(awayFc) ?? SP_PIT_WEIGHT;
    const homeSpPitW = computeSpPitW(homeFc) ?? SP_PIT_WEIGHT;
    const awayRelPitW = 1 - awaySpPitW;
    const homeRelPitW = 1 - homeSpPitW;

    // Per-batter trace. Mirrors perBatterEW (model.js lines 142-168) on
    // the standard non-opener path. If runModel diverges, this block
    // must be updated in lockstep — the actual_runModel block below acts
    // as a sanity check.
    const effHandLocal = (bh, ph) => bh==='S' ? (ph==='R'?'L':'R') : bh;
    const pwA = getPitcherWoba(wobaIdx, game.away_sp, game.away_sp_hand, game.away_team, W_PROJ_, W_ACT_, MIN_BF_, settings, game.away_sp_id);
    const pwH = getPitcherWoba(wobaIdx, game.home_sp, game.home_sp_hand, game.home_team, W_PROJ_, W_ACT_, MIN_BF_, settings, game.home_sp_id);

    const traceBatter = (b, oppPitcherHand, pwOpp, oppBullpenScalar, ownTeam, spPitW_in, relPitW_in, ownRosterSet) => {
      const eff = effHandLocal(b.hand, oppPitcherHand);
      // Pass ownRosterSet so this trace mirrors the gated production
      // resolution — otherwise trace_vs_actual_diff drifts whenever
      // the gate rejects a resolution.
      const bw  = getBatterWoba(wobaIdx, b.name, b.hand, ownTeam, W_PROJ_, W_ACT_, MIN_PA, settings, ownRosterSet);
      const pitWvsBatter  = eff === 'L' ? pwOpp.vsLHB : pwOpp.vsRHB;
      // Standard non-opener path (model.js lines 158-160) uses the
      // combined bullpenWoba scalar — NOT the vsL/vsR splits. Splits are
      // only consulted on the opener_aware path inside openerOpts.
      // PR 4: SP pitching weight is now per-side from F4 forecast.
      const pitW = pitWvsBatter * spPitW_in + oppBullpenScalar * relPitW_in;
      const vsStart = oppPitcherHand === 'R' ? (bw.vsRHP ?? BAT_DFLT_START) : (bw.vsLHP ?? BAT_DFLT_START);
      const vsOpp   = oppPitcherHand === 'R' ? (bw.vsLHP ?? BAT_DFLT_OPP)   : (bw.vsRHP ?? BAT_DFLT_OPP);
      const batW = vsStart * SP_WEIGHT + vsOpp * RELIEF_WEIGHT;
      const ew   = pitW * W_PIT + batW * W_BAT;
      return {
        name: b.name, hand: b.hand, eff_hand_vs_opp: eff,
        batter_vsRHP: bw.vsRHP, batter_vsLHP: bw.vsLHP, batter_source: bw.source,
        opp_pitcher_vsBatter: pitWvsBatter,
        opp_bullpen_combined: oppBullpenScalar,
        sp_pit_weight_used: parseFloat(spPitW_in.toFixed(5)),
        relief_pit_weight_used: parseFloat(relPitW_in.toFixed(5)),
        pitW: parseFloat(pitW.toFixed(5)),
        batW_vsStart: vsStart, batW_vsOpp: vsOpp,
        batW: parseFloat(batW.toFixed(5)),
        expected_wOBA: parseFloat(ew.toFixed(5)),
      };
    };

    // Side-asymmetry: away batters face HOME pitching.
    // model.js line 445-446: awayVsBullpen = game.homeBullpenWoba.
    // teamHint mirrors runModel lines 440-441: own team's abbr is passed
    // so fuzzyLookup can disambiguate name collisions in the wOBA index.
    const awayBatterTraces = (awayLineupArr || []).map((b,i) => ({ position: i+1, pa_weight: PA_WEIGHTS[i], ...traceBatter(b, game.home_sp_hand, pwH, homeBpWoba, game.away_team, homeSpPitW, homeRelPitW, awayRosterSet) }));
    const homeBatterTraces = (homeLineupArr || []).map((b,i) => ({ position: i+1, pa_weight: PA_WEIGHTS[i], ...traceBatter(b, game.away_sp_hand, pwA, awayBpWoba, game.home_team, awaySpPitW, awayRelPitW, homeRosterSet) }));

    const aWs = awayBatterTraces.reduce((s,t)=>s + t.expected_wOBA * t.pa_weight, 0);
    const aWp = awayBatterTraces.reduce((s,t)=>s + t.pa_weight, 0);
    const hWs = homeBatterTraces.reduce((s,t)=>s + t.expected_wOBA * t.pa_weight, 0);
    const hWp = homeBatterTraces.reduce((s,t)=>s + t.pa_weight, 0);
    const aTeamWoba = aWp > 0 ? aWs / aWp : BAT_DFLT_START;
    const hTeamWoba = hWp > 0 ? hWs / hWp : BAT_DFLT_START;

    const pf = game.park_factor || 1.0;
    const aRuns = Math.max(0, (aTeamWoba - WOBA_BASELINE) * RUN_MULT * pf);
    const hRuns = Math.max(0, (hTeamWoba - WOBA_BASELINE) * RUN_MULT * pf);

    // BsR, as runModel applies it: each side's own BsR added to its runs for
    // the win probability only, one fused clamp, 0 for a side with no number.
    // estTot below stays on aRuns / hRuns. (This trace carries no framing or
    // FRV term -- a gap that predates BsR -- so with those enabled the
    // fused sum here is raw + bsr, and trace_vs_actual_diff shows the rest.)
    const _bsrOn = !!settings.BSR_ENABLED;
    const _aB = _bsrOn && game.awayBsRPerGame != null ? game.awayBsRPerGame : 0;
    const _hB = _bsrOn && game.homeBsRPerGame != null ? game.homeBsRPerGame : 0;
    const aRunsWp = _bsrOn ? Math.max(0, (aTeamWoba - WOBA_BASELINE) * RUN_MULT * pf + _aB) : aRuns;
    const hRunsWp = _bsrOn ? Math.max(0, (hTeamWoba - WOBA_BASELINE) * RUN_MULT * pf + _hB) : hRuns;
    const { rawHW, adjHW, adjAW } = pythagWinProb(
      aRunsWp, hRunsWp, PYTH_EXP, HFA_BOOST, WP_CLAMP_LO, WP_CLAMP_HI);

    const rawAML = adjAW >= 0.5 ? -Math.round(adjAW/(1-adjAW)*100) : Math.round((1-adjAW)/adjAW*100);
    const rawHML = adjHW >= 0.5 ? -Math.round(adjHW/(1-adjHW)*100) : Math.round((1-adjHW)/adjHW*100);

    // Spread adjustment (FAV_ADJ shifts favorite, DOG_ADJ shifts dog)
    const favIsAway = rawAML <= rawHML;
    const adjFav = (favIsAway ? rawAML : rawHML) - FAV_ADJ;
    const adjDog = (favIsAway ? rawHML : rawAML) + DOG_ADJ;
    const aML = favIsAway ? adjFav : adjDog;
    const hML = favIsAway ? adjDog : adjFav;

    const windFactor = game.wind_factor || 0;
    const tempRunAdj = game.temp_run_adj || 0;
    const windRunAdj = windFactor * WIND_SCALE;
    const estTot = Math.max(0, aRuns + hRuns + windRunAdj + tempRunAdj);

    // Sanity check: call the actual runModel with the same inputs and
    // include its output. Any divergence between trace.* and actual.*
    // means this trace has drifted.
    const actual = runModel(game, wobaIdx, settings, mode);

    res.json({
      meta: {
        date, game_id: gameId, mode,
        away_team: game.away_team, home_team: game.home_team,
        away_sp: game.away_sp, away_sp_hand: game.away_sp_hand,
        home_sp: game.home_sp, home_sp_hand: game.home_sp_hand,
        lineups_quality: game.lineups_quality,
        lineups_complete: !!(game.lineups_complete),
      },
      settings: {
        W_PROJ: W_PROJ_, W_ACT: W_ACT_,
        W_PIT, W_BAT,
        SP_WEIGHT, RELIEF_WEIGHT,
        SP_PIT_WEIGHT, RELIEF_PIT_WEIGHT,
        // PR 4: per-side SP weights computed from F4 forecasts. When
        // forecast is null, these fall back to SP_PIT_WEIGHT above.
        away_sp_forecast_ip: awayFc,
        home_sp_forecast_ip: homeFc,
        away_sp_weight_used: parseFloat(awaySpPitW.toFixed(5)),
        home_sp_weight_used: parseFloat(homeSpPitW.toFixed(5)),
        away_relief_pit_weight_used: parseFloat(awayRelPitW.toFixed(5)),
        home_relief_pit_weight_used: parseFloat(homeRelPitW.toFixed(5)),
        FORECAST_WEIGHT_ANCHOR_IP: fcAnchor,
        FORECAST_WEIGHT_ANCHOR_VALUE: fcBase,
        FORECAST_WEIGHT_SLOPE: fcSlope,
        FORECAST_WEIGHT_MIN: fcMin,
        FORECAST_WEIGHT_MAX: fcMax,
        BP_STRONG_R: BP_SR_, BP_WEAK_R: BP_WR_, BP_STRONG_L: BP_SL_, BP_WEAK_L: BP_WL_,
        UNKNOWN_PITCHER_WOBA: UNK_,
        MIN_PA, MIN_BF: MIN_BF_,
        RUN_MULT, WOBA_BASELINE, PYTH_EXP, HFA_BOOST,
        FAV_ADJ, DOG_ADJ, WIND_SCALE,
        WP_CLAMP_LO, WP_CLAMP_HI,
        BAT_DFLT_START, BAT_DFLT_OPP,
        PA_WEIGHTS,
      },
      pitchers: {
        away_sp_blended: pwA,
        home_sp_blended: pwH,
        away_bullpen: { vsL: awayBpVsL, vsR: awayBpVsR, woba: awayBpWoba, source: 'getBullpenWobaBlended' },
        home_bullpen: { vsL: homeBpVsL, vsR: homeBpVsR, woba: homeBpWoba, source: 'getBullpenWobaBlended' },
      },
      env: {
        park_factor: pf, park_factor_source: game.venue_id ? ('venue_id ' + game.venue_id) : 'home_team_default',
        wind_factor: windFactor, wind_run_adj: windRunAdj,
        temp_run_adj: tempRunAdj,
      },
      away_batter_traces: awayBatterTraces,
      home_batter_traces: homeBatterTraces,
      aggregates: {
        away_team_woba: parseFloat(aTeamWoba.toFixed(5)),
        home_team_woba: parseFloat(hTeamWoba.toFixed(5)),
        away_runs_pre_weather: parseFloat(aRuns.toFixed(4)),
        home_runs_pre_weather: parseFloat(hRuns.toFixed(4)),
        bsr: {
          enabled: _bsrOn,
          away: _bsrT.away ? { per_game: _bsrT.away.value, status: _bsrT.away.status, snapshot_date: _bsrT.away.snapshot_date } : { per_game: null, status: 'error' },
          home: _bsrT.home ? { per_game: _bsrT.home.value, status: _bsrT.home.status, snapshot_date: _bsrT.home.snapshot_date } : { per_game: null, status: 'error' },
          applied_away_runs: _aB, applied_home_runs: _hB,
          away_runs_for_wp: parseFloat(aRunsWp.toFixed(4)),
          home_runs_for_wp: parseFloat(hRunsWp.toFixed(4)),
        },
        raw_home_wp_pythagorean: parseFloat(rawHW.toFixed(5)),
        adj_home_wp: parseFloat(adjHW.toFixed(5)),
        adj_away_wp: parseFloat(adjAW.toFixed(5)),
        raw_away_ml: rawAML, raw_home_ml: rawHML,
        spread_adjusted_away_ml: aML, spread_adjusted_home_ml: hML,
        est_total_runs: parseFloat(estTot.toFixed(4)),
      },
      actual_runModel: actual,
      // Sanity: divergence indicates trace drift from runModel.
      trace_vs_actual_diff: {
        away_ml_diff: (actual.aML != null) ? aML - actual.aML : null,
        home_ml_diff: (actual.hML != null) ? hML - actual.hML : null,
        total_diff:   (actual.estTot != null) ? parseFloat((estTot - actual.estTot).toFixed(4)) : null,
      },
    });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

// Odds sanity flags — returns all games on a date where runOddsJob flagged
// the moneyline pair as impossible (both favs / both dogs) or extreme
// (implied prob > 0.80). Useful for a quick "should I trust these prices?" check.
router.get('/odds-flags', (req, res) => {
  try {
    const date = req.query.date || new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const rows = db.prepare(
      "SELECT game_id, away_team, home_team, market_away_ml, market_home_ml, " +
      "market_total, over_price, under_price, odds_flag_reason " +
      "FROM game_log WHERE game_date=? AND odds_flagged=1 ORDER BY game_id"
    ).all(date);
    res.json({ date, count: rows.length, flagged: rows });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Daily slate health check — runs 12 diagnostics over today's game_log + odds
// + cron_log + app_settings state and returns a structured report. Designed
// to be polled from the UI on page load + date change so the user sees a
// status pill before betting (vs discovering the problem mid-bet). No auth.
// On-demand only in phase 1 — no cron, no webhook, no persistence. Phase 2
// would add a 10AM PT cron that POSTs results to a configured webhook URL
// when overall_status is non-healthy.
router.get('/health/:date', (req, res) => {
  try {
    const date = req.params.date;
    const checks = [];

    // Helper: short list of game_ids when an issue affects only some games.
    // Caps at 8 to keep the JSON readable; overflow shown as '+N more'.
    const cap = arr => {
      const ids = arr.slice(0, 8);
      const overflow = arr.length - ids.length;
      return overflow > 0 ? ids.concat(['+' + overflow + ' more']) : ids;
    };

    // ---- summary counters (computed once, referenced by checks) ----
    // Soft-deleted rows are excluded — they're surfaced separately by the
    // 'removed_with_locked_bets' check below when applicable.
    const games = db.prepare(
      "SELECT game_id, away_team, home_team, away_sp, home_sp, " +
      "  away_lineup_status, home_lineup_status, " +
      "  market_away_ml, market_home_ml, market_total, " +
      "  total_source, " +
      "  odds_flagged, odds_flag_reason, updated_at, odds_locked_at, " +
      "  odds_quality_at, lineups_quality_at, weather_quality_at, scores_quality_at " +
      "FROM game_log WHERE game_date=? AND COALESCE(is_removed, 0) = 0 ORDER BY game_id"
    ).all(date);

    const summary = {
      games_total: games.length,
      games_with_sp: games.filter(g => g.away_sp && g.home_sp).length,
      games_with_lineups_confirmed: games.filter(g =>
        g.away_lineup_status === 'confirmed' && g.home_lineup_status === 'confirmed'
      ).length,
      games_with_ml: games.filter(g => g.market_away_ml != null && g.market_home_ml != null).length,
      games_with_totals_primary: games.filter(g => g.market_total != null).length,
      games_flagged: games.filter(g => g.odds_flagged === 1).length,
    };

    // ---- check 1: games_loaded ----
    if (games.length === 0) {
      checks.push({ id: 'games_loaded', status: 'fail', severity: 'error',
        message: 'No games loaded for ' + date });
    } else {
      checks.push({ id: 'games_loaded', status: 'pass', severity: 'error',
        message: games.length + ' games loaded' });
    }

    // ---- check 2: sp_coverage ----
    {
      const missing = games.filter(g => !g.away_sp || !g.home_sp).map(g => g.game_id);
      if (missing.length === 0 && games.length > 0) {
        checks.push({ id: 'sp_coverage', status: 'pass', severity: 'error',
          message: 'All ' + games.length + ' games have probable SPs' });
      } else if (missing.length === 0) {
        checks.push({ id: 'sp_coverage', status: 'pass', severity: 'error',
          message: 'No games to check' });
      } else {
        checks.push({ id: 'sp_coverage', status: 'warn', severity: 'error',
          message: missing.length + ' game(s) missing SP', affected_games: cap(missing) });
      }
    }

    // ---- check 3: ml_coverage ----
    {
      const missing = games.filter(g => g.market_away_ml == null || g.market_home_ml == null).map(g => g.game_id);
      checks.push({
        id: 'ml_coverage',
        status: missing.length === 0 ? 'pass' : 'warn',
        severity: 'warn',
        message: missing.length === 0
          ? 'All ' + games.length + ' games have ML odds'
          : missing.length + ' game(s) missing ML odds',
        ...(missing.length ? { affected_games: cap(missing) } : {}),
      });
    }

    // ---- check 4: totals_primary ----
    {
      const missing = games.filter(g => g.market_total == null).map(g => g.game_id);
      checks.push({
        id: 'totals_primary',
        status: missing.length === 0 ? 'pass' : 'warn',
        severity: 'warn',
        message: missing.length === 0
          ? 'All ' + games.length + ' games have primary totals'
          : missing.length + ' game(s) missing primary totals',
        ...(missing.length ? { affected_games: cap(missing) } : {}),
      });
    }

    // ---- check 5: totals_xcheck -- RETIRED 2026-09-17 ----
    // Counted games with an xcheck (sportsbook) total. Only the Unabated
    // merge wrote xcheck_total, and that fetch is gone, so the check would
    // warn on every game of every slate from now on -- and a warn-severity
    // warn marks the whole slate 'degraded'. A check that can never pass
    // trains the reader to ignore the badge (CLAUDE.md, "scope a check to
    // what it can act on"). The totals cross-check now lives in the odds
    // job's [tot-divergence] arm=poly log, which is observation only.

    // ---- check 6: odds_flags (categorize by reason) ----
    {
      const flagged = games.filter(g => g.odds_flagged === 1);
      // Categorize on the leading word(s) of each ' | '-joined reason fragment.
      // Multi-reason rows get counted in every category they hit.
      const cat = { line_div: 0, juice_div: 0, single_source: 0, no_sane: 0, sanity: 0, ml_div: 0 };
      for (const g of flagged) {
        const r = g.odds_flag_reason || '';
        if (/totals line divergence/i.test(r)) cat.line_div++;
        if (/totals juice divergence/i.test(r)) cat.juice_div++;
        if (/single-source/i.test(r)) cat.single_source++;
        if (/no sane/i.test(r)) cat.no_sane++;
        if (/Kalshi vs .* divergence|disagree on favorite/i.test(r)) cat.ml_div++;
        if (/extreme line/i.test(r)) cat.sanity++;
      }
      const parts = [];
      if (cat.line_div)      parts.push(cat.line_div + ' line divergence');
      if (cat.juice_div)     parts.push(cat.juice_div + ' juice divergence');
      if (cat.single_source) parts.push(cat.single_source + ' single-source');
      if (cat.no_sane)       parts.push(cat.no_sane + ' no-sane-odds');
      if (cat.sanity)        parts.push(cat.sanity + ' extreme-line');
      if (cat.ml_div)        parts.push(cat.ml_div + ' ML divergence');
      checks.push({
        id: 'odds_flags',
        status: flagged.length === 0 ? 'pass' : 'warn',
        severity: 'info',
        message: flagged.length === 0
          ? 'No odds flags'
          : flagged.length + ' game(s) flagged' + (parts.length ? ': ' + parts.join(', ') : ''),
        ...(flagged.length ? { affected_games: cap(flagged.map(g => g.game_id)) } : {}),
      });
    }

    // ---- check 7: data_quality_summary (replaces data_freshness_odds + _lineups) ----
    // Per-game, per-field-group quality computed lazily from *_quality_at age.
    // Locked games are excluded from the odds slice — once odds_locked_at is
    // set the prices are intentionally frozen, not stale. Weather is checked
    // for 'expired' only since same-day weather staleness rarely matters.
    {
      const now = Date.now();
      const _ageMs = iso => {
        if (!iso) return null;
        const norm = iso.indexOf('T') === -1 ? iso.replace(' ', 'T') + 'Z' : iso;
        const t = Date.parse(norm);
        return isNaN(t) ? null : now - t;
      };
      // Reuses the module-level _QUALITY_GRACE_MS / _QUALITY_EXPIRED_MS
      // constants so the per-game UI pill (driven by _classifyAge above)
      // and this aggregated health-check warn stay aligned. Threshold
      // tuning happens in one place at the top of the file.
      const _classify = ms => {
        if (ms == null) return 'never_loaded';
        if (ms < _QUALITY_GRACE_MS) return 'fresh';
        if (ms < _QUALITY_EXPIRED_MS) return 'stale_within_grace';
        return 'expired';
      };
      const _fmtAge = ms => {
        if (ms == null) return '—';
        const m = Math.round(ms / 60000);
        if (m < 60) return m + 'm';
        return Math.floor(m/60) + 'h ' + (m % 60).toString().padStart(2,'0') + 'm';
      };
      const issues = []; // { game_id, field, quality, ageMs }
      for (const g of games) {
        const oddsQ = g.odds_locked_at ? 'locked' : _classify(_ageMs(g.odds_quality_at));
        if (oddsQ !== 'fresh' && oddsQ !== 'locked') {
          issues.push({ game_id: g.game_id, field: 'odds', quality: oddsQ, ageMs: _ageMs(g.odds_quality_at) });
        }
        const lineupsQ = _classify(_ageMs(g.lineups_quality_at));
        if (lineupsQ !== 'fresh') {
          issues.push({ game_id: g.game_id, field: 'lineups', quality: lineupsQ, ageMs: _ageMs(g.lineups_quality_at) });
        }
        const weatherQ = _classify(_ageMs(g.weather_quality_at));
        if (weatherQ === 'expired') {
          issues.push({ game_id: g.game_id, field: 'weather', quality: weatherQ, ageMs: _ageMs(g.weather_quality_at) });
        }
        // scores_quality intentionally excluded: an unfinished game lacking
        // scores is the normal mid-slate state, not a quality issue.
      }
      const expired = issues.filter(i => i.quality === 'expired' || i.quality === 'never_loaded');
      const stale = issues.filter(i => i.quality === 'stale_within_grace');
      if (issues.length === 0) {
        checks.push({ id: 'data_quality_summary', status: 'pass', severity: 'warn',
          message: 'All odds, lineups, and weather data fresh across ' + games.length + ' game(s)' });
      } else {
        const status = expired.length > 0 ? 'fail' : 'warn';
        const sample = (s, label) => s.slice(0, 4).map(i => i.game_id + ' ' + i.field + ' ' + _fmtAge(i.ageMs) + ' ago').join(', ')
          + (s.length > 4 ? ' +' + (s.length - 4) + ' more' : '');
        const parts = [];
        if (expired.length) parts.push(expired.length + ' expired/never_loaded: ' + sample(expired));
        if (stale.length) parts.push(stale.length + ' stale: ' + sample(stale));
        const affected = cap(Array.from(new Set(issues.map(i => i.game_id))));
        checks.push({ id: 'data_quality_summary', status, severity: 'warn',
          message: parts.join(' | '), affected_games: affected });
      }
    }

    // ---- check 7b: removed_with_locked_bets ----
    // High-severity: a game on this date was removed from statsapi's
    // schedule (cancelled, postponed, consolidated into a doubleheader)
    // but the user has at least one locked bet on it. The book will
    // typically void such bets, but we don't auto-grade — the user needs
    // to manually unlock or investigate. fetchSchedule's prune step
    // tagged the row with removed_reason = 'removed_from_schedule_but_has_locked_bets'.
    {
      const flagged = db.prepare(
        "SELECT game_id, removed_reason FROM game_log " +
        "WHERE game_date = ? AND removed_reason = 'removed_from_schedule_but_has_locked_bets'"
      ).all(date);
      if (flagged.length === 0) {
        checks.push({ id: 'removed_with_locked_bets', status: 'pass', severity: 'error',
          message: 'No removed games with locked bets' });
      } else {
        checks.push({
          id: 'removed_with_locked_bets',
          status: 'fail',
          severity: 'error',
          message: flagged.length + ' game(s) removed from statsapi but have locked bets — manual investigation required: '
            + flagged.map(f => f.game_id).join(', '),
          affected_games: cap(flagged.map(f => f.game_id)),
        });
      }
    }

    // ---- check 7b2: scores_catchup (#505) ----
    // The daily score catch-up (services/score-catchup.js) re-ran this date's
    // score job and finished games were STILL unscored, so their bets and
    // captures cannot grade. Reads the catch-up's last 'warn' row and keeps
    // only the games still unscored now, so a later fix (e.g. the #486 repair
    // route) clears the warning without another catch-up run. One check per
    // date, however many mornings the catch-up has looked at it.
    {
      const row = db.prepare(
        "SELECT games_skipped_ids, ran_at FROM cron_log " +
        "WHERE job_type = 'score-catchup' AND run_date = ? AND status = 'warn' ORDER BY id DESC LIMIT 1"
      ).get(date);
      const ids = row ? String(row.games_skipped_ids || '').split(',').map(s => s.trim()).filter(Boolean) : [];
      const still = ids.filter(id => {
        const g = db.prepare("SELECT away_score, home_score FROM game_log WHERE game_date = ? AND game_id = ? AND COALESCE(is_removed, 0) = 0").get(date, id);
        return g && (g.away_score == null || g.home_score == null);
      });
      if (!still.length) {
        checks.push({ id: 'scores_catchup', status: 'pass', severity: 'warn',
          message: 'No finished games left unscored after the score catch-up' });
      } else {
        checks.push({
          id: 'scores_catchup',
          status: 'warn',
          severity: 'warn',
          message: still.length + ' finished game(s) still unscored after the score catch-up (' + row.ran_at + ' UTC): '
            + still.join(', '),
          affected_games: cap(still),
        });
      }
    }

    // ---- check 7c: opener_model_populated ----
    // Phase 2 always computes the opener-aware shadow alongside the
    // standard model when a side is opener-led. Warn when a game has
    // is_opener_game_X=1 but opener_model_X is NULL — that means
    // processGameSignals didn't reach the shadow write, which can happen
    // if the lineup was incomplete at the last run, or if the opener-
    // aware run was suppressed for a reason the standard run wasn't.
    // Severity 'warn' only — the standard model still feeds signals, so
    // this is a data-coverage issue, not a betting-correctness issue.
    {
      const stale = db.prepare(
        "SELECT game_id, " +
        "  is_opener_game_away, is_opener_game_home, " +
        "  opener_model_away_ml, opener_model_home_ml, opener_model_computed_at " +
        "FROM game_log " +
        "WHERE game_date = ? AND COALESCE(is_removed, 0) = 0 " +
        "  AND ((is_opener_game_away = 1 AND opener_model_away_ml IS NULL) " +
        "    OR (is_opener_game_home = 1 AND opener_model_home_ml IS NULL))"
      ).all(date);
      if (stale.length === 0) {
        checks.push({ id: 'opener_model_populated', status: 'pass', severity: 'warn',
          message: 'All opener-led sides have opener_model_* populated' });
      } else {
        const detail = stale.map(s => {
          const sides = [];
          if (s.is_opener_game_away === 1 && s.opener_model_away_ml == null) sides.push('away');
          if (s.is_opener_game_home === 1 && s.opener_model_home_ml == null) sides.push('home');
          return s.game_id + '(' + sides.join(',') + ')';
        }).join(', ');
        checks.push({
          id: 'opener_model_populated',
          status: 'warn',
          severity: 'warn',
          message: stale.length + ' opener-led side(s) missing opener_model_*: ' + detail,
          affected_games: cap(stale.map(s => s.game_id)),
        });
      }
    }

    // ---- check 7d: sp_forecast_resolution ----
    // Surfaces silent SP-forecast misses: SP name populated but
    // *_sp_forecast_ip is null. When this fires the model prices the
    // pitcher at SP_FORECAST_LOW_CONF_TARGET=0.62, indistinguishable
    // from a genuine no-priors pitcher. Was invisible for months until
    // the SD@LAD 2026-07-04 Yamamoto case surfaced it
    // (docs/sp-forecast-abbrev-name-2026-07-04.md). This check makes
    // future misses visible; the resolver fix in
    // services/jobs.js forecastForPitcher closes the abbreviated-name
    // pathway but this check catches any remaining chain break
    // (fallback source, missing roster row, etc.).
    {
      const misses = db.prepare(
        "SELECT game_id, away_sp, home_sp, away_sp_forecast_ip, home_sp_forecast_ip " +
        "FROM game_log " +
        "WHERE game_date = ? AND COALESCE(is_removed, 0) = 0 " +
        "  AND ((away_sp IS NOT NULL AND away_sp_forecast_ip IS NULL) " +
        "    OR (home_sp IS NOT NULL AND home_sp_forecast_ip IS NULL))"
      ).all(date);
      if (misses.length === 0) {
        checks.push({ id: 'sp_forecast_resolution', status: 'pass', severity: 'warn',
          message: 'All named SPs have a resolved forecast IP' });
      } else {
        const detail = misses.map(m => {
          const parts = [];
          if (m.away_sp && m.away_sp_forecast_ip == null) parts.push(m.away_sp + '(away)');
          if (m.home_sp && m.home_sp_forecast_ip == null) parts.push(m.home_sp + '(home)');
          return m.game_id + ':' + parts.join('/');
        }).join(', ');
        checks.push({
          id: 'sp_forecast_resolution',
          status: 'warn',
          severity: 'warn',
          message: misses.length + ' game(s) with an SP whose forecast IP failed to resolve — '
            + 'model is pricing that side at SP_FORECAST_LOW_CONF_TARGET (0.62), '
            + 'indistinguishable from a real no-priors pitcher: ' + detail,
          affected_games: cap(misses.map(m => m.game_id)),
        });
      }
    }

    // ---- check 7e: venue_stale_stuck ----
    // Detects unlocked ML rows that have stayed venue_stale=1 across more
    // than one full odds-cron interval (odds crons at 8/11/15/17 PT, ~3h
    // max intra-day gap). The intra-cycle race in
    // fix/venue-lazy-fetch-and-content-guard is benign: processOddsArray
    // writes tier-3 first, runLineupJob's opts-prefetch pass corrects to
    // tier-1 within ~8 seconds, and the row settles at tier-1 until the
    // next cron. This check catches the scenario where that correction
    // stops happening — a row stuck at venue_stale=1 for hours means
    // BOTH the lazy-fetch chain (opts / cache-peek / snapshot ≤30min)
    // AND refreshSignalBaselines' odds-tail refresh failed to heal it,
    // which points to a real regression (snapshot capture broken,
    // runComparison persistently failing, hash-guard misfire).
    //
    // Threshold: 240 min = ~1.5× the largest daytime odds-cron gap.
    // Below that, transient failures may still resolve on the next pass;
    // above it, at least two cron intervals passed without correction.
    // Locked rows (bet_locked_at OR odds_locked_at) are excluded — they
    // frozen intentionally; venue_stale=1 there is expected.
    {
      const stuck = db.prepare(
        "SELECT bs.game_id, bs.signal_side, bs.market_line, bs.updated_at, "
      + "  CAST((julianday('now') - julianday(bs.updated_at)) * 24 * 60 AS INTEGER) AS age_min "
      + "FROM bet_signals bs JOIN game_log gl "
      + "  ON gl.game_date = bs.game_date AND gl.game_id = bs.game_id "
      + "WHERE bs.game_date = ? AND bs.is_active = 1 AND bs.signal_type = 'ML' "
      + "  AND bs.venue_stale = 1 "
      + "  AND bs.bet_locked_at IS NULL "
      + "  AND gl.odds_locked_at IS NULL "
      + "  AND COALESCE(gl.is_removed, 0) = 0 "
      + "  AND gl.away_score IS NULL "
      + "  AND bs.updated_at < datetime('now', '-240 minutes') "
      + "ORDER BY bs.updated_at"
      ).all(date);
      if (stuck.length === 0) {
        checks.push({ id: 'venue_stale_stuck', status: 'pass', severity: 'warn',
          message: 'No unlocked ML rows stuck at venue_stale=1 beyond one cron interval' });
      } else {
        const detail = stuck.map(s => s.game_id + '/' + s.signal_side + ' ' + s.age_min + 'm').join(', ');
        checks.push({
          id: 'venue_stale_stuck',
          status: 'warn',
          severity: 'warn',
          message: stuck.length + ' unlocked ML row(s) stuck at venue_stale=1 for >240 min — '
            + 'lazy-fetch chain AND refresh_odds_tail both failed to heal: ' + detail,
          affected_games: cap(stuck.map(s => s.game_id)),
        });
      }
    }

    // ---- check 8: cron_health (any job that hasn't successfully run in 25h) ----
    {
      const window25h = "datetime('now','-25 hours')";
      const recent = db.prepare(
        "SELECT job_type, status, MAX(ran_at) as ran_at FROM cron_log " +
        "WHERE ran_at > " + window25h + " GROUP BY job_type"
      ).all();
      const byJob = {};
      for (const r of recent) byJob[r.job_type] = r;
      const requiredJobs = ['odds', 'lineups', 'scores'];
      const failures = [], warnings = [];
      for (const j of requiredJobs) {
        const row = byJob[j];
        if (!row) { failures.push(j + ': no run in last 25h'); continue; }
        // 'bootstrap-only' counts as success-ish for lineups (statsapi rows
        // landed even when RotoWire skipped); 'success' is full success.
        if (row.status === 'success' || row.status === 'bootstrap-only') continue;
        warnings.push(j + ': last run ' + row.status);
      }
      const status = failures.length ? 'fail' : (warnings.length ? 'warn' : 'pass');
      const msg = failures.length || warnings.length
        ? failures.concat(warnings).join('; ')
        : 'odds, lineups, scores all ran successfully in last 24h';
      checks.push({ id: 'cron_health', status, severity: 'warn', message: msg });
    }

    // ---- check 9: fg_roles_fresh ----
    // FanGraphs RosterResource overlay drives SP/RP classification. The
    // server-side scraper (services/fangraphs-roles.js) is dead: FG
    // blocked it with HTTP 403 in ~2026-06-03. The paid-member workflow
    // is now the FG Daily Sync bookmarklet, run once daily from a
    // logged-in browser session, pushing to /api/upload/rr-roles.
    //
    // Thresholds retuned for daily-manual reality (was 48h fail):
    //   pass  = every team within 3 days
    //   warn  = some team 3–7 days stale (owner should run the sync soon)
    //   fail  = any team >7 days stale, OR nothing ever populated
    // The fix message is always "run FG Daily Sync" — that's the button.
    {
      const rows = q.fgRoleFreshnessByTeam.all();
      const nowMs = Date.now();
      const passCutoffMs = nowMs - 3 * 24 * 60 * 60 * 1000;   // 3d
      const warnCutoffMs = nowMs - 7 * 24 * 60 * 60 * 1000;   // 7d
      const teamLastMs = {}; // per-team parsed last_at timestamp
      for (const r of rows) {
        const norm = (r.last_at || '').indexOf('T') === -1
          ? (r.last_at || '').replace(' ', 'T') + 'Z'
          : r.last_at;
        const t = Date.parse(norm);
        teamLastMs[r.team] = isNaN(t) ? null : t;
      }
      // FG_TEAM_SLUGS keys are the uppercase MLB abbreviations the
      // scraper wrote into pitcher_fg_role.team. Reused here so the
      // "missing team" calculation stays consistent with the sync's
      // expected coverage — when the slug map grows/shrinks, this
      // check follows.
      const expectedTeams = Object.keys(FG_TEAM_SLUGS);
      const expected = expectedTeams.length; // 30 for current MLB
      const known = Object.keys(teamLastMs);
      const knownSet = new Set(known);
      const missingTeams = expectedTeams.filter(t => !knownSet.has(t));
      const passTeams = known.filter(t => teamLastMs[t] != null && teamLastMs[t] >= passCutoffMs);
      const warnTeams = known.filter(t => teamLastMs[t] != null
        && teamLastMs[t] < passCutoffMs && teamLastMs[t] >= warnCutoffMs);
      const failTeams = known.filter(t => teamLastMs[t] == null || teamLastMs[t] < warnCutoffMs)
        .sort((a, b) => (teamLastMs[a] || 0) - (teamLastMs[b] || 0)); // oldest first
      // Format an age-since timestamp: "Nh" under 48h, "Nd" otherwise.
      const fmtAge = (ms) => {
        if (ms == null) return 'never';
        const ageMs = nowMs - ms;
        if (ageMs < 0) return '0h';
        const h = Math.round(ageMs / 3600000);
        if (h < 48) return h + 'h';
        return Math.round(ageMs / 86400000) + 'd';
      };
      const fixHint = 'Fix: run FG Daily Sync (bookmarklet on fangraphs.com).';
      let status, message;
      if (known.length === 0) {
        status = 'fail';
        message = 'fg_roles never populated. ' + fixHint;
      } else if (failTeams.length > 0 || missingTeams.length > 0) {
        status = 'fail';
        const parts = [];
        parts.push('fg_roles stale: ' + passTeams.length + '/' + expected + ' teams within 3d');
        if (failTeams.length) {
          const head = failTeams.slice(0, 5).map(t => t + '(' + fmtAge(teamLastMs[t]) + ')').join(', ');
          const overflow = failTeams.length > 5 ? ' +' + (failTeams.length - 5) + ' more' : '';
          parts.push('>7d stale: ' + head + overflow);
        }
        if (missingTeams.length) parts.push('Missing entirely: ' + missingTeams.join(', '));
        parts.push(fixHint);
        message = parts.join('. ');
      } else if (warnTeams.length > 0) {
        status = 'warn';
        const head = warnTeams.slice(0, 5).map(t => t + '(' + fmtAge(teamLastMs[t]) + ')').join(', ');
        const overflow = warnTeams.length > 5 ? ' +' + (warnTeams.length - 5) + ' more' : '';
        message = 'fg_roles aging: ' + passTeams.length + '/' + expected + ' fresh within 3d, '
          + warnTeams.length + ' team(s) 3–7d stale (' + head + overflow + '). ' + fixHint;
      } else {
        status = 'pass';
        message = 'fg_roles fresh: all ' + expected + ' teams updated within 3d';
      }
      checks.push({ id: 'fg_roles_fresh', status, severity: 'warn', message });
    }

    // ---- check 10: sources_active ----
    {
      // This check currently counts total-side sources only. ml_source /
      // xcheck_ml_source are now persisted (added in fix/persist-ml-source)
      // but extending the check to include them is left for a follow-up so
      // the persistence change can be validated in isolation.
      // xcheck-totals dropped 2026-09-17: nothing writes xcheck_total_source
      // since the Unabated fetch was removed.
      const totSrc = {};
      for (const g of games) {
        if (g.total_source) totSrc[g.total_source] = (totSrc[g.total_source] || 0) + 1;
      }
      const totParts = Object.entries(totSrc).map(([k, v]) => k + '×' + v);
      checks.push({
        id: 'sources_active',
        status: 'pass',
        severity: 'info',
        message: 'totals: ' + (totParts.join(', ') || 'none'),
        detail: {
          totals: totSrc,
          note: 'this check counts totals sources only; ml_source is persisted but not yet aggregated here',
        },
      });
    }

    // ---- check 11: sources_missing (today vs yesterday) ----
    {
      const yest = new Date(date + 'T00:00:00Z');
      yest.setUTCDate(yest.getUTCDate() - 1);
      const yestStr = yest.toISOString().slice(0, 10);
      // Totals sources only. xcheck_total_source was dropped 2026-09-17:
      // it would have reported the sportsbooks as "missing" for the first
      // day after the Unabated removal, and nothing writes it now.
      const yestRows = db.prepare(
        "SELECT total_source FROM game_log WHERE game_date=?"
      ).all(yestStr);
      if (yestRows.length === 0) {
        checks.push({ id: 'sources_missing', status: 'pass', severity: 'info',
          message: 'no comparison baseline (' + yestStr + ' had 0 games)' });
      } else {
        const todaySrcSet = new Set();
        for (const g of games) {
          if (g.total_source) todaySrcSet.add(g.total_source);
        }
        const yestSrcSet = new Set();
        for (const r of yestRows) {
          if (r.total_source) yestSrcSet.add(r.total_source);
        }
        const missing = [...yestSrcSet].filter(s => !todaySrcSet.has(s));
        checks.push({
          id: 'sources_missing',
          status: missing.length === 0 ? 'pass' : 'warn',
          severity: 'info',
          message: missing.length === 0
            ? 'all sources from ' + yestStr + ' still active'
            : missing.length + ' source(s) contributed ' + yestStr + ' but not today: ' + missing.join(', '),
        });
      }
    }

    // ---- check 12: lineups_complete ----
    // Counts batters in each game's lineup_json. <8 batters either side
    // means runModel will suppress signals (empty array → 0 contributions
    // from forEach, run estimates collapse, false signals fire). Surfacing
    // this in the health pill lets the user see "signals suppressed for X
    // games" before betting.
    {
      const incomplete = [];
      const tryParse = j => { try { return j ? JSON.parse(j) : null; } catch(e) { return null; } };
      for (const g of games) {
        const aRow = db.prepare('SELECT away_lineup_json, home_lineup_json FROM game_log WHERE game_date=? AND game_id=?').get(date, g.game_id);
        if (!aRow) continue;
        const aLU = tryParse(aRow.away_lineup_json) || [];
        const hLU = tryParse(aRow.home_lineup_json) || [];
        if (aLU.length < 8 || hLU.length < 8) {
          incomplete.push({ game_id: g.game_id, away: aLU.length, home: hLU.length });
        }
      }
      if (incomplete.length === 0 && games.length > 0) {
        checks.push({ id: 'lineups_complete', status: 'pass', severity: 'warn',
          message: 'All ' + games.length + ' games have complete lineups' });
      } else if (incomplete.length === 0) {
        checks.push({ id: 'lineups_complete', status: 'pass', severity: 'warn',
          message: 'No games to check' });
      } else {
        const detail = incomplete.map(x => x.game_id + ' (away=' + x.away + ', home=' + x.home + ')').join(', ');
        checks.push({
          id: 'lineups_complete',
          status: 'warn',
          severity: 'warn',
          message: incomplete.length + ' game(s) have incomplete lineups (signals suppressed): ' + detail,
          affected_games: cap(incomplete.map(x => x.game_id)),
        });
      }
    }

    // ---- check 13: settings_sanity ----
    // Single source of truth: services/settings-schema.js. The hardcoded
    // ranges/sums that used to live here drifted from the API validator;
    // both now read from the same SETTINGS_SCHEMA so a value that violates
    // the API also fails this check (and vice versa).
    {
      const { SETTINGS_SCHEMA, validateSetting } = require('../services/settings-schema');
      const settingsRows = db.prepare("SELECT key, value FROM app_settings").all();
      const s = {};
      for (const r of settingsRows) s[r.key] = r.value;
      const violations = [];
      // Walk every schema key and run the same validateSetting the API uses.
      // s acts as both the "current settings" and the value-to-validate so
      // invariants resolve against actual stored values.
      for (const key of Object.keys(SETTINGS_SCHEMA)) {
        const v = s[key];
        // Missing key in app_settings: defaults are applied at read in
        // jobs.js getSettings, so an absent row is fine here — skip.
        if (v == null || v === '') continue;
        const r = validateSetting(key, v, s);
        if (!r.ok) violations.push({ key, value: v, reason: r.error });
      }
      const status = violations.length ? 'fail' : 'pass';
      const message = violations.length === 0
        ? 'All settings invariants pass'
        : violations.length + ' settings violation(s): ' + violations.slice(0, 5).map(v => v.reason).join('; ') + (violations.length > 5 ? '; +' + (violations.length - 5) + ' more' : '');
      checks.push({ id: 'settings_sanity', status, severity: 'error', message, detail: { violations } });
    }

    // ---- check: roster_gate (fix/roster-gate-abbrev-aware, 2026-07-23) ----
    // Counter is process-lifetime. On a healthy slate we expect 0-3
    // rejections: one for each rostered player Steamer emitted under an
    // ambiguous shadow key that the gate correctly upgraded (Victor Mesa
    // class). Higher counts mean the gate is either finding a lot of
    // real off-roster names OR (the 2026-07-23 incident) mis-rejecting
    // abbrev-form lookups it doesn't understand. Warn threshold >3 so
    // the panel goes amber the moment mass fallback starts.
    //
    // Severity=warn (not error) — a stuck-high counter degrades the
    // slate but doesn't break it; the model still runs, just against
    // league-average wOBA for the mis-rejected batters. Overall status
    // will drop to 'degraded', panel dot goes amber, we notice.
    //
    // recent[] tail (up to 8) surfaces as affected_games so the row
    // shows batter+team of each recent rejection — the exact class
    // signal we were missing when the earlier bug went unnoticed for
    // hours because it was JSON-only.
    {
      const stats = getRosterGateStats();
      const n = stats.totalRejections;
      const status = n <= 3 ? 'pass' : 'warn';
      const message = n === 0
        ? 'no rejections (gate quiet or off)'
        : n <= 3
          ? n + ' rejection(s) — normal shadow-upgrade activity'
          : n + ' rejections — batters likely falling back to league avg';
      const check = { id: 'roster_gate', status, severity: 'warn', message };
      if (n > 0 && stats.recent && stats.recent.length) {
        check.affected_games = stats.recent.slice(-8).map(r =>
          (r.batter || '?') + '(' + (r.teamHint || '?') + (r.gateResolved ? ',ok' : ',fallback') + ')'
        );
      }
      checks.push(check);
    }

    // ---- aggregate overall_status ----
    // - any fail with severity 'error' → 'broken'
    // - any (fail|warn) with severity 'warn' → 'degraded'
    // - any fail with severity 'info' → 'degraded'
    // - else → 'healthy'
    let overall_status = 'healthy';
    for (const c of checks) {
      if (c.status === 'fail' && c.severity === 'error') { overall_status = 'broken'; break; }
    }
    if (overall_status === 'healthy') {
      for (const c of checks) {
        if ((c.status === 'fail' || c.status === 'warn') && c.severity === 'warn') {
          overall_status = 'degraded';
          break;
        }
        if (c.status === 'fail' && c.severity === 'info') {
          overall_status = 'degraded';
          break;
        }
      }
    }

    res.json({
      date,
      generated_at: new Date().toISOString(),
      overall_status,
      summary,
      checks,
    });
  } catch (err) {
    res.status(500).json({ error: err.message, stack: err.stack });
  }
});

// ─── Admin: download production DB snapshot ─────────────────────────────
// Pulls a consistent SQLite snapshot of the live DB and streams it to the
// caller as a binary attachment. Read-only. Authenticated by a shared
// secret in the X-Admin-Token header that must equal process.env
// .DB_DOWNLOAD_TOKEN exactly. No fallback / default — if the env var is
// unset, the endpoint returns 503 so a forgotten config can never expose
// the DB. No write counterpart, no UI button, no wildcard mount —
// explicit single path so the surface area stays auditable.
//
// Why the SQLite backup API (db.backup) instead of streaming the live
// file directly: SQLite uses WAL, and a naive read mid-write produces
// a corrupted snapshot at the destination. db.backup() cooperates with
// the writer to produce a consistent snapshot in a side file, which we
// then stream and unlink.
router.get('/admin/download-db', requireAdminToken, async (req, res) => {
  // Auth handled by requireAdminToken middleware (same env var, same
  // constant-time-compare path that used to live inline here).
  const stamp = new Date().toISOString();
  const ip = req.ip || req.connection?.remoteAddress || 'unknown';

  // Snapshot to a per-request temp file, then stream + unlink.
  const tempPath = path.join(os.tmpdir(), 'mlb-backup-' + Date.now() + '-' + process.pid + '.db');
  let cleaned = false;
  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    fs.unlink(tempPath, (err) => {
      if (err && err.code !== 'ENOENT') {
        console.warn('[admin-download-db] temp cleanup failed: ' + err.message);
      }
    });
  };

  try {
    await db.backup(tempPath);
  } catch (e) {
    console.error('[admin-download-db] ' + stamp + ' ip=' + ip + ' result=backup-error msg=' + e.message);
    cleanup();
    if (!res.headersSent) return res.status(500).json({ error: 'backup failed: ' + e.message });
    return;
  }

  const fnameDate = stamp.slice(0, 10); // YYYY-MM-DD
  // Streams the backup file above, gzipped when the client sends
  // Accept-Encoding: gzip (2026-09-15; sizes and re-run command in
  // utils/db-download-stream.js). Compression reads the finished side file,
  // never the live DB, so the backup-then-stream WAL safety is unchanged.
  // The helper reports completion, error and client abort through one
  // callback, and every one of them unlinks the temp file.
  const { streamDbFile } = require('../utils/db-download-stream');
  try {
    streamDbFile(req, res, tempPath, { filename: 'mlb-' + fnameDate + '.db' }, (r) => {
      const detail = ' encoding=' + (r.gzip ? 'gzip' : 'identity')
        + ' bytes_in=' + r.bytesIn + ' bytes_out=' + r.bytesOut;
      if (r.ok) {
        console.log('[admin-download-db] ' + stamp + ' ip=' + ip + ' result=success' + detail + ' path=' + DB_PATH);
      } else {
        console.error('[admin-download-db] ' + stamp + ' ip=' + ip + ' result=stream-error' + detail
          + ' msg=' + (r.error && r.error.message));
      }
      cleanup();
    });
  } catch (e) {
    console.error('[admin-download-db] ' + stamp + ' ip=' + ip + ' result=stream-error msg=' + e.message);
    cleanup();
    if (!res.headersSent) res.status(500).json({ error: 'stream failed' });
  }
});

module.exports = router;
// Named exports on the router object so cron jobs in services/jobs.js can
// reuse ingest logic without duplicating it. Lazy-required at cron trigger
// time to avoid the top-level circular-import problem (routes/api requires
// jobs at line 51; jobs requiring api back at load time would land on a
// partial module — but a require inside the cron callback runs after both
// modules have fully loaded and resolves correctly).
module.exports.ingestWobaCSV = ingestWobaCSV;
// Exported for scripts/test-woba-ingest-admission.js. The admission rule has
// now been wrong twice, in two directions, so it gets a test that drives the
// real function instead of a copy of it.
module.exports.parseCSV = parseCSV;
module.exports.rosterCorrectTeams = rosterCorrectTeams;


