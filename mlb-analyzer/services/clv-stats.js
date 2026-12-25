'use strict';

// CLV aggregation service. Reads graded picks from bet_signals (the
// canonical store: bet_line / closing_line / clv / outcome / bet_locked_at
// per row) and rolls up by market, timing, and date.
//
// CLV math comes from services/clv.js (single source of truth — same
// formula the per-row bet_signals.clv values were computed against).
// Noise band is 100/sqrt(n) per the trailing backtest convention,
// expressed in the same percentage-point units as the per-row clv.
//
// Kalshi-first source labeling: the bet_signals row doesn't carry a
// "where did closing_line come from" column. Per-pick source is
// inferred by looking up the same (game_date, game_id, market_type)
// in empirical_market_captures (capture_track='gametime') and
// kalshi_*_markets_snapshot — whichever matches the row's
// closing_line value first marks the source. Falls back to 'unknown'
// if no source matches (consensus / older grading).
//
// Read-only — no writes. No model or signal-generation changes here.

const { db, q } = require('../db/schema');
const { calcCLV, americanToImplied } = require('./clv');

// ---------- helpers ----------

function noiseBandPp(n) {
  return n > 0 ? Number((100 / Math.sqrt(n)).toFixed(4)) : null;
}

function newAgg() {
  return { n_picks: 0, n_with_clv: 0, sumClv: 0, nPositive: 0,
           wins: 0, losses: 0, pushes: 0, pnl: 0 };
}
function pushPick(agg, row) {
  agg.n_picks++;
  if (row.clv != null) {
    agg.n_with_clv++;
    agg.sumClv += Number(row.clv);
    if (row.clv > 0) agg.nPositive++;
  }
  if (row.outcome === 'win')   agg.wins++;
  else if (row.outcome === 'loss') agg.losses++;
  else if (row.outcome === 'push') agg.pushes++;
  if (typeof row.pnl === 'number' && Number.isFinite(row.pnl)) agg.pnl += row.pnl;
}
function projectAgg(a) {
  return {
    n_picks:        a.n_picks,
    n_with_clv:     a.n_with_clv,
    avg_clv_pp:     a.n_with_clv > 0 ? Number((a.sumClv / a.n_with_clv).toFixed(4)) : null,
    pct_positive:   a.n_with_clv > 0 ? Number((100 * a.nPositive / a.n_with_clv).toFixed(2)) : null,
    noise_band_pp:  noiseBandPp(a.n_with_clv),
    wins:           a.wins,
    losses:         a.losses,
    pushes:         a.pushes,
    pnl:            Number(a.pnl.toFixed(2)),
  };
}

// Lock-timing bucket. day-before vs same-day from bet_locked_at vs
// game_date. ≥18 hours before game-day local midnight counts as
// day-before; anything later is same-day. Falls back to 'unknown' on
// missing lock-time.
function timingBucket(row) {
  if (!row.bet_locked_at || !row.game_date) return 'unknown';
  try {
    const locked = new Date(row.bet_locked_at);
    if (isNaN(locked.getTime())) return 'unknown';
    // game-day midnight in local time. Conservative: 18+ hours before
    // = day-before. Tighter than "calendar day prior" because
    // overnight (e.g. 2am same-day) is operationally morning-of-game.
    const gameDay = new Date(row.game_date + 'T12:00:00');
    const hoursBefore = (gameDay.getTime() - locked.getTime()) / 3600000;
    if (hoursBefore >= 18) return 'day_before';
    return 'same_day';
  } catch (e) { return 'unknown'; }
}

// Kalshi-first source detection. Per pick, look for a (game, market)
// match in empirical_market_captures gametime then kalshi_*_snapshot.
// Sourcing is best-effort: matches on closing_line value to be sure
// we're tagging the actual source not just an arbitrary close. Two
// passes per pick is fine at typical CLV-window pick counts (~100-500).
function detectClosingSource(row) {
  if (row.closing_line == null) return 'no_close';
  const mkt = (row.signal_type || '').toLowerCase();
  // Map signal_type → empirical_market_captures.market_type. Spreads
  // aren't in empirical_market_captures yet; skip Kalshi lookup for
  // them (will be 'unknown' fallback).
  const empMarketType = mkt === 'ml' ? 'ml' : (mkt === 'total' ? 'total' : null);
  if (empMarketType) {
    try {
      const gametime = db.prepare(
        "SELECT away_price_ml, home_price_ml, over_price_ml, under_price_ml "
        + "FROM empirical_market_captures "
        + "WHERE game_date=? AND game_id=? AND market_type=? AND capture_track='gametime' "
        + "ORDER BY generated_at DESC LIMIT 1"
      ).get(row.game_date, row.game_id, empMarketType);
      if (gametime) {
        const sidePrice = empMarketType === 'ml'
          ? (row.signal_side === 'home' ? gametime.home_price_ml : gametime.away_price_ml)
          : (row.signal_side === 'over' ? gametime.over_price_ml : gametime.under_price_ml);
        if (sidePrice != null && Number(sidePrice) === Number(row.closing_line)) {
          return 'kalshi_gametime';
        }
      }
    } catch (e) { /* fall through */ }
  }
  // ML kalshi snapshot fallback. Matches against away_ask_ml /
  // home_ask_ml at-or-before game_date.
  if (mkt === 'ml') {
    try {
      const snap = db.prepare(
        "SELECT away_ask_ml, home_ask_ml FROM kalshi_ml_markets_snapshot "
        + "WHERE game_date=? AND game_id=? AND snapshot_date <= ? "
        + "ORDER BY snapshot_date DESC LIMIT 1"
      ).get(row.game_date, row.game_id, row.game_date);
      if (snap) {
        const sidePrice = row.signal_side === 'home' ? snap.home_ask_ml : snap.away_ask_ml;
        if (sidePrice != null && Number(sidePrice) === Number(row.closing_line)) {
          return 'kalshi_snapshot';
        }
      }
    } catch (e) { /* fall through */ }
  }
  return 'unknown'; // consensus, manually filled, or older row
}

// ---------- main aggregation ----------

function loadRows(from, to) {
  if (!q.getSignalsByDateRange) return [];
  return q.getSignalsByDateRange.all(from, to) || [];
}

// Filter a row into the population that contributes to CLV stats:
// closing_line present (so CLV is defined) AND outcome graded (so
// PnL/wins/losses are meaningful).
function isGradedWithClose(r) {
  return r != null && r.closing_line != null && r.clv != null && r.outcome != null;
}

// Which closes count (#525). bet_signals.closing_quality is 'verified' (a
// confirmed pre-start price), 'unverified' (an assumed or unconfirmable
// close) or NULL (not classified). By default only 'verified' counts;
// includeUnverified counts every close. Either way the split is reported,
// so the number a filter removed is on the page, not hidden.
function splitByClosingQuality(rows, includeUnverified) {
  const counted = [], excluded = { unverified: 0, unclassified: 0, total: 0 };
  for (const r of rows) {
    if (includeUnverified || r.closing_quality === 'verified') { counted.push(r); continue; }
    if (r.closing_quality === 'unverified') excluded.unverified++; else excluded.unclassified++;
    excluded.total++;
  }
  return { counted, excluded };
}
function closingQualityBlock(rows, includeUnverified) {
  const all = { verified: 0, unverified: 0, unclassified: 0 };
  for (const r of rows) {
    if (r.closing_quality === 'verified') all.verified++;
    else if (r.closing_quality === 'unverified') all.unverified++;
    else all.unclassified++;
  }
  const { excluded } = splitByClosingQuality(rows, includeUnverified);
  return {
    include_unverified: !!includeUnverified,
    basis: includeUnverified ? 'all closes (verified, unverified and unclassified)' : 'verified closes only',
    bets_with_close: rows.length,
    by_quality: all,
    excluded,
  };
}

function buildClvStats(opts) {
  const from = opts.from;
  const to   = opts.to;
  const includeSourceDetection = opts.includeSourceDetection !== false;
  const includeUnverified = !!opts.includeUnverified;

  const rows = loadRows(from, to);
  const withClose = rows.filter(isGradedWithClose);
  const eligible = splitByClosingQuality(withClose, includeUnverified).counted;

  // Headline aggregate
  const overall = newAgg();
  // By market_type
  const byMarket = { ml: newAgg(), total: newAgg(), spread: newAgg(), other: newAgg() };
  // By timing
  const byTiming = { day_before: newAgg(), same_day: newAgg(), unknown: newAgg() };
  // Source-detection counts (per-pick lookup is gated to avoid
  // hammering at large windows — capped at 1000 picks).
  const sourceCounts = { kalshi_gametime: 0, kalshi_snapshot: 0, unknown: 0, no_close: 0 };
  let sourceChecked = 0;

  for (const r of eligible) {
    pushPick(overall, r);
    const mkt = (r.signal_type || '').toLowerCase();
    if (byMarket[mkt]) pushPick(byMarket[mkt], r);
    else pushPick(byMarket.other, r);
    pushPick(byTiming[timingBucket(r)], r);
    if (includeSourceDetection && sourceChecked < 1000) {
      const src = detectClosingSource(r);
      sourceCounts[src] = (sourceCounts[src] || 0) + 1;
      sourceChecked++;
    }
  }

  // Daily time series — sumClv / n per game_date, sorted ascending so
  // a UI chart can plot left-to-right. Surfaces both per-day CLV and
  // a running cumulative average for trend visibility.
  const byDate = new Map();
  for (const r of eligible) {
    let d = byDate.get(r.game_date);
    if (!d) { d = newAgg(); byDate.set(r.game_date, d); }
    pushPick(d, r);
  }
  const dates = Array.from(byDate.keys()).sort();
  let cumN = 0, cumSum = 0;
  const timeSeries = [];
  for (const d of dates) {
    const a = byDate.get(d);
    cumN += a.n_with_clv;
    cumSum += a.sumClv;
    timeSeries.push({
      date: d,
      n_picks: a.n_picks,
      n_with_clv: a.n_with_clv,
      avg_clv_pp: a.n_with_clv > 0 ? Number((a.sumClv / a.n_with_clv).toFixed(3)) : null,
      cumulative_avg_clv_pp: cumN > 0 ? Number((cumSum / cumN).toFixed(3)) : null,
      cumulative_n_with_clv: cumN,
    });
  }

  // Forward-honest BsR with/without — wired to call the existing
  // backtest harness in forward-honest mode. Now returns a live
  // accumulation status panel (fix/clv-bsr-status-panel) so the CLV
  // tab can render:
  //   - snapshot days accumulated vs the 60-day gate
  //   - forward games scored vs the ~500-game target
  //   - provisional CLV-with vs CLV-without and accuracy delta
  //     (labeled small-sample / noise until gate met)
  //   - re-check window derived from first_snapshot_date + 60d
  // Even in the pre-gate empty state, snapshot_coverage.n_snapshot_days
  // is surfaced so the tab shows "N/60 days" from day zero rather than
  // a bare "no data yet" placeholder.
  const DAYS_TARGET  = 60;
  const GAMES_TARGET = 500;
  const RECHECK_LEN_DAYS = 30;   // 30d evaluation window once gate is met

  // Given a first snapshot_date, project the re-check window:
  //   from = first + 60 days (gate met)
  //   to   = from + 30 days (evaluation lookback for verdict)
  // Returns null if first_snapshot_date is absent (clock hasn't started).
  function projectRecheckWindow(firstSnapshotDate) {
    if (!firstSnapshotDate) return null;
    const t = Date.parse(firstSnapshotDate);
    if (isNaN(t)) return null;
    const gateMet = new Date(t + DAYS_TARGET * 86400000);
    const end     = new Date(gateMet.getTime() + RECHECK_LEN_DAYS * 86400000);
    const iso = (d) => d.toISOString().slice(0, 10);
    return { from: iso(gateMet), to: iso(end) };
  }

  let bsrWithWithout = null;
  try {
    const { runBaserunningBacktest } = require('./baserunning-backtest');
    const bt = runBaserunningBacktest({
      fromDate: from, toDate: to,
      level: 'player', window: 'trailing', forwardHonest: true,
    });
    // Populated path: bt.clv is present; snapshot_coverage is on the
    // backtest response's baserunning_coverage sub-object.
    //
    // NOTE on field-name inconsistency in baserunning-backtest.js: the
    // pre-flight empty-path shape uses `n_snapshot_days` (line ~501)
    // while the populated main-path shape uses `n_snapshot_days_total`
    // (line ~892). Read both — the `_total` form wins when present,
    // else fall back to `n_snapshot_days` for the pre-flight shape.
    // Pre-fix this mismatch was silently returning 0 on production
    // even with ~17 snapshot days accumulated, while first_snapshot_date
    // + games_scored came through correctly.
    if (bt && bt.clv && bt.baserunning_coverage) {
      const cov = bt.baserunning_coverage.snapshot_coverage || {};
      const daysAccumulated = (cov.n_snapshot_days_total != null)
        ? cov.n_snapshot_days_total
        : (cov.n_snapshot_days || 0);
      const gateMet = daysAccumulated >= DAYS_TARGET;
      bsrWithWithout = {
        without:            bt.clv.without,
        with:               bt.clv.with,
        bet_set_diff:       bt.clv.bet_set_diff,
        accuracy:           bt.accuracy || null,
        games_scored:       bt.games_scored != null ? bt.games_scored : 0,
        games_target:       GAMES_TARGET,
        snapshot_coverage:  cov,
        days_accumulated:   daysAccumulated,
        days_target:        DAYS_TARGET,
        gate_met:           gateMet,
        recheck_window:     projectRecheckWindow(cov.first_snapshot_date),
        provisional:        !gateMet,   // true → UI must label "small sample / noise until gate met"
        status_note:        gateMet
          ? 'Forward-honest snapshot mode — gate MET. Verdict window open; watch the delta bands and set the disposition.'
          : 'Forward-honest snapshot mode. CLV typically needs 60-90 days to clear the noise band, given baserunning nudges only a few bets across the emit threshold per cycle. Set the clock, don\'t watch it.',
      };
    } else if (bt && bt.bias_warning && /snapshot/i.test(bt.bias_warning)) {
      // Pre-gate empty path: no snapshot rows yet. Still return the
      // structured accumulation fields so the tab can render N/60 = 0.
      const cov = bt.snapshot_coverage || { n_snapshot_days: 0, first_snapshot_date: null, last_snapshot_date: null };
      bsrWithWithout = {
        empty:              true,
        reason:             bt.bias_warning,
        snapshot_coverage:  cov,
        days_accumulated:   cov.n_snapshot_days || 0,
        days_target:        DAYS_TARGET,
        gate_met:           false,
        games_scored:       0,
        games_target:       GAMES_TARGET,
        recheck_window:     projectRecheckWindow(cov.first_snapshot_date),
        provisional:        true,
        status_note:        'Forward-honest snapshot hook live but no data yet. Accumulating toward the ' + DAYS_TARGET + '-day gate.',
      };
    }
  } catch (e) {
    bsrWithWithout = {
      empty:           true,
      reason:          'forward-honest hook failed: ' + e.message,
      days_accumulated: 0,
      days_target:     DAYS_TARGET,
      gate_met:        false,
      games_scored:    0,
      games_target:    GAMES_TARGET,
      provisional:     true,
      status_note:     'Forward-honest hook error — see .reason.',
    };
  }

  return {
    window: { from, to },
    description: 'CLV aggregation from bet_signals. CLV = (close_implied_prob − bet_implied_prob) × 100, in percentage points. Noise band = 100/sqrt(n_with_clv). Inside the band is not-yet-meaningful.',
    closing_quality: closingQualityBlock(withClose, includeUnverified),
    overall: projectAgg(overall),
    by_market: {
      ml:     projectAgg(byMarket.ml),
      total:  projectAgg(byMarket.total),
      spread: projectAgg(byMarket.spread),
      other:  projectAgg(byMarket.other),
    },
    by_timing: {
      day_before: projectAgg(byTiming.day_before),
      same_day:   projectAgg(byTiming.same_day),
      unknown:    projectAgg(byTiming.unknown),
      timing_basis: 'lock ≥18h before game_day noon = day_before; else same_day; missing bet_locked_at = unknown',
    },
    time_series: timeSeries,
    closing_line_source: includeSourceDetection ? {
      detected_picks: sourceChecked,
      counts: sourceCounts,
      precedence: 'Kalshi-first: empirical_market_captures (gametime) → kalshi_ml_markets_snapshot → unknown (consensus / older grading / spread market). Spread picks fall to unknown until empirical_market_captures gains a spread track.',
    } : null,
    bsr_with_without: bsrWithWithout,
    interpretation: 'Headline avg_clv_pp inside its noise_band_pp = not-yet-meaningful sample. Day-before timing is the live positive signal per the prior handoff (CLV up, ROI still negative). Use cumulative_avg_clv_pp in the time series to watch for turns.',
  };
}

// Logged-bet CLV block for GET /api/backtest?mode=logged (2026-08-23).
//
// Distinct from buildClvStats: that one owns the CLV tab over a date
// range; this one summarises an already-selected set of logged rows the
// backtest route has in hand, so it does no querying of its own beyond
// optional provenance detection.
//
// PROVENANCE SEGMENTATION IS THE POINT. GET /api/backtest backfills
// closing_line = market_line for resolved signals lacking one
// (routes/api.js), and for a locked row market_line is frozen at lock
// time. So a row where closing_line === market_line is measuring
// "did I beat the line the card showed me", NOT "did I beat the close".
// Both are useful; averaging them together is not. 211 of 273 rows were
// in the backfilled bucket as of 2026-08-23 (+0.356pp) against 62
// genuine captures (+2.218pp), so pooling understates real CLV by ~3x.
// See docs/one-click-bet-logging-design-2026-08-23.md.
//
// `closing_line !== market_line` is a PROXY for genuine capture, not
// true provenance — a real close that happens to equal the frozen
// market_line is misfiled as backfilled. detectClosingSource() does the
// real thing against the capture tables; it is used when
// opts.detectSource is set, and is capped by the caller.
function buildLoggedBetClv(rows, opts) {
  const o = opts || {};
  const mk = () => ({ n: 0, clvSum: 0, wins: 0, losses: 0, betImpliedSum: 0, closeImpliedSum: 0 });
  const roll = (a) => {
    if (!a.n) return null;
    const decided = a.wins + a.losses;
    return {
      n: a.n,
      mean_clv_pp: Math.round((a.clvSum / a.n) * 1000) / 1000,
      wins: a.wins,
      losses: a.losses,
      win_rate_pct: decided ? Math.round((a.wins / decided) * 10000) / 100 : null,
      // Breakeven implied by the price actually taken, and by the close.
      // Actual win rate above bet_implied means the bet beat its own
      // price; above close_implied means it beat the closing price.
      bet_implied_pct: Math.round((a.betImpliedSum / a.n) * 10000) / 100,
      close_implied_pct: Math.round((a.closeImpliedSum / a.n) * 10000) / 100,
    };
  };

  const overall = mk();
  const byProvenance = { genuine_capture: mk(), backfilled_from_market: mk() };
  const byTiming = { day_before: mk(), same_day: mk(), unknown: mk() };
  const bySource = {};
  const picks = [];

  // Verified closes only unless o.includeUnverified (#525), as on the CLV tab.
  const withClose = rows.filter(r => r.signal_type === 'ML' && r.clv != null && r.bet_line != null && r.closing_line != null);
  const counted = new Set(splitByClosingQuality(withClose, o.includeUnverified).counted);

  for (const r of rows) {
    // CLV is ML-only by design (see routes/api.js: Total CLV is NULLed).
    if (r.signal_type !== 'ML') continue;
    if (r.clv == null || r.bet_line == null || r.closing_line == null) continue;
    if (!counted.has(r)) continue;
    // PROVENANCE: prefer the audit tags (2026-08-23) over the old heuristic.
    // The heuristic -- closing_line === market_line means backfilled -- gets
    // two classes wrong: a re-derived close that happens to equal market_line
    // reads as backfilled, and a genuinely captured flat line does too. The
    // tags are authoritative: set_closing_line / rederived_closing_line /
    // observed_no_audit are OBSERVED, backfilled_closing_line is ASSUMED.
    // Falls back to the heuristic when no id map is supplied.
    // A 'verified' close (#525) is a confirmed pre-start price, whatever its
    // audit trail says: the clv-repair route corrects some backfilled rows.
    const provenance = o.observedIds
      ? (o.observedIds.has(r.id) || r.closing_quality === 'verified' ? 'genuine_capture' : 'backfilled_from_market')
      : ((Number(r.closing_line) === Number(r.market_line))
          ? 'backfilled_from_market' : 'genuine_capture');
    const timing = timingBucket(r);
    const betImp = americanToImplied(Number(r.bet_line));
    const closeImp = americanToImplied(Number(r.closing_line));
    const bump = (a) => {
      a.n++;
      a.clvSum += Number(r.clv);
      if (r.outcome === 'win') a.wins++;
      else if (r.outcome === 'loss') a.losses++;
      a.betImpliedSum += betImp;
      a.closeImpliedSum += closeImp;
    };
    bump(overall);
    bump(byProvenance[provenance]);
    bump(byTiming[timing] || byTiming.unknown);

    let source = null;
    if (o.detectSource) {
      try { source = detectClosingSource(r); } catch (e) { source = null; }
      if (source) {
        if (!bySource[source]) bySource[source] = mk();
        bump(bySource[source]);
      }
    }
    picks.push({
      game_date: r.game_date, game_id: r.game_id, signal_side: r.signal_side,
      bet_line: r.bet_line, closing_line: r.closing_line, market_line: r.market_line,
      clv: r.clv, outcome: r.outcome, pnl: r.pnl,
      provenance, timing, closing_source: source,
    });
  }

  const proj = (m) => {
    const out = {};
    for (const k of Object.keys(m)) out[k] = roll(m[k]);
    return out;
  };
  return {
    closing_quality: closingQualityBlock(withClose, o.includeUnverified),
    overall: roll(overall),
    by_provenance: proj(byProvenance),
    by_timing: proj(byTiming),
    by_closing_source: o.detectSource ? proj(bySource) : null,
    picks,
    note: 'provenance is a proxy: closing_line === market_line implies the '
        + 'GET /api/backtest backfill rather than a captured close. Pooling '
        + 'the two buckets mixes beat-the-close with beat-the-card.',
  };
}

module.exports = { buildClvStats, buildLoggedBetClv, calcCLV, timingBucket, detectClosingSource, splitByClosingQuality };
