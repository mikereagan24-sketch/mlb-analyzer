// @deployed 2026-04-17T16:23:52.313Z
'use strict';
// BUILD_TS: 2026-04-11T17:15:25.624Z
// DEPENDENCY PRE-FLIGHT, FIRST THING. (2026-09-08)
//
// #364 built cleanly on Render and then died at startup four times in a
// row with a bare "Exited with status 1" -- stream-json 3.6.0 and
// stream-chain 4.2.5 are ESM, and requiring ESM from CommonJS needs Node
// >= 20.19 while .node-version pinned 20.11.0 at the time (20.20.2 since
// 2026-09-18). A top-level require that throws kills the process before
// any of our logging runs, so the deploy log named nothing.
//
// This runs before the app's own requires and reports every offending
// module by name, with the reason, then rethrows. The deploy still fails --
// it should -- but it fails with an explanation instead of an exit code.
//
// It is deliberately the first executable statement in the file. Anything
// above it would be the thing that crashes without a message.
try {
  require('./utils/dep-check').assertDepsOk();
} catch (e) {
  console.error('[boot] dependency pre-flight FAILED — refusing to start.');
  console.error('[boot] ' + (e && e.message));
  console.error('[boot] Run `node scripts/preflight-deps.js` locally; it checks'
    + ' against .node-version, not against your installed Node.');
  throw e;
}

const express = require('express');
const cors = require('cors');
const path = require('path');
const { startCronJobs, runParkFactorsJobIfStale, runFirstPitchBackfillIfMissing, runRosterJob, runOddsJob, runWeatherJob, runLineupJob, runPitcherUsageBackfill, withMemLog } = require('./services/jobs');

// One-shot row migrations. db/schema.js's require() opened the DB and
// ran its schema migrations (CREATE TABLE IF NOT EXISTS, idempotent
// ALTER TABLE attempts) at module load. applyPendingMigrations does
// the next layer — row-level normalizations gated by a
// migrations_applied bookkeeping table so each one runs at most once.
// Synchronous + sequenced before app.listen so any /api request
// served after listen() sees fully-normalized rows. Aborts the boot
// on failure rather than coming up half-migrated.
const { db, q } = require('./db/schema');
const { applyPendingMigrations } = require('./services/migrations');
applyPendingMigrations(db);

// Orphan parameter_sweep_runs cleanup. Any row still 'running' at boot
// is by definition orphaned (the in-process closure that would have
// transitioned it to 'done'/'error' is gone with the prior process).
// Mark them error so /admin/parameter-sweep/latest stops surfacing
// them and the POST-handler in-flight dedupe clears. Logs each
// orphan's params_json so the operator can see what was killed.
// Runs synchronously before listen() so /admin/parameter-sweep routes
// served immediately after boot see a clean table.
const { cleanupOrphanedSweepRuns } = require('./services/parameter-sweep');
const { nowPtIso } = require('./services/jobs');
try { cleanupOrphanedSweepRuns(q, nowPtIso); }
catch (e) { console.warn('[sweep-cleanup] boot cleanup failed:', e && e.message); }

// Same orphan-cleanup pattern for backfill_jobs. A hard crash mid-
// backfill would leave the row status='running' forever; without
// cleanup the live-run dedupe gate in POST /admin/backfill/:task
// would block every subsequent live run until a manual UPDATE.
// require() also eagerly registers all built-in backfill tasks (see
// services/backfill-jobs.js bottom), so a GET /admin/backfill call
// served right after listen() sees the full task list.
const { cleanupOrphanedBackfillJobs } = require('./services/backfill-jobs');
try { cleanupOrphanedBackfillJobs(q, nowPtIso); }
catch (e) { console.warn('[backfill-cleanup] boot cleanup failed:', e && e.message); }

// Empirical-spread ROI readout boot smoke. Exercises the full
// buildReadout pipeline once on a 7-day window so a ReferenceError
// or similar JS-level failure surfaces in the deploy log instead of
// 500-ing on the operator's first curl. Picked up after a missing-
// variable bug in the FIX 1 enrichPlay rewrite (commit 17232dd)
// shipped to prod and broke every readout call until the hotfix.
//
// WINDOW NARROWED 30d -> 7d, 2026-09-04, because the 30-day readout is
// the single largest allocation in boot and it runs BEFORE listen().
// Measured on the 676.9MB local DB, fresh process per row, RSS around the
// buildReadout call only:
//
//     window    peak rss    heap delta    time     bets
//       1d       58.7MB       +0.1MB      102ms       0
//       3d       58.5MB       +0.0MB      101ms       0
//       7d       73.3MB       +8.6MB      302ms     126
//      30d      246.8MB     +161.3MB     4532ms    1932
//
// The 161MB at 30d is LIVE heap for the duration of the call, not
// garbage: re-running under --max-old-space-size of 384/256/192 gave a
// peak of 246.4/246.8/246.6MB respectively, so no heap cap bounds it and
// #350's cap could not have stopped the resulting container kills.
//
// 7d rather than 1d: at 1d and 3d the window returns zero bets, so the
// smoke exercises only the empty-window envelope and never the row
// handling -- enrichPlay and friends -- which is the code the smoke exists
// to catch a ReferenceError in. 7d returns 126 bets, covering those paths,
// for 8.6MB and 302ms.
//
// Re-measure by calling buildReadout at each window in a fresh process and
// sampling process.memoryUsage() either side of the call.
// Synchronous + boot-blocking guard logs but does NOT abort listen()
// — the readout being broken shouldn't keep the rest of the app
// from serving its routes; the log line + an externally-monitored
// boot grep are enough to catch the regression.
try {
  const { buildReadout } = require('./services/empirical-spread-roi');
  const _now = new Date();
  const _ago = new Date(_now.getTime() - 7 * 24 * 60 * 60 * 1000);
  const _fmt = (d) => d.toISOString().slice(0, 10);
  const _res = buildReadout(db, _fmt(_ago), _fmt(_now), false);
  // Tiny sanity — should always return a window envelope. If we got
  // here without throwing, the JS-level smoke passed even if the
  // window had zero rows.
  console.log('[boot-smoke] empirical-spread roi-readout: ok'
    + ' (morning bets=' + (_res && _res.morning && _res.morning.bets)
    + ', gametime bets=' + (_res && _res.gametime && _res.gametime.bets) + ')');
} catch (e) {
  console.error('[boot-smoke] empirical-spread roi-readout FAILED:',
    e && (e.stack || e.message));
}

// Spread-cell partition version check. (2026-09-11)
//
// The cover-rate index itself is rebuilt from game_log on every call and
// caches nothing, so it cannot go stale. What CAN go stale is the
// cell_label persisted on empirical_spread_signals rows: #371 renamed
// every label and moved an axis in one deploy, and nothing in the data
// marked the seam. This compares the compiled-in PARTITION_VERSION
// against the last one this database saw and says so, loudly, on the
// boot that changes it.
//
// Non-fatal by construction -- checkPartitionVersion swallows its own
// errors. A bookkeeping row must never be able to stop the app serving.
try {
  const _spreadEng = require('./services/empirical-spread-edge');
  const _todayPt = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  _spreadEng.checkPartitionVersion(db, { today: _todayPt });
} catch (e) {
  console.warn('[spread-cells] partition version check skipped: ' + (e && e.message));
}

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
// JSON body limit — default is 100kb which 413s on the FG Daily Sync
// projection/actuals JSON POSTs (~1–5MB per split) and the RR roles
// payload (30 teams). The app is public + admin-token-gated for writes
// — no external abuse concern. 25mb comfortably covers all current
// bookmarklet payloads with headroom.
app.use(express.json({ limit: '25mb' }));
app.use(express.static(path.join(__dirname, 'public'), {
  etag: false,
  lastModified: false,
  setHeaders: (res, filePath) => {
    if (filePath.endsWith('index.html')) {
      res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
    }
  }
}));

// THE HIGHLIGHT GATE, served to the browser from the SAME FILE the
// server requires. (2026-09-17)
//
// public/index.html loads this as <script src="/highlight-gate.js">.
// Copying the file into public/ would have re-created exactly the
// problem the consolidation removes -- two files, one rule, free to
// drift -- so the module stays in utils/ and is served from there.
// utils/highlight-gate.js carries a UMD footer for this reason: the
// same bytes define module.exports under require() and window
// .HighlightGate in the page.
//
// no-store matches index.html's policy. The page and the gate must
// never be served from different generations of a deploy: a cached
// gate with an old threshold rule against a fresh page is precisely
// the drift this replaces.
app.get('/highlight-gate.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'utils', 'highlight-gate.js'));
});

// The lineup-order PA weights fallback, served to the browser from the same
// file the server requires (utils/pa-weights.js; UMD footer), on the
// highlight-gate pattern above and for the same reason: one constant, no copy
// in public/ to drift. no-store for the same deploy-generation reason.
app.get('/pa-weights.js', (req, res) => {
  res.setHeader('Content-Type', 'application/javascript; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'utils', 'pa-weights.js'));
});

// Version endpoint
app.get('/api/version', (req, res) => res.json({
  build: '2026-04-11T14:20:01.140Z',
  routes: ['weather','scores','lineups','odds','signals']
}));

// API routes
// Top-traders card seed upload (display only; admin-token gated). Its own
// router, mounted BEFORE routes/api.js so that file's catch-all
// POST /upload/:key? cannot take /upload/top-trader-seed. See the header of
// routes/top-traders-upload.js.
app.use('/api', require('./routes/top-traders-upload'));
// Top-traders card data, GET /api/top-traders/:date (display only; stored rows,
// never an address). Its own router, before routes/api.js. See the header of
// routes/top-traders.js.
app.use('/api', require('./routes/top-traders'));
// game_log repair against statsapi (#486; admin token; diff by default). Its
// own router, before routes/api.js. See the header of routes/game-log-repair.js.
app.use('/api', require('./routes/game-log-repair'));
// Totals line/price repair for 37 early-season logged Totals (admin token;
// diff by default). Its own router, before routes/api.js. See the header of
// routes/totals-line-repair.js.
app.use('/api', require('./routes/totals-line-repair'));
// Historical closing-line correction and closing_quality classification for
// logged bets (#525; admin token; diff by default). Its own router, before
// routes/api.js. See the header of routes/clv-repair.js.
app.use('/api', require('./routes/clv-repair'));
app.use('/api', require('./routes/api'));
// Trends results tab (display only). Its own router so the trends artifact
// stays out of routes/api.js, which the pricing path requires. See the
// header of routes/trends-results.js.
app.use('/api', require('./routes/trends-results'));

// Health check for Render. Surfaces today's odds-coverage summary so the
// demote-completion regression gate is visible to an ops check without
// grepping cron logs. Two independent coverage dimensions tracked:
//
//   status:                          'ok' if server up
//   odds_coverage.date:              YYYY-MM-DD (PT-anchored, matches cron)
//   odds_coverage.scheduled:         total game_log rows for the date
//   odds_coverage.ml_priced:         rows with both market_away_ml + market_home_ml populated
//   odds_coverage.totals_priced:     rows with market_total populated
//   odds_coverage.ml_missing:        [{game_id, ml_source, odds_locked_at}]
//   odds_coverage.totals_missing:    [{game_id, total_source, market_total, odds_locked_at}]
//
// A non-empty ml_missing/totals_missing on a slate where books have
// posted is the same signal as the corresponding [odds-coverage] MISS
// lines in the cron log. A row can appear in one list and not the other
// when only one source covered.
app.get('/health', (req, res) => {
  const out = { status: 'ok', time: new Date().toISOString() };
  // THE DEPLOY TARGET WAS A CLAIM NOBODY COULD CHECK. (2026-09-18)
  //
  // .node-version says what Render SHOULD run, utils/dep-check evaluates
  // every dependency against that number, and nothing anywhere reported
  // what Render ACTUALLY runs. #364's lesson was "checking a require
  // against some Node 20 is not the same as checking it against the Node
  // the platform will run" -- and the check inherited exactly that gap
  // one level up: if the platform ignores the pin, or the pin is bumped
  // without a redeploy, every dependency verdict is computed against a
  // version that is not in production and nothing says so.
  //
  // runtime vs pinned, on the live box. They must match after a deploy;
  // if they do not, the pre-flight is answering the wrong question.
  try {
    const { deployTarget } = require('./utils/dep-check');
    const t = deployTarget();
    out.node = {
      runtime: process.versions.node,
      pinned: t ? t.version.join('.') : null,
      pin_source: t ? t.source : null,
      matches_pin: !!t && t.version.join('.') === process.versions.node,
    };
  } catch (e) {
    out.node = { runtime: process.versions.node, error: String(e && e.message) };
  }
  try {
    const { q, db } = require('./db/schema');
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const rows = db.prepare(
      "SELECT game_id, market_away_ml, market_home_ml, market_total, "
      + "       ml_source, total_source, odds_locked_at "
      + "  FROM game_log WHERE game_date = ? ORDER BY game_id"
    ).all(today);
    const mlPriced     = rows.filter(r => r.market_away_ml != null && r.market_home_ml != null);
    const totalsPriced = rows.filter(r => r.market_total != null);
    const mlMissing = rows
      .filter(r => r.market_away_ml == null || r.market_home_ml == null)
      .map(r => ({
        game_id: r.game_id,
        ml_source: r.ml_source,
        odds_locked_at: r.odds_locked_at,
      }));
    const totalsMissing = rows
      .filter(r => r.market_total == null)
      .map(r => ({
        game_id: r.game_id,
        total_source: r.total_source,
        market_total: r.market_total,
        odds_locked_at: r.odds_locked_at,
      }));
    out.odds_coverage = {
      date: today,
      scheduled: rows.length,
      ml_priced: mlPriced.length,
      totals_priced: totalsPriced.length,
      ml_missing: mlMissing,
      totals_missing: totalsMissing,
    };
  } catch (e) {
    out.odds_coverage_error = e && e.message || String(e);
  }
  // Batter active-roster gate stats
  // (fix/batter-woba-active-roster-gate). totalRejections counts how
  // many times getBatterWoba blocked a woba_data resolution because the
  // resolved entry's team suffix / base name wasn't in the pricing
  // team's active team_rosters role='POS'. A sustained non-zero here
  // is the signal that roster ingest went stale or a lineup source
  // started emitting off-roster names — either way, batters are
  // silently falling back to league-average. Counter accumulates over
  // process lifetime; recent[] holds the last 100 rejections for
  // triage. Both zero out on process restart.
  try {
    const { getRosterGateStats } = require('./services/model');
    if (typeof getRosterGateStats === 'function') {
      out.roster_gate = getRosterGateStats();
    }
  } catch (e) {
    out.roster_gate_error = e && e.message || String(e);
  }
  // FanGraphs woba_data freshness with escalating severity.
  //
  // Threshold history:
  //   ≤ WARN_HOURS  (30h)  → ok. Grace window covers late-cron drift.
  //   > WARN_HOURS         → status='degraded'. Model still trustworthy on
  //                          established players (per staleness analysis in
  //                          docs/fg-actuals-staleness-2026-08.md).
  //   > CRITICAL_HOURS (72h) → status='critical'. Two days of miss is now
  //                          the observed norm (upstream FG splits-leaders
  //                          returning 500 on 2026-07-31/08-01), not an
  //                          outlier. Below-gate players stay projection-only
  //                          (safe), but mid-sample players are drifting
  //                          ~15-30 wOBA points per week — total-line impact
  //                          crosses ~1 run/game for high-turnover lineups
  //                          near this bound. Ops should page here, not just
  //                          notice.
  //
  // The two-tier signal lets a monitor filter grep 'status: "critical"' for
  // pages while 'status: "degraded"' can go to a lower-urgency channel.
  try {
    const { q } = require('./db/schema');
    const EXPECTED_KEYS = [
      'bat-proj-lhp', 'bat-proj-rhp', 'pit-proj-lhb', 'pit-proj-rhb',
      'bat-act-lhp',  'bat-act-rhp',  'pit-act-lhb',  'pit-act-rhb',
    ];
    const WARN_HOURS = 30;
    const CRITICAL_HOURS = 72;
    const summary = (q.wobaKeySummary && q.wobaKeySummary.all()) || [];
    const byKey = {};
    for (const r of summary) byKey[r.data_key] = r;
    const now = Date.now();
    const per_key = {};
    const missing_keys = [];
    const stale_keys = [];      // > WARN, ≤ CRITICAL
    const critical_keys = [];   // > CRITICAL
    for (const k of EXPECTED_KEYS) {
      const r = byKey[k];
      if (!r) { missing_keys.push(k); per_key[k] = { present: false }; continue; }
      const uploadedMs = r.uploaded_at ? Date.parse(r.uploaded_at + 'Z') || Date.parse(r.uploaded_at) : null;
      const age_hours = uploadedMs ? Math.round((now - uploadedMs) / 3600000 * 10) / 10 : null;
      per_key[k] = { present: true, rows: r.row_count, uploaded_at: r.uploaded_at, age_hours };
      if (age_hours == null) continue;
      if (age_hours > CRITICAL_HOURS)      critical_keys.push({ key: k, age_hours });
      else if (age_hours > WARN_HOURS)     stale_keys.push({ key: k, age_hours });
    }
    out.woba_freshness = {
      expected: EXPECTED_KEYS.length,
      present: EXPECTED_KEYS.length - missing_keys.length,
      warn_threshold_hours: WARN_HOURS,
      critical_threshold_hours: CRITICAL_HOURS,
      missing_keys,
      stale_keys,
      critical_keys,
      per_key,
    };
    // Severity precedence: critical > degraded > (unchanged). Missing keys
    // are always critical (data path is broken, not just stale). Assigns
    // to top-level status so an ops monitor can grep once.
    const isCritical = missing_keys.length > 0 || critical_keys.length > 0;
    const isDegraded = stale_keys.length > 0;
    if (isCritical) {
      out.status = 'critical';
      out.status_reason = (out.status_reason ? out.status_reason + '; ' : '')
        + 'woba_freshness: '
        + (missing_keys.length ? missing_keys.length + ' MISSING key(s)' : '')
        + (missing_keys.length && critical_keys.length ? ', ' : '')
        + (critical_keys.length ? critical_keys.length + ' key(s) > ' + CRITICAL_HOURS + 'h' : '')
        + (stale_keys.length ? ', ' + stale_keys.length + ' key(s) > ' + WARN_HOURS + 'h' : '');
    } else if (isDegraded) {
      out.status = 'degraded';
      out.status_reason = (out.status_reason ? out.status_reason + '; ' : '')
        + 'woba_freshness: ' + stale_keys.length + ' key(s) > ' + WARN_HOURS + 'h';
    }
  } catch (e) {
    out.woba_freshness_error = e && e.message || String(e);
  }

  // Ingest freshness across every pipeline, not just the wOBA upload.
  // woba_freshness above covers ONE input; scores, pitcher logs, market
  // captures, rosters and the slate itself had no equivalent, and on
  // 2026-08-23 an eighteen-day-stale analysis copy was mistaken for a
  // production outage because there was nothing to look up. Same registry
  // the 6AM cron logs, surfaced here so the answer is one GET away.
  //
  // Severity: CRITICAL escalates status to 'critical', STALE to
  // 'degraded' -- matching the woba_freshness precedence above.
  try {
    const { checkPipelineFreshness } = require('./utils/pipeline-freshness');
    const { db } = require('./db/schema');
    const fr = checkPipelineFreshness(db);
    out.pipeline_freshness = {
      as_of: fr.asOf,
      checked: fr.rows.length,
      critical: fr.rows.filter(r => r.level === 'CRITICAL').map(r => ({
        pipeline: r.key, last: r.last, days_beyond_normal_lag: r.excess })),
      stale: fr.rows.filter(r => r.level === 'STALE').map(r => ({
        pipeline: r.key, last: r.last, days_beyond_normal_lag: r.excess })),
      per_pipeline: fr.rows,
      // MID-ERA GAPS surfaced at the top level, not only inside
      // per_pipeline, because a historical gap does NOT raise the
      // pipeline's level and would otherwise be invisible to anything
      // reading status alone. woba_data_snapshot read `ok` all season
      // while missing 2026-06-26 and 2026-07-19 outright, which silently
      // cost 30 graded games from every calibration corpus.
      mid_era_gaps: fr.rows
        .filter(r => r.gaps && (r.gaps.missingCount || r.gaps.error))
        .map(r => ({
          pipeline: r.key,
          error: r.gaps.error || undefined,
          missing_dates: r.gaps.missing ? r.gaps.missing.map(g => g.date) : undefined,
          games_lost: r.gaps.gamesLost,
          recent_count: r.gaps.recentCount,
          recent_window_days: r.gaps.recentDays,
          level: r.gaps.level,
          note: r.gaps.note,
        })),
    };
    if (fr.crit > 0) {
      out.status = 'critical';
      out.status_reason = (out.status_reason ? out.status_reason + '; ' : '')
        + 'pipeline_freshness: ' + fr.crit + ' pipeline(s) critical'
        + (fr.warn ? ', ' + fr.warn + ' stale' : '');
    } else if (fr.warn > 0) {
      if (out.status !== 'critical') out.status = 'degraded';
      out.status_reason = (out.status_reason ? out.status_reason + '; ' : '')
        + 'pipeline_freshness: ' + fr.warn + ' pipeline(s) stale';
    }
  } catch (e) {
    out.pipeline_freshness_error = e && e.message || String(e);
  }
  // Park-map coverage check. Any scheduled game whose home key doesn't
  // resolve in services/weather.js PARKS silently no_park-skips in
  // runWeatherJob — buries the failure in cron_log skip_reasons where
  // it hid for a full season on SF-home games (game_ids end in `-sf`
  // but only PARKS['sfg'] was mapped). This surfaces every unresolved
  // key across today + tomorrow so the miss can't hide again. Sets
  // status='degraded' when the list is non-empty; not critical
  // (individual game weather is degradable), but the operator should
  // know before the next slate scores.
  try {
    const { q } = require('./db/schema');
    const { PARKS } = require('./services/weather');
    const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    const tomorrow = (() => {
      const d = new Date();
      d.setDate(d.getDate() + 1);
      return d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
    })();
    const rows = (q.getGamesByDate.all(today) || []).concat(q.getGamesByDate.all(tomorrow) || []);
    const unresolvedByKey = {};
    for (const g of rows) {
      const parts = (g.game_id || '').split('-');
      const homeKey = (parts[1] || '').toLowerCase();
      if (!homeKey) continue;
      if (!PARKS[homeKey]) {
        if (!unresolvedByKey[homeKey]) unresolvedByKey[homeKey] = [];
        unresolvedByKey[homeKey].push({ game_date: g.game_date, game_id: g.game_id });
      }
    }
    const unresolvedList = Object.entries(unresolvedByKey).map(([key, games]) => ({ key, games }));
    out.park_map_gaps = {
      dates_checked: [today, tomorrow],
      total_games_checked: rows.length,
      unresolved_home_keys: unresolvedList,
    };
    if (unresolvedList.length > 0) {
      if (out.status === 'ok') out.status = 'degraded';
      out.status_reason = (out.status_reason ? out.status_reason + '; ' : '')
        + 'park_map_gaps: ' + unresolvedList.length + ' unresolved home key(s) '
        + '(' + unresolvedList.map(u => u.key + '×' + u.games.length).join(', ') + ')';
    }
  } catch (e) {
    out.park_map_gaps_error = e && e.message || String(e);
  }
  res.json(out);
});

// JSON error handler for anything under /api that escaped a route's try/catch
// (malformed JSON bodies, unhandled promise rejections bubbling up, etc).
// Express's default handler returns an HTML stack trace — clients expect JSON.
app.use('/api', (err, req, res, next) => {
  console.error('[api-error]', req.method, req.path, '-', err && err.stack || err);
  if (res.headersSent) return next(err);
  res.status(err && err.status || 500).json({
    error: err && err.message || 'Internal server error',
  });
});

// JSON 404 for unmatched /api paths — prevents falling through to the SPA
// fallback, which would return text/html and break any client doing r.json().
app.use('/api', (req, res) => {
  res.status(404).json({ error: 'Not found', path: req.path });
});

// SPA fallback — serve index.html with no-cache headers
app.get('*', (req, res) => {
  res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate');
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});
// PARK-FACTOR COMPLETENESS, at boot. (2026-08-25)
//
// The failure mode this guards is specific: a team missing from
// park_factors used to fall through to 1.0 in resolveParkFactor, and 1.0
// is the NEUTRAL PARK -- a plausible number that nothing downstream can
// distinguish from real data. resolveParkFactor now returns null and warns,
// but a NULL discovered at scrape time is already too late for tonight's
// slate, so the set is checked once at startup while someone is watching.
//
// Non-fatal by construction: it must never stop the server from serving.
try {
  const { q } = require('./db/schema');
  const pf = require('./services/park-factors');
  const byTeam = {};
  for (const r of q.listParkFactors.all()) byTeam[r.team] = r;
  const chk = pf.assertAllTeamsResolve(byTeam);
  const isEmpty = Object.keys(byTeam).length === 0;
  if (isEmpty) {
    // EMPTY and PARTIAL are different problems. Empty is expected exactly
    // once -- first boot on a new database -- and self-heals via the
    // top-up above. Partial means something wrote a subset, which the
    // ingest refuses to do, so it points at a writer outside the job.
    console.warn('[boot][park-factors] table is EMPTY -- the startup top-up will'
      + ' bootstrap it. Until it completes, newly-scraped games get a NULL'
      + ' park_factor and price as a neutral park.');
  } else if (!chk.ok) {
    console.error('[boot][park-factors] *** ' + chk.missing.length + ' of ' + chk.checked
      + ' TEAMS HAVE NO PARK FACTOR: ' + chk.missing.join(', ') + ' ***');
    console.error('[boot][park-factors]     Games at those parks will be written with a NULL'
      + ' park_factor and priced as a neutral park. Run runParkFactorsJob.');
  } else {
    const oldest = q.listParkFactors.all()
      .map(r => r.pulled_at).sort()[0] || 'unknown';
    console.log('[boot][park-factors] OK  ' + chk.checked + ' teams resolve; oldest pull '
      + String(oldest).slice(0, 10));
  }
  if (chk.suspicious && chk.suspicious.length) {
    console.warn('[boot][park-factors] exactly-1.000 from a non-manual source: '
      + chk.suspicious.join(', '));
  }
} catch (e) {
  console.warn('[boot][park-factors] check skipped (non-fatal): ' + (e && e.message));
}

app.listen(PORT, () => {
  console.log(`MLB Analyzer running on port ${PORT}`);
  startCronJobs();
  // Top-traders live lean job (display only). Off unless TOP_TRADERS_LIVE=on;
  // its state is logged here. Its passes run through the same serial job
  // queue (withMemLog = services/jobs.js _queued), so never alongside another
  // job. Scheduled here, not in services/jobs.js, which the pricing path
  // requires. See the header of services/top-traders-live.js.
  require('./services/top-traders-live').startTopTradersLive({ queued: withMemLog });

  // BOOT IS SERIAL AND DEFERRED. (2026-09-03)
  //
  // This block used to fire four fire-and-forget jobs the instant listen()
  // returned, plus a 30s-delayed prefetch that runs three more. On a 512MB
  // Render instance against a ~670MB database that is what OOM-killed the
  // service on 2026-09-02 (four instance failures 16:29-16:35 PT, one exit
  // 134). The trigger was a deploy of a script-only PR -- i.e. nothing in
  // the diff. A restart alone was enough, which is the signature of boot
  // being over budget rather than of a regression.
  //
  // Worse, the loop is SELF-SUSTAINING: every restart re-runs the same
  // heavy boot, so one bad boot becomes a crash loop with no code change
  // and no way out.
  //
  // THE MEMORY IS statsapi JSON, NOT SQLITE. runFirstPitchBackfillIfMissing
  // walks up to 400 games through the v1.1 feed/live endpoint, which
  // carries every play of a game -- megabytes of JSON per call. Four of
  // those parses alive at once is the whole budget.
  //
  // So: one job at a time, awaited, and only the roster pull runs on the
  // boot critical path. Everything else waits behind the existing delay.
  // Total network work is unchanged; peak concurrent allocation is not.

  // (a) Rosters first and alone. Everything downstream resolves names
  // against team_rosters, so a stale roster degrades the model rather than
  // just delaying a backfill. It is the one job worth the critical path.
  // Wrapped so the ONE job on the critical path is instrumented too. It was
  // the only boot job with no memory logging of any kind, which made it
  // indistinguishable from "nothing ran" in a boot-kill log.
  withMemLog('boot:roster', () => runRosterJob())
    .catch(e => console.warn('[startup-roster] failed:', e && e.message))
    .then(() => {
      // (b) Everything else, SEQUENTIALLY, after a settle delay. Each step
      // is individually non-fatal: a failure logs and the chain continues,
      // which is what the four independent .catch() calls used to buy.
      setTimeout(async () => {
        // Memory logging delegates to withMemLog so there is ONE
        // instrumentation implementation rather than a boot-local copy that
        // drifts from the cron one, and so boot jobs get the START line --
        // which is the half that names a job killed mid-flight. The catch
        // stays here: a failing step must log and let the chain continue,
        // which is what the four independent .catch() calls used to buy.
        const step = async (label, fn) => {
          try { await withMemLog('boot:' + label, fn); }
          catch (e) { console.warn('[boot-chain] ' + label + ' failed (non-fatal): '
            + (e && e.message)); }
        };

        console.log('[boot-chain] starting deferred boot work, one job at a time');

        // Park factors before anything that prices: an empty table makes
        // every park read NEUTRAL.
        await step('park-factors', () => runParkFactorsJobIfStale());

        // The heaviest job, now alone in memory rather than competing with
        // three others for the same 512MB.
        await step('first-pitch-backfill', () => runFirstPitchBackfillIfMissing());

        await step('pitcher-usage-backfill', () => runPitcherUsageBackfill());

        // TOMORROW-SLATE PREFETCH IS OFF BY DEFAULT. (2026-09-06)
        //
        // Production [job-peak] says this step peaks 387-404MB on EVERY
        // deploy, on a 512MB instance. It is the largest single allocation
        // the process makes, and it runs on a code path whose only job is
        // to warm data that two crons already fetch.
        //
        // WHAT IS LOST, stated because this is a capability being turned
        // off: after a restart, "tomorrow" in the UI stays empty until the
        // 8PM PT cron, instead of filling ~30s after boot. Nothing on
        // today's slate, nothing on pricing, nothing on signals -- the
        // today-path crons (lineups 8A + hourly 12-6P + 11P, odds
        // 8A/11A/3P/5P) are untouched. The 8PM PT tomorrow-slate prefetch
        // and the 11PM PT refresh run the SAME three calls in the same
        // order, so this is removing a duplicate, not a source.
        //
        // WHY A GATE RATHER THAN A DELETION: a deploy at 9AM PT leaves
        // tomorrow cold for eleven hours. That is a real cost on days when
        // the operator wants tomorrow warm immediately, and the env var
        // buys it back for one boot without a code change.
        //
        // Set BOOT_PREFETCH=1 in the Render dashboard to re-enable. It is
        // deliberately NOT given a committed default anywhere -- doing that
        // is how a default-off flag quietly becomes default-on.
        const BOOT_PREFETCH = process.env.BOOT_PREFETCH === '1';
        const d = new Date();
        d.setDate(d.getDate() + 1);
        const dateStr = d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
        if (!BOOT_PREFETCH) {
          console.log('[startup-prefetch] SKIPPED for ' + dateStr
            + ' (BOOT_PREFETCH not set). Peaks 387-404MB on a 512MB instance;'
            + ' the 8PM and 11PM PT crons cover the same ground.'
            + ' Set BOOT_PREFETCH=1 to re-enable.');
        } else {
        console.log('[startup-prefetch] tomorrow-slate ' + dateStr);
        await step('startup-prefetch', async () => {
          // skipChainedMorningCapture: this block already runs weather and
          // lineups for the same date, and the 7:30AM PT cron calls
          // runMorningCaptureJob directly. Chaining it here made boot run
          // odds x2, weather x2 and lineups x2 -- the boot-kill loop.
          const oddsR    = await runOddsJob(dateStr, { skipChainedMorningCapture: true });
          const weatherR = await runWeatherJob(dateStr);
          const lineupR  = await runLineupJob(dateStr);
          console.log('[startup-prefetch] ' + dateStr
            + ': odds updated ' + ((oddsR && oddsR.updated) || 0)
            + ', weather updated ' + ((weatherR && weatherR.updated) || 0)
            + ', lineups ' + ((lineupR && lineupR.gamesUpdated) || 0));
        });
        }

        console.log('[boot-chain] deferred boot work complete');
      }, 30000);
    });
});
