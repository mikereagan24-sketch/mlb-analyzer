// jobs.js v2026-04-12T19:57:39.540Z
// File encoding: UTF-8 (do not save as Windows-1252)
const cron = require('node-cron');
const crypto = require('crypto');
const { q, db } = require('../db/schema');
const { FRV_MIN_OUTS, fetchLineups, fetchLineupsRaw, parseLineupsHtml, fetchScores, fetchScoresRaw, parseScoresJson, fetchKalshiDirect, makeGameId, fetchActiveRosters, fetchSeasonRosters, fetchCatcherFraming, fetchCatcherFramingHistorical, fetchFieldingFrv, fetchSchedule, pickVenueOverride } = require('./scraper');
const { fetchTeamBaserunning, fetchPlayerBaserunning, fetchPlayerBaserunningTrailing } = require('./fangraphs');
const { getKalshiMlbLines, getKalshiMlbTotals, getKalshiMlbSpreads, kalshiTakerFeeRate } = require('./kalshi');
const { getPolymarketMlbLines, polyTakerFeeRate } = require('./polymarket');
const empiricalSpreadEdge = require('./empirical-spread-edge');
const { runModel, getSignals, calcPnl, calcRunlinePnl, buildSpStartIndex, forecastSpIP, VENUE_ID_OVERRIDES, buildWobaIndex } = require('./model');
const { fetchParkWind } = require('./weather');
const { normName, stripSfx, fuzzyLookup } = require('../utils/names');
const { PA_WEIGHTS_DEFAULT } = require('../utils/pa-weights');
// One definition of the season roster, shared with the harness so the two
// cannot answer "is this player on this team" differently.
const { seasonRosterSet } = require('./season-roster');
const { calcCLV, clvForSignal } = require('./clv');
const { writeSnapshot } = require('./snapshot');
const { retryTransient } = require('../utils/transient-retry');
const { mlCrossCheck, normVenue, depthForSignal } = require('../utils/price-source');
const { checkMarketMLPairSanity, isSaneSpreadPrice } = require('../utils/market-sanity');
const {
  parseEtWallClockStringMin,
  parseKalshiHhmmMin,
  parseIsoToEtMin,
  countGamesBetween,
  checkSourceAssignment,
} = require('../utils/dh-assignment-guard');
const { gameIdFor } = require('../utils/statsapi-ids');

// Cohort assignment by game_date. Shared by processGameSignals (auto-
// emitted signals) AND routes/api.js POST /signals/manual (manual bet
// log). Prior to hoisting, /signals/manual hardcoded 'v3', so every
// manually-logged bet since April was tagged v3 regardless of the true
// epoch — invisible under any default cohort filter. See
// docs/locked-bet-visibility-fix-2026-07-06.md.
//
// Boundaries match db/schema.js one-shot migrations exactly. Update in
// lockstep at each cohort cutover.
function cohortForGameDate(game_date) {
  return game_date >= '2026-07-06' ? 'v7'
    : game_date >= '2026-05-30' ? 'v6'
    : game_date >= '2026-05-20' ? 'v5'
    : game_date >= '2026-05-12' ? 'v4'
    : game_date < '2026-04-24' ? 'v3-pretuning' : 'v3';
}

// Venue-aware signal edges (feat/venue-aware-signals; consolidated
// with feat/venue-comparison-resilience, 2026-07-10). Previously kept a
// per-jobs.js 60s Map cache duplicating what routes/api.js had. Owner's
// Part 1 ruling: route + odds-cron tail + matchup-tab must share one
// upstream fetch pair per (date, opts) window. Both callers now route
// through services/odds-comparison.runComparisonCached which owns the
// shared cache + in-flight-promise dedup. This function stays as a
// thin adapter that reshapes the { rows: [...] } response into the
// rowsByGid map processGameSignals + refreshSignalBaselines want.
async function _fetchVenueSlateCached(game_date) {
  const { runComparisonCached } = require('./odds-comparison');
  try {
    const res = await runComparisonCached(game_date, {});
    const rowsByGid = {};
    for (const r of (res.rows || [])) if (r.game_id) rowsByGid[r.game_id] = r;
    return rowsByGid;
  } catch (e) {
    console.warn('[venue-aware] runComparisonCached failed for ' + game_date + ': ' + e.message);
    return {};
  }
}

// Shared snapshot lookup (fix/venue-lazy-fetch-and-content-guard, 2026-07-10).
// Both processGameSignals and refreshSignalBaselines need to fall back to
// the last-good pregame venue snapshot when the live comparison is
// unavailable — same tier discipline in both call paths kills the
// ping-pong bug where processGameSignals wrote tier-3 (no venue) while
// refreshSignalBaselines wrote tier-1 (from live), flipping the row
// back and forth on every cron cycle.
//
// Age gate matches refreshSignalBaselines' SNAPSHOT_FRESH_MAX_MS default:
// 30 minutes. Beyond that, snapshot is too old to be considered tier-1
// and the caller falls through to lower tiers.
const _SNAPSHOT_FRESH_MAX_MS_DEFAULT = 30 * 60 * 1000;
let _snapPrepared = null;
function _loadFreshSnapshotForGid(game_date, game_id, maxAgeMs) {
  if (!_snapPrepared) {
    try {
      _snapPrepared = db.prepare(
        "SELECT snapshot_at, snapshot_json FROM venue_comparison_snapshot "
      + "WHERE game_date=? AND game_id=?"
      );
    } catch (e) { return null; }
  }
  const s = _snapPrepared.get(game_date, game_id);
  if (!s) return null;
  try {
    const ageMs = Date.now() - new Date(s.snapshot_at).getTime();
    if (ageMs > (maxAgeMs || _SNAPSHOT_FRESH_MAX_MS_DEFAULT)) return null;
    const parsed = JSON.parse(s.snapshot_json);
    parsed._snapshot_at = s.snapshot_at;
    parsed._snapshot_age_ms = ageMs;
    return parsed;
  } catch (e) { return null; }
}

// Lineup content hash (fix/venue-lazy-fetch-and-content-guard, 2026-07-10).
// Digests the game_log fields that materially affect processGameSignals'
// output — lineup JSON per side plus lineup_status per side (projected vs
// confirmed can swing the model even when the batter list is identical).
//
// Used by the refreshSignalBaselines staleness guard: instead of skipping
// on the timestamp `lineups_quality_at > rowStamp` (which trips whenever
// RotoWire re-serves the same lineup, freezing the row on stale data),
// the guard now compares the stored hash on bet_signals against the
// current game_log hash. Skip only when they differ — meaning a real
// content change is inbound and processGameSignals is about to rewrite
// model_line, so refreshing market_line here would produce a mismatched
// edge_pct in the interim.
//
// Nulls collapse to empty strings so a lineup that hasn't populated yet
// still produces a stable hash rather than throwing.
function _computeLineupHash(gl) {
  if (!gl) return null;
  const parts = [
    gl.away_lineup_json || '',
    gl.home_lineup_json || '',
    gl.away_lineup_status || '',
    gl.home_lineup_status || '',
  ];
  return crypto.createHash('sha1').update(parts.join('|')).digest('hex').slice(0, 16);
}

// Pick the venue-best net American ML for a side, respecting the fillable-
// at-stake guard. Returns {ml, venue} on success, or null if neither venue
// qualifies (caller falls back to Kalshi-direct with venue_stale=1).
function _pickBestML(rowForGame, side) {
  if (!rowForGame) return null;
  const P = rowForGame.poly && rowForGame.poly[side];
  const K = rowForGame.kalshi && rowForGame.kalshi[side];
  const polyOK = P && P.net_american != null && !P.partial;
  const kalOK  = K && K.net_american != null && !K.partial;
  if (!polyOK && !kalOK) return null;
  if (polyOK && !kalOK)  return { ml: P.net_american, venue: 'poly' };
  if (kalOK && !polyOK)  return { ml: K.net_american, venue: 'kalshi' };
  // Both eligible — higher net_american = better for the bettor.
  return P.net_american >= K.net_american
    ? { ml: P.net_american, venue: 'poly' }
    : { ml: K.net_american, venue: 'kalshi' };
}

// Pacific-Time date helpers (app is Pacific-based now). Neutral names on
// purpose — if the app's canonical TZ ever shifts again, only these three
// function bodies need updating, not every call site.
function todayStr() {
  return new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}
function yesterdayStr() {
  const d = new Date();
  d.setDate(d.getDate() - 1);
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}
function tomorrowStr() {
  const d = new Date();
  d.setDate(d.getDate() + 1);
  return d.toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
}
// PT-anchored "YYYY-MM-DD HH:MM:SS" timestamp. Used by the empirical-
// spread / morning-capture writers so generated_at / opened_at /
// graded_at columns match the rest of the project's PT convention
// (snapshot tables, todayStr/tomorrowStr above) rather than the UTC
// that SQLite's datetime('now') and JS toISOString() default to.
//
// 'sv-SE' is the trick: that locale formats as YYYY-MM-DD HH:MM:SS
// natively, identical on-disk shape to what we wrote before — only the
// wall-clock anchor changes.
//
// [tz cutover: 2026-06-08] — Rows written before this fix are UTC.
// Rows written after are PT. The two coexist; PK-component
// generated_at values are NOT rewritten. The eventual ROI / window
// readout must apply the offset for rows with game_date <= cutover.
function nowPtIso() {
  return new Date().toLocaleString('sv-SE', { timeZone: 'America/Los_Angeles' });
}

const { getDefaults: _settingsDefaults } = require('./settings-schema');

function getSettings() {
  const rows = q.getAllSettings.all();
  const s = {};
  rows.forEach(r => { s[r.key] = r.value; });
  // Use Number() and ?? so 0 is valid (|| would replace 0 with default)
  // Treat null/undefined/empty-string as missing so an accidentally-blanked
  // form field falls back to the default instead of Number('')===0 silently
  // zeroing out load-bearing params (e.g. RELIEF_WEIGHT → no bullpen at all).
  const num = (key, def) => {
    const raw = s[key];
    if (raw == null || raw === '') return def;
    const v = Number(raw);
    return isNaN(v) ? def : v;
  };
  // Defaults sourced from services/settings-schema.js for keys it covers; the
  // schema is the single source of truth so a server boot against an empty
  // app_settings table runs with the same numbers the validator enforces.
  // Keys the schema doesn't enumerate (FAV_ADJ, DOG_ADJ, MIN_PA, etc.) keep
  // their inline defaults below.
  const _DFL = _settingsDefaults();
  const _d = (key, fallback) => (_DFL[key] !== undefined ? _DFL[key] : fallback);
  return {
    RUN_MULT:       num('run_mult',          _d('run_mult', 48)),
    HFA_BOOST:      num('hfa_boost',         _d('hfa_boost', 0.02)),
    FAV_ADJ:        num('fav_adj', 0),
    DOG_ADJ:        num('dog_adj', 0),
    W_PIT:          num('w_pit',             _d('w_pit', 0.5)),
    W_BAT:          num('w_bat',             _d('w_bat', 0.5)),
    W_PROJ:         num('w_proj',            _d('w_proj', 0.65)),
    W_ACT:          num('w_act',             _d('w_act', 0.35)),
    // Continuous-edge thresholds (feat/continuous-edge-score). The
    // legacy ml_/tot_ lean/value/3star tier keys are gone; getSignals
    // now reads SIGNAL_EMIT_FLOOR_PP only. The UI_HIGHLIGHT_*
    // settings are read separately by the UI via /api/settings — the
    // model does not consume them.
    SIGNAL_EMIT_FLOOR_PP: num('signal_emit_floor_pp', _d('signal_emit_floor_pp', 0.01)),
    SP_WEIGHT:      num('sp_weight',         _d('sp_weight', 0.77)),
    RELIEF_WEIGHT:     num('relief_weight',     _d('relief_weight', 0.23)),
    // Hand-conditional SP_WEIGHT (feat/sp-weight-hand-conditional).
    // Previously NOT surfaced here — the SAME defect class as
    // CATCHER_FRAMING_ENABLED below, which carries the same note.
    // model.js:763 read settings.USE_HAND_CONDITIONAL_SP_WEIGHT as
    // undefined, so `!!undefined` made the flag permanently false and NO
    // app_settings value could enable it. SP_WEIGHT_R / SP_WEIGHT_L were
    // unmapped too, so model.js fell back to its hardcoded 0.865 / 0.649
    // and the operator-tuned sp_weight_l=0.7 sitting in app_settings had
    // never taken effect on anything.
    //
    // Wiring these is byte-identical on the LIVE pricing path while
    // use_hand_conditional_sp_weight is false: with the flag off,
    // model.js uses the scalar SP_WEIGHT for the chosen path and the
    // hand-conditional values only for the SHADOW (alt) comparison. So
    // this changes shadow deltas, not prices. Verified, not assumed —
    // see docs/getsettings-whitelist-audit-2026-08-23.md.
    USE_HAND_CONDITIONAL_SP_WEIGHT: (function() {
      const raw = s['use_hand_conditional_sp_weight'];
      if (raw == null) return _d('use_hand_conditional_sp_weight', false);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
    SP_WEIGHT_R:       num('sp_weight_r',       _d('sp_weight_r', 0.865)),
    SP_WEIGHT_L:       num('sp_weight_l',       _d('sp_weight_l', 0.649)),
    SP_PIT_WEIGHT:     num('sp_pit_weight',     _d('sp_pit_weight', 0.80)),
    RELIEF_PIT_WEIGHT: num('relief_pit_weight', _d('relief_pit_weight', 0.20)),
    BP_STRONG_WEIGHT_R: num('bp_strong_weight_r', _d('bp_strong_weight_r', 0.55)),
    BP_WEAK_WEIGHT_R:   num('bp_weak_weight_r',   _d('bp_weak_weight_r',   0.45)),
    BP_STRONG_WEIGHT_L: num('bp_strong_weight_l', _d('bp_strong_weight_l', 0.35)),
    BP_WEAK_WEIGHT_L:   num('bp_weak_weight_l',   _d('bp_weak_weight_l',   0.65)),
    BULLPEN_AVG:    num('bullpen_avg',       _d('bullpen_avg', 0.318)),
    WOBA_BASELINE:  num('woba_baseline',     _d('woba_baseline', 0.230)),
    PYTH_EXP:       num('pyth_exp',          _d('pyth_exp', 1.83)),
    WIND_SCALE:     num('wind_scale',        2.0),
    TOT_SLOPE:      num('tot_slope',         _d('tot_slope', 0.08)),
    MIN_PA:         num('min_pa',         60),
    MIN_BF:         num('min_bf',         100),
    // Bullpen-side actuals-blend gate. Separate from SP-facing MIN_BF because
    // RPs rarely reach 100 BF vs one handedness. Default 50 (schema).
    BULLPEN_MIN_BF: num('bullpen_min_bf', _d('bullpen_min_bf', 50)),
    // Downweight rostered RPs by (1 − start_BF_fraction) in the pool mean —
    // strips opener/bulk pollution. TEXT-coerced boolean like the other
    // toggles above. Default true (schema) — set to 'false' for byte-identical.
    BULLPEN_DOWNWEIGHT_STARTERS: (function() {
      const raw = s['bullpen_downweight_starters'];
      if (raw == null) return _d('bullpen_downweight_starters', true);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
    // Bullpen-specific proj/act blend (Path B). Defaults 0.25/0.75. Null →
    // fall back to the global W_PROJ/W_ACT so legacy DBs without these rows
    // stay byte-identical.
    BULLPEN_W_PROJ: num('bullpen_w_proj', _d('bullpen_w_proj', 0.25)),
    BULLPEN_W_ACT:  num('bullpen_w_act',  _d('bullpen_w_act',  0.75)),
    // Venue-aware signal edges (feat/venue-aware-signals). Default OFF —
    // when ON, market_line is sourced from services/odds-comparison.js
    // winner (fillable-at-stake guarded) and the emitted row is tagged
    // with price_venue. Cohort stays v7 per the 2026-07-08 amendment.
    SIGNAL_VENUE_AWARE_ENABLED: (function() {
      const raw = s['signal_venue_aware_enabled'];
      if (raw == null) return _d('signal_venue_aware_enabled', false);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
    BAT_DFLT_START: num('bat_dflt_start', 0.315),
    BAT_DFLT_OPP:   num('bat_dflt_opp',  0.320),
    UNKNOWN_PITCHER_WOBA: num('unknown_pitcher_woba', 0.335),
    PA_WEIGHTS:        (function(){
      // Fallback: utils/pa-weights.js, the one shared default (#485 follow-up).
      var raw = s['pa_weights'] || JSON.stringify(PA_WEIGHTS_DEFAULT);
      try {
        var parsed = JSON.parse(raw);
        if (Array.isArray(parsed) && parsed.length === 9 && parsed.every(function(x){return typeof x === 'number' && !isNaN(x);})) return parsed;
      } catch(e) {}
      return PA_WEIGHTS_DEFAULT.slice();
    })(),
    WP_CLAMP_LO:       num('wp_clamp_lo',       _d('wp_clamp_lo', 0.25)),
    WP_CLAMP_HI:       num('wp_clamp_hi',       _d('wp_clamp_hi', 0.75)),
    TOT_PROB_LO:       num('tot_prob_lo',       _d('tot_prob_lo', 0.20)),
    TOT_PROB_HI:       num('tot_prob_hi',       _d('tot_prob_hi', 0.80)),
    MARKET_TOTAL_DFLT: num('market_total_dflt', _d('market_total_dflt', 8.5)),
    BAT_DFLT_R_VS_RHP: num('bat_dflt_r_vs_rhp', 0.305),
    BAT_DFLT_R_VS_LHP: num('bat_dflt_r_vs_lhp', 0.325),
    BAT_DFLT_L_VS_RHP: num('bat_dflt_l_vs_rhp', 0.330),
    BAT_DFLT_L_VS_LHP: num('bat_dflt_l_vs_lhp', 0.290),
    BAT_DFLT_S_VS_RHP: num('bat_dflt_s_vs_rhp', 0.322),
    BAT_DFLT_S_VS_LHP: num('bat_dflt_s_vs_lhp', 0.308),
    PIT_DFLT_R_VS_LHB: num('pit_dflt_r_vs_lhb', 0.320),
    PIT_DFLT_R_VS_RHB: num('pit_dflt_r_vs_rhb', 0.295),
    PIT_DFLT_L_VS_LHB: num('pit_dflt_l_vs_lhb', 0.285),
    PIT_DFLT_L_VS_RHB: num('pit_dflt_l_vs_rhb', 0.330),
    // Phase 2 opener-aware weights + flag. The flag is stored as TEXT
    // in app_settings (the table is TEXT-only) so we coerce to a real
    // boolean here; processGameSignals then routes signals to whichever
    // model output the flag selects.
    OPENER_PIT_WEIGHT:        num('opener_pit_weight',         _d('opener_pit_weight', 0.15)),
    BULK_PIT_WEIGHT:          num('bulk_pit_weight',           _d('bulk_pit_weight', 0.60)),
    OPENER_RELIEF_PIT_WEIGHT: num('opener_relief_pit_weight',  _d('opener_relief_pit_weight', 0.25)),
    QUICK_HOOK_FACTOR:        num('quick_hook_factor',         _d('quick_hook_factor', 0.90)),
    USE_OPENER_LOGIC: (function() {
      const raw = s['use_opener_logic'];
      if (raw == null) return _d('use_opener_logic', false);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
    // Catcher framing run-environment adjustment. Previously NOT surfaced
    // here, which left settings.CATCHER_FRAMING_ENABLED undefined — the
    // feature could never actually activate. Now wired so flipping the
    // setting takes effect. Boolean coerced from TEXT like USE_OPENER_LOGIC.
    CATCHER_FRAMING_ENABLED: (function() {
      const raw = s['catcher_framing_enabled'];
      if (raw == null) return _d('catcher_framing_enabled', false);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
    CATCHER_FRAMING_MUTE:             num('catcher_framing_mute',             _d('catcher_framing_mute', 0.5)),
    CATCHER_FRAMING_ABS_FACTOR:       num('catcher_framing_abs_factor',       _d('catcher_framing_abs_factor', 0.80)),
    CATCHER_FRAMING_MIN_PITCHES_2026: num('catcher_framing_min_pitches_2026', _d('catcher_framing_min_pitches_2026', 750)),
    CATCHER_FRAMING_TAKES_PER_GAME:   num('catcher_framing_takes_per_game',   _d('catcher_framing_takes_per_game', 58)),
    // Lineup baserunning (BsR) term. Boolean, TEXT-coerced like the two
    // above. Weight is fixed at 1.0 in model.js -- there is no knob.
    BSR_ENABLED: (function() {
      const raw = s['bsr_enabled'];
      if (raw == null) return _d('bsr_enabled', false);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
    // Defensive impact (Build B). Same dormant-until-enabled pattern as framing.
    DEFENSE_FRV_ENABLED: (function() {
      const raw = s['defense_frv_enabled'];
      if (raw == null) return _d('defense_frv_enabled', false);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
    DEFENSE_FRV_MUTE:          num('defense_frv_mute',          _d('defense_frv_mute', 0.5)),
    DEFENSE_FRV_OPPS_PER_GAME: num('defense_frv_opps_per_game', _d('defense_frv_opps_per_game', 25)),
    // Park-neutralize wOBA inputs (feat/park-neutral-inputs). Boolean;
    // TEXT-coerced same as CATCHER_FRAMING_ENABLED / USE_OPENER_LOGIC.
    // Default false → model.js get*Woba lookups return raw wOBA as
    // before (byte-identical regression path).
    PARK_NEUTRAL_INPUTS_ENABLED: (function() {
      const raw = s['park_neutral_inputs_enabled'];
      if (raw == null) return _d('park_neutral_inputs_enabled', false);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
    // Edge-sanity cap (feat/edge-sanity-cap). Master toggle + soft/hard
    // thresholds. Default OFF preserves byte-identical emission.
    SIGNAL_EDGE_CAP_ENABLED: (function() {
      const raw = s['signal_edge_cap_enabled'];
      if (raw == null) return _d('signal_edge_cap_enabled', false);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
    SIGNAL_EDGE_SOFT_CAP_PP: num('signal_edge_soft_cap_pp', _d('signal_edge_soft_cap_pp', 0.10)),
    SIGNAL_EDGE_HARD_CAP_PP: num('signal_edge_hard_cap_pp', _d('signal_edge_hard_cap_pp', 0.25)),
    // Starting-pitcher source precedence (services/jobs.js runLineupJob).
    // Default TRUE — RotoWire wins on conflict. Reversible via this flag
    // without a redeploy. See settings-schema.js for the full rationale.
    SP_PREFER_ROTOWIRE: (function() {
      const raw = s['sp_prefer_rotowire'];
      if (raw == null) return _d('sp_prefer_rotowire', true);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
    // Kalshi-direct ML override (services/jobs.js runOddsJob). Same dormant
    // pattern: default off, no effect until flipped.
    KALSHI_DIRECT_PRIMARY_ENABLED: (function() {
      const raw = s['kalshi_direct_primary_enabled'];
      if (raw == null) return _d('kalshi_direct_primary_enabled', false);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
    // Kalshi-direct totals override. Independent flag — totals can be on
    // while ML is off or vice versa.
    KALSHI_DIRECT_TOTALS_ENABLED: (function() {
      const raw = s['kalshi_direct_totals_enabled'];
      if (raw == null) return _d('kalshi_direct_totals_enabled', false);
      return raw === true || raw === 'true' || raw === '1' || raw === 1;
    })(),
  };
}

// Credential accessor, deliberately NOT part of getSettings().
//
// getSettings() builds the object handed to runModel(); anything on it is
// liable to be logged, dumped into a sweep manifest, or serialised into a
// debug payload. A secret has no business riding along with model
// parameters, and runModel has never read it. Callers that genuinely need
// the key ask for it explicitly.
function getOddsApiKey() {
  const row = db.prepare("SELECT value FROM app_settings WHERE key = 'odds_api_key'").get();
  return (row && row.value) || null;
}

function getWobaIndex() {
  const rows = db.prepare('SELECT data_key, player_name, woba, sample_size, fg_player_id, mlbam_id FROM woba_data').all();
  return _buildIdxFromRows(rows);
}

// Date-accurate index for backtests: build from the latest daily snapshot
// on or before `date`. Falls back to the live index when no snapshot
// covers the date (e.g. dates before snapshotting was deployed). Same
// override-application as getWobaIndex so backtests and live scoring
// treat pitcher_woba_override entries identically.
function getWobaIndexAsOf(date) {
  if (!date) return getWobaIndex();
  let snapDate = null;
  try {
    const r = q.getSnapshotDateAsOf.get(date);
    snapDate = r && r.d ? r.d : null;
  } catch (e) { /* table may not exist on very old DBs */ }
  if (!snapDate) return getWobaIndex();  // no snapshot coverage → live index
  const rows = q.loadSnapshotRows.all(snapDate);
  if (!rows.length) return getWobaIndex();
  return _buildIdxFromRows(rows);
}

// Shared index builder: rows → { data_key: { normName: {woba, sample} } }
// with pitcher_woba_override entries overlaid on the projection keys.
function _buildIdxFromRows(rows) {
  // The shared builder (services/model.js buildWobaIndex) -- this was a second
  // copy of it, and the id-first rule (#473) has to live in one place.
  const idx = buildWobaIndex(rows);
  try {
    const overrides = q.listWobaOverrides ? q.listWobaOverrides.all() : [];
    for (const o of overrides) {
      const key = o.vs_hand === 'L' ? 'pit-proj-lhb' : 'pit-proj-rhb';
      if (!idx[key]) idx[key] = {};
      const nameKey = normName(o.player_name);
      idx[key][nameKey] = { woba: o.woba, sample: 600 };
      for (const existing of Object.keys(idx[key])) {
        if (existing.startsWith(nameKey + ' ')) {
          idx[key][existing] = { woba: o.woba, sample: 600 };
        }
      }
      // The same override reaches that player's id slots (#473).
      const byId = idx[key]._byId || {}, idName = idx[key]._idName || {};
      for (const id of Object.keys(byId)) {
        const nk = idName[id] || '';
        if (nk === nameKey || nk.startsWith(nameKey + ' ')) byId[id] = { woba: o.woba, sample: 600, id };
      }
    }
  } catch (e) {
    console.warn('[woba-override] apply failed (non-fatal): ' + e.message);
  }
  return idx;
}

function tryParse(str) {
  try { return str ? JSON.parse(str) : null; } catch { return null; }
}

// Sanity-check a game's two-outcome moneyline pair. Returns a reason string
// when the lines look wrong, or null when they look sane. Failures:
//   - impossible:  same-sign pair or implied-prob sum outside a real book's
//                  vig band (delegated to checkMarketMLPairSanity)
//   - suspicious:  either side's implied probability exceeds 0.80
//                  (≈ -400 or worse — real but very rare, often a data bug)
// Missing or zero lines skip the check entirely.
//
// Pre-fix (2026-07-28): the doc claimed to catch the same-sign case but
// the code only fired on p>0.80, so +136/+105 (max implied 0.488) passed
// silently and the incoherent pair fed a 1.0PP play. Now the
// structural check runs first.
function checkOddsSanity(awayML, homeML) {
  const structural = checkMarketMLPairSanity(awayML, homeML);
  if (structural) return structural;
  const a = parseFloat(awayML), h = parseFloat(homeML);
  if (isNaN(a) || isNaN(h) || a === 0 || h === 0) return null;
  const impP = x => x < 0 ? Math.abs(x) / (Math.abs(x) + 100) : 100 / (x + 100);
  const pa = impP(a), ph = impP(h);
  if (pa > 0.80) return 'extreme line: away at ' + (a > 0 ? '+' + a : a) + ' (implied p=' + pa.toFixed(3) + ')';
  if (ph > 0.80) return 'extreme line: home at ' + (h > 0 ? '+' + h : h) + ' (implied p=' + ph.toFixed(3) + ')';
  return null;
}

// Flag when the primary ML source (typically Kalshi) disagrees sharply with
// the secondary cross-check book (typically Polymarket). Two escalating
// checks:
//   1) Hard disagreement: the two books pick different favorites — almost
//      always a bad primary price, regardless of magnitude.
//   2) Soft disagreement: same favorite but implied probability differs by
//      more than 8 cents.
// xcheckSrc is the cross-check book name (e.g. 'polymarket') used only in
// the error message so flags are self-describing. Returns null if either
// side's four prices is missing.
function checkBookDivergence(awayML, homeML, xcheckAwayML, xcheckHomeML, xcheckSrc) {
  const a = parseFloat(awayML), h = parseFloat(homeML);
  const ca = parseFloat(xcheckAwayML), ch = parseFloat(xcheckHomeML);
  if (isNaN(a) || isNaN(h) || isNaN(ca) || isNaN(ch)) return null;
  if (a === 0 || h === 0 || ca === 0 || ch === 0) return null;
  const xcheckLabel = xcheckSrc || 'xcheck';
  const impP = x => x < 0 ? Math.abs(x) / (Math.abs(x) + 100) : 100 / (x + 100);
  const pa = impP(a), ph = impP(h), pca = impP(ca), pch = impP(ch);
  // In American odds, lower number = bigger favorite (e.g. -150 < +130).
  const kalFav = a < h ? 'away' : 'home';
  const xcheckFav = ca < ch ? 'away' : 'home';
  if (kalFav !== xcheckFav) {
    const xcheckFavImpP = xcheckFav === 'away' ? pca : pch;
    // Pick-em games (xcheck fav < ~-115 implied) flip favorites naturally
    // between books — ignore disagreement in that noise zone.
    if (xcheckFavImpP <= 0.535) return null;
    const kalFavML = kalFav === 'away' ? a : h;
    const xcheckFavML = xcheckFav === 'away' ? ca : ch;
    return 'Kalshi vs ' + xcheckLabel + ' disagree on favorite: Kalshi favors ' + kalFav +
           ' (' + (kalFavML > 0 ? '+' + kalFavML : kalFavML) + ') ' + xcheckLabel + ' favors ' +
           xcheckFav + ' (' + (xcheckFavML > 0 ? '+' + xcheckFavML : xcheckFavML) + ')';
  }
  const kalFavImpP = kalFav === 'away' ? pa : ph;
  const xcheckFavImpP = xcheckFav === 'away' ? pca : pch;
  const diff = Math.abs(kalFavImpP - xcheckFavImpP);
  if (diff > 0.08) {
    return 'Kalshi vs ' + xcheckLabel + ' divergence: Kalshi=' + awayML + '/' + homeML +
           ' ' + xcheckLabel + '=' + xcheckAwayML + '/' + xcheckHomeML +
           ' (fav Δp=' + diff.toFixed(3) + ')';
  }
  return null;
}

/**
 * BET_SIGNALS FIELD SEMANTICS
 *
 * signal_type: 'ML' | 'Total'
 * signal_side: 'away' | 'home' for ML, 'over' | 'under' for Total
 * signal_label: '1★' | '2★' | '3★'
 * category: 'Nstar-fav' | 'Nstar-dog' | 'Nstar-over' | 'Nstar-under' | '0star-...'
 *
 * market_line: the price USED IN EDGE CALC.
 *   For ML: that side's American moneyline at primary venue.
 *   For Total: the total runs line at primary venue (not the price).
 *   PR #25: this is always the primary venue value, never xcheck.
 *
 * model_line: the model's "fair" value for that side.
 *   For ML: model_away_ml or model_home_ml (American odds).
 *   For Total: model_total (runs).
 *
 * edge_pct: percentage-point gap between implied probability of market_line
 *   and model_line. Threshold for 1★/2★/3★ comes from settings
 *   (ml_lean_edge, tot_lean_edge, etc.).
 *
 * bet_line: NULL until user locks via /api/signals/:id/bet-line.
 *   The price the user actually got. May differ from market_line if line
 *   moved between signal generation and lock.
 *
 * bet_locked_at: timestamp of lock (NULL if not locked).
 *
 * closing_line: market_line at game start, written by closing-lock cron.
 *
 * clv: implied-probability percentage points. Positive = market moved your
 *   way after lock. PR #31: handles cross-side scenarios (lock dog → close
 *   fav etc.) via implied-prob math. ML signals only — Total signals stay
 *   clv=NULL.
 *
 * outcome: 'pending' | 'win' | 'loss' | 'push' | 'void'
 *   Set by score-grading job after game finals.
 *
 * pnl: $ on $100 stake. Computed at grading using bet_line if set, else
 *   market_line.
 *
 * cohort: 'v1' | 'v2-tainted' | 'v3-pretuning' | 'v3-tainted' | 'v3'
 *   v3 starts 2026-04-24 (PR #33). Prior model versions and tainted periods
 *   preserved for historical reference, excluded from default 'v3 (current)'
 *   Backtest filter.
 *
 * is_active: 1 = currently emitting signal; 0 = deactivated (model no longer
 *   recommends this side, but bet_line was already locked so row is preserved
 *   for grading + audit). PR #34: every is_active transition is recorded in
 *   bet_signal_audit.
 *
 * notes: free-form deactivation reason or manual annotation.
 */
// Name the actual reason a signal stopped being emitted. (2026-08-30)
//
// outSuppressed carries what getSignals removed and why. A gate record
// uses side 'both' because the ML market is rejected as a pair, so match
// it against either side.
function _deactivationReason(dType, dSide, finalMdl, mktRef, outSuppressed) {
  const base = 'Model ' + dType.toLowerCase() + ' at rerun: ' + finalMdl + mktRef;
  const rec = (Array.isArray(outSuppressed) ? outSuppressed : []).find(x =>
    x && x.type === dType && (x.side === dSide || x.side === 'both'));
  if (!rec) return base + ' — edge no longer meets threshold.';
  if (rec.reason === 'edge_hard_cap') {
    const pp = (rec.edge != null) ? (rec.edge * 100).toFixed(1) + 'pp' : 'the computed edge';
    // Stated so it cannot be misread as the model going cold.
    return base + ' — edge ' + pp + ' EXCEEDED the hard cap and was suppressed as'
      + ' implausible. The model still likes this side; the number is distrusted.';
  }
  if (rec.gate) {
    return base + ' — ML market rejected before pricing (' + String(rec.reason)
      + '). No edge was computed against it.';
  }
  return base + ' — suppressed (' + String(rec.reason || 'unspecified') + ').';
}
// The short, stable reason on a logged bet the model no longer emits (#519).
// Stable on purpose -- no prices or model numbers -- so it only changes, and
// only writes, when the reason changes. The full text goes in the audit row.
function _notEmittedShortReason(suppressed, reasonKey, reasonText, dType, dSide, outSuppressed) {
  if (suppressed) return 'model suppressed (' + (reasonText[reasonKey] || reasonKey || 'unspecified').toString().toLowerCase() + ')';
  const rec = (Array.isArray(outSuppressed) ? outSuppressed : []).find(x =>
    x && x.type === dType && (x.side === dSide || x.side === 'both'));
  if (!rec) return 'edge below floor';
  if (rec.reason === 'edge_hard_cap') return 'edge above the hard cap (distrusted, not cooled)';
  if (rec.gate) {
    const r = String(rec.reason || '');
    if (/DH-crossed/i.test(r)) return 'market rejected by the doubleheader guard';
    if (/disagree on favorite/i.test(r)) return 'market rejected (sources disagree on favorite)';
    if (/live in-game/i.test(r)) return 'market rejected (live in-game price)';
    return 'market rejected (implausible price pair)';
  }
  return 'suppressed (' + String(rec.reason || 'unspecified') + ')';
}
function processGameSignals(gameRow, wobaIdx, settings, opts) {
  // opts.venueRowsByGid: optional map { [game_id]: comparisonRow } from
  // services/odds-comparison.js runComparison, prefetched slate-wide so
  // per-game processing stays synchronous. When SIGNAL_VENUE_AWARE_ENABLED
  // is on and this map is absent (or has no entry for this game_id, or
  // both venues failed the fillable-at-stake guard), the market baseline
  // falls back to gameRow.market_* (Kalshi-direct) and the emitted row is
  // marked venue_stale=1 so the fallback is visible downstream.
  // Lazy-fetch fallback: 5 of 6 callers of processGameSignals don't
  // pre-fetch the slate (only runLineupJob does), so relying on opts alone
  // caused a ping-pong bug where refreshSignalBaselines wrote tier-1 (from
  // its own live fetch) and the next processGameSignals pass wrote tier-3
  // (no venue), flipping the row back and forth on each cron cycle. The
  // block below tries opts.venueRowsByGid first, then peeks the
  // runComparisonCached shared cache synchronously (60s TTL), then falls
  // back to the per-game venue_comparison_snapshot via
  // _loadFreshSnapshotForGid — same tier discipline that
  // refreshSignalBaselines uses. Result: all 5 callers get tier-1 without
  // having to thread venue data through 5 call sites by hand.
  let _venueRows = (opts && opts.venueRowsByGid) || null;
  let _venueDowngradesBlocked = 0;
  // Per-team bullpen wOBA from pit-act data
  const awayParts = (gameRow.game_id||'').split('-');
  const awayAbbr = awayParts[0]||'';
  const homeAbbr = awayParts[1]||'';
  const awaySpName = gameRow.away_pitcher||'';
  const homeSpName = gameRow.home_pitcher||'';
  const _wProj = (settings && settings.W_PROJ != null) ? parseFloat(settings.W_PROJ) : 0.65;
  const _wAct = (settings && settings.W_ACT != null) ? parseFloat(settings.W_ACT) : 0.35;
  const _bpStrongR = (settings && settings.BP_STRONG_WEIGHT_R != null) ? parseFloat(settings.BP_STRONG_WEIGHT_R) : 0.55;
  const _bpWeakR   = (settings && settings.BP_WEAK_WEIGHT_R   != null) ? parseFloat(settings.BP_WEAK_WEIGHT_R)   : 0.45;
  const _bpStrongL = (settings && settings.BP_STRONG_WEIGHT_L != null) ? parseFloat(settings.BP_STRONG_WEIGHT_L) : 0.35;
  const _bpWeakL   = (settings && settings.BP_WEAK_WEIGHT_L   != null) ? parseFloat(settings.BP_WEAK_WEIGHT_L)   : 0.65;
  const _unknownWoba = (settings && settings.UNKNOWN_PITCHER_WOBA != null) ? parseFloat(settings.UNKNOWN_PITCHER_WOBA) : 0.335;
  // bullpen path uses its own BF gate — RPs rarely reach the SP-facing MIN_BF=100
  // vs a single handedness in a season, so a shared gate forced the bullpen
  // path onto pure Steamer for the majority of pool RPs. Fresh key
  // BULLPEN_MIN_BF (default 50 in schema) unblocks the actuals blend. Falls
  // back to MIN_BF for legacy DBs where the new row hasn't been seeded.
  const _minBF = (settings && settings.MIN_BF != null) ? parseFloat(settings.MIN_BF) : 100;
  const _bullpenMinBF = (settings && settings.BULLPEN_MIN_BF != null) ? parseFloat(settings.BULLPEN_MIN_BF) : _minBF;
  const _downweightStarters = !!(settings && (settings.BULLPEN_DOWNWEIGHT_STARTERS === true || settings.BULLPEN_DOWNWEIGHT_STARTERS === 'true'));
  // Bullpen-specific blend override. Fall back to the global W_PROJ/W_ACT
  // when the settings row is missing so legacy DBs are byte-identical.
  const _bullpenWProj = (settings && settings.BULLPEN_W_PROJ != null) ? parseFloat(settings.BULLPEN_W_PROJ) : _wProj;
  const _bullpenWAct  = (settings && settings.BULLPEN_W_ACT  != null) ? parseFloat(settings.BULLPEN_W_ACT)  : _wAct;
  const LEAGUE_BP = 0.318;
  let awayBpVsR = LEAGUE_BP, awayBpVsL = LEAGUE_BP;
  let homeBpVsR = LEAGUE_BP, homeBpVsL = LEAGUE_BP;
  let awayBpWoba = LEAGUE_BP, homeBpWoba = LEAGUE_BP;
  // Pool composition, surfaced onto the game object so the model result and
  // the UI can both see how many arms the wOBA came from. Null until the
  // blended lookup runs; a null pool means the lookup never happened, which
  // is different from a pool of zero.
  let _bullpenAvail = null;
  try {
    if (q.getBullpenWobaBlended) {
      // Doubleheader leg, from the game_id suffix the lineup job assigns
      // (-g2). Drives the same-day availability rule: relievers used in an
      // earlier leg today are unavailable for the nightcap. 1 for every
      // ordinary game, which makes the rule inert there.
      // legOf lives in utils/dh-leg.js. This regex shipped broken once --
      // /-g(d+)$/, matching a literal "d" -- and a silently inert rule is
      // the hardest failure to spot, so there is one copy now.
      const _dhLeg = require('../utils/dh-leg').legOf(gameRow.game_id);
      // Park-neutralization for the bullpen pool, built HERE because
      // db/schema.js cannot require services/park-factors-woba without a
      // cycle (that module reads the park_factors table). Passing a
      // resolver keeps the dependency one-way and reuses model.js's
      // resolveNeutralizationFactor verbatim -- same transform, same
      // table, same PA/TBF stint weighting for traded relievers -- rather
      // than a second copy in the schema layer.
      //
      // Returns null when the flag is off, which leaves the actuals term
      // untouched and the un-neutralized path byte-identical.
      const _mdl = require('./model');
      const _pfw = require('./park-factors-woba');
      const _mkNeutralizer = (teamAbbr) => (pitcherName, rawWoba) => {
        try {
          const f = _mdl.resolveNeutralizationFactor(teamAbbr, settings,
            { playerName: pitcherName, isPitcher: true });
          if (f == null) return null;
          return _pfw.neutralizeWoba(rawWoba, f);
        } catch (e) { return null; }
      };
      const homeLineupArr = tryParse(gameRow.home_lineup_json) || [];
      const awayLineupArr = tryParse(gameRow.away_lineup_json) || [];
      const awayBp = q.getBullpenWobaBlended(awayAbbr, awaySpName, homeLineupArr, _bpStrongR, _bpWeakR, _bpStrongL, _bpWeakL, _wProj, _wAct, gameRow.game_date, _unknownWoba, _bullpenMinBF, _downweightStarters, _bullpenWProj, _bullpenWAct, _dhLeg, _mkNeutralizer(awayAbbr));
      const homeBp = q.getBullpenWobaBlended(homeAbbr, homeSpName, awayLineupArr, _bpStrongR, _bpWeakR, _bpStrongL, _bpWeakL, _wProj, _wAct, gameRow.game_date, _unknownWoba, _bullpenMinBF, _downweightStarters, _bullpenWProj, _bullpenWAct, _dhLeg, _mkNeutralizer(homeAbbr));
      if (awayBp?.vsRHB) awayBpVsR = awayBp.vsRHB;
      if (awayBp?.vsLHB) awayBpVsL = awayBp.vsLHB;
      if (homeBp?.vsRHB) homeBpVsR = homeBp.vsRHB;
      if (homeBp?.vsLHB) homeBpVsL = homeBp.vsLHB;
      awayBpWoba = awayBp?.woba || LEAGUE_BP;
      homeBpWoba = homeBp?.woba || LEAGUE_BP;

      // PERSIST WHAT THE POOL ACTUALLY WAS. (2026-08-29)
      //
      // awayBp.pitchers was already computed here and discarded, so the
      // number that went into the model carried no record of how many arms
      // produced it. Fatigue thinned 28 of 30 pools on 2026-08-22 and none
      // of those games can say so afterwards.
      //
      // Non-fatal: a bookkeeping write must never break pricing.
      try {
        if (q.updateBullpenAvailability) {
          _bullpenAvail = {
            away: { pool: awayBp?.pitchers ?? null, fallbacks: awayBp?.fallbacks ?? null,
                    excluded: (awayBp && awayBp.excluded) || [] },
            home: { pool: homeBp?.pitchers ?? null, fallbacks: homeBp?.fallbacks ?? null,
                    excluded: (homeBp && homeBp.excluded) || [] },
          };
          q.updateBullpenAvailability.run(
            _bullpenAvail.away.pool, _bullpenAvail.home.pool,
            _bullpenAvail.away.excluded.length ? JSON.stringify(_bullpenAvail.away.excluded) : null,
            _bullpenAvail.home.excluded.length ? JSON.stringify(_bullpenAvail.home.excluded) : null,
            _bullpenAvail.away.fallbacks, _bullpenAvail.home.fallbacks,
            gameRow.game_date, gameRow.game_id
          );
        }
      } catch (e) { console.warn('[bullpen] availability write failed (non-fatal): ' + (e && e.message)); }
    }
  } catch(e) { /* fallback to league avg */ }
  // Catcher framing (per-game run value). Extract each side's catcher
  // from the lineup (pos==='C'), bridge name→mlb_id→rv_tot through
  // team_rosters + catcher_framing, convert cumulative season runs to a
  // per-game rate (≈145 pitches/game). Null when: no catcher in lineup,
  // no roster/framing row, or the table is empty (ingest not built yet).
  // runModel applies these only when CATCHER_FRAMING_ENABLED and a value
  // is present — null is a clean no-op.
  let awayCatcherFramingRvPerGame = null, homeCatcherFramingRvPerGame = null;
  // Per-side catcher inputs persisted for the Matchups display
  // (feat/matchups-framing-impact). Names from the lineup; state code
  // mirrors the silent-no-op branches below so the UI can render
  // honest empty states ('lineup pending', 'no framing data') instead
  // of a misleading 0.
  let awayCatcherName = null, homeCatcherName = null;
  let awayCatcherFramingState = null, homeCatcherFramingState = null;
  try {
    if (q.getCatcherFramingById && q.getPositionPlayers) {
      const findCatcher = (lu) => {
        const arr = tryParse(lu) || [];
        if (!arr.length) return null;                 // no lineup posted → silent
        const c = arr.find(p => (p.pos || '').toUpperCase() === 'C');
        return c ? c.name : '';                        // '' = lineup present but no C
      };
      const framingEnabled = !!(settings && settings.CATCHER_FRAMING_ENABLED);
      // absFactor / min2026 / takesPerGame / rate() used to be computed
      // here. They now live in utils/framing-rate.js alongside the
      // precedence that consumes them -- leaving dead copies behind is how
      // the 'the floor already governs' comment on fetchCatcherFraming
      // stayed wrong for four months: a constant that looks load-bearing
      // and is not.
      // Returns { rv, state }. state ∈ enum documented in
      // db/schema.js's catcher_framing_state column. rv is the raw
      // per-game value before MUTE/ENABLED gating — model.js's
      // applyCatcherFramingDelta does the gating.
      const perGame = (team, catcherName) => {
        if (catcherName === null) return { rv: null, state: 'no_lineup' };
        if (catcherName === '') {
          if (framingEnabled) console.warn('[framing] ' + gameRow.game_id + ' ' + team
            + ': lineup has no catcher (pos=C) — no framing applied');
          return { rv: null, state: 'no_catcher' };
        }
        // Abbreviated lineup name ("A. Martinez") → mlb_id via roster
        // (accent-folded last+initial) → framing row.
        const mlbId = resolveCatcherMlbId(team, catcherName);
        if (!mlbId) {
          if (framingEnabled) console.warn('[framing] ' + gameRow.game_id + ' ' + team
            + ': catcher "' + catcherName + '" did not resolve to a roster mlb_id — no framing applied (check roster / name format)');
          return { rv: null, state: 'no_roster_match' };
        }
        // Precedence delegated to utils/framing-rate.js -- ONE
        // implementation, shared with frv-backtest, baserunning-backtest
        // and the two framing scripts. It was copied verbatim into all
        // five, and all five age-blindly preferred a stale current-season
        // row to a valid three-year baseline (2026-08-24: d'Arnaud priced
        // off a 946-pitch row last written 2026-05-21).
        const { framingRateForCatcher } = require('../utils/framing-rate');
        const fr = framingRateForCatcher(q, mlbId, settings);
        if (fr.source === 'current') {
          return { rv: fr.rv, state: 'applied' };
        }
        if (fr.source === 'historical') {
          if (framingEnabled) console.warn('[framing] ' + gameRow.game_id + ' ' + team
            + ': catcher "' + catcherName + '" (id ' + mlbId + ') ' + fr.detail
            + ' -- using 2023-25 baseline');
          return { rv: fr.rv, state: 'applied' };
        }
        if (framingEnabled) console.warn('[framing] ' + gameRow.game_id + ' ' + team
          + ': catcher "' + catcherName + '" (id ' + mlbId + ') ' + fr.detail
          + ' -- no framing applied');
        return { rv: null, state: 'no_framing_data' };
      };
      const awayC = findCatcher(gameRow.away_lineup_json);
      const homeC = findCatcher(gameRow.home_lineup_json);
      awayCatcherName = awayC || null;   // '' becomes null for display (no_catcher state still set)
      homeCatcherName = homeC || null;
      const awayRes = perGame(awayAbbr, awayC);
      const homeRes = perGame(homeAbbr, homeC);
      awayCatcherFramingRvPerGame = awayRes.rv;
      homeCatcherFramingRvPerGame = homeRes.rv;
      awayCatcherFramingState = awayRes.state;
      homeCatcherFramingState = homeRes.state;
    }
  } catch (e) { /* missing table / ingest not built → null, no-op */ }
  // Defensive impact (Build B): team fielding run value, summed over the 7
  // non-catcher position players in the lineup. Catcher defense is handled
  // by the framing feature; DH and pitcher fielding are excluded. Each
  // fielder's per-game value = total_runs / outs_total × opps_per_game
  // (per-opportunity rate scaled to a full game's ~25 opportunities, immune
  // to partial-game distortion). Null when no fielders resolve (ingest not
  // built / lineup not posted) → clean no-op.
  let awayFieldingRunsPerGame = null, homeFieldingRunsPerGame = null;
  try {
    // ONE implementation, shared with both backtest harnesses
    // (utils/fielding-frv-term.js). It used to live here and be copied
    // twice, and the copies had drifted: this one applied FRV_MIN_OUTS,
    // the harnesses admitted any row with outs_total > 0.
    const { teamFieldingRunsPerGame } = require('../utils/fielding-frv-term');
    const frvArgs = (team, lu) => teamFieldingRunsPerGame(
      q, team, lu, settings, resolveCatcherMlbId, gameRow.game_id);
    awayFieldingRunsPerGame = frvArgs(awayAbbr, gameRow.away_lineup_json);
    homeFieldingRunsPerGame = frvArgs(homeAbbr, gameRow.home_lineup_json);
  } catch (e) { /* missing table / ingest not built → null, no-op */ }
  // Lineup baserunning (BsR), 2026-09-28. ONE implementation,
  // utils/bsr-term.js, shared with the harness, the card and
  // /debug/model-trace. Computed on every pass whether or not bsr_enabled is
  // on, so the value is persisted (and the card shows it) before the switch
  // flips; runModel applies it only when BSR_ENABLED. A side with no number
  // prices at 0 there -- counted and logged here, never silent.
  const _bsr = { away: null, home: null };
  try {
    const { lineupBsrTerm, recordBsrSide } = require('../utils/bsr-term');
    for (const [side, abbr] of [['away', awayAbbr], ['home', homeAbbr]]) {
      _bsr[side] = lineupBsrTerm(q, abbr, gameRow[side + '_lineup_json'], gameRow.game_date, resolveCatcherMlbId);
      recordBsrSide(_bsr[side].status);
    }
    if (_bsr.away.status !== 'ok' || _bsr.home.status !== 'ok') {
      console.warn('[bsr] ' + gameRow.game_date + '/' + gameRow.game_id + ': FALLBACK -- '
        + 'away=' + _bsr.away.status + ' home=' + _bsr.home.status
        + ' (snapshot ' + (_bsr.away.snapshot_date || 'none') + ')'
        + (settings && settings.BSR_ENABLED ? '; the missing side(s) price at 0' : '; term is off'));
    }
  } catch (e) {
    console.warn('[bsr] ' + gameRow.game_id + ': term failed, pricing both sides at 0: ' + (e && e.message));
    _bsr.away = _bsr.away || { value: null, status: 'error' };
    _bsr.home = _bsr.home || { value: null, status: 'error' };
  }
  // Projected IP/start for each SP, drives the dynamic SP/RP split in runModel.
  // Null when no projection row exists — runModel falls back to flat SP weight.
  // NOTE: existing bullpen code at line ~86 reads gameRow.away_pitcher which
  // isn't a real column; the canonical column is away_sp. Using away_sp here
  // (with away_pitcher fallback) so projIP lookup actually finds something.
  var awaySpLookupName = gameRow.away_sp || gameRow.away_pitcher || '';
  var homeSpLookupName = gameRow.home_sp || gameRow.home_pitcher || '';
  var awaySpProjIP = q.getPitcherProjIP ? q.getPitcherProjIP(awaySpLookupName) : null;
  var homeSpProjIP = q.getPitcherProjIP ? q.getPitcherProjIP(homeSpLookupName) : null;
  // Active-roster gate for batter wOBA resolution
  // (fix/batter-woba-active-roster-gate, 2026-07-23). Build normalized
  // Set of team_rosters role='POS' player_names per side; runModel
  // passes each set into getBatterWoba so shadows / off-roster players
  // in woba_data (Steamer's minor-leaguers, retirees) can't preempt
  // real hitters via fuzzyLookup. Empty set on missing roster leaves
  // this side ungated — safer than gating with a stale/empty roster.
  //
  // SOURCE CHANGED 2026-09-24: team_rosters (daily, ~840 active rows) ->
  // team_rosters_season (1667, keeps optioned/traded/IL'd players), through
  // services/season-roster.js. Two reasons, and the second is the binding one:
  //   * #450 established the daily table is wrong for anything replaying a
  //     past date -- it is how 21.71% of fielder slots went unresolved;
  //   * the HARNESS now builds this same set from the same function, so
  //     production and every measurement of it resolve identically. Building
  //     it from different tables would put 548 lineup slots in prod that no
  //     backtest could see.
  // The set no longer feeds only the disabled gate: getBatterWoba derives
  // stage 9's roster tie-break from it.
  let awayRosterSet = null, homeRosterSet = null;
  try {
    awayRosterSet = seasonRosterSet(awayAbbr);
    homeRosterSet = seasonRosterSet(homeAbbr);
  } catch (_) { /* no roster table / bad row → leave nulls, the rule opts out */ }
  const game = {
    ...gameRow,
    awayLineup: tryParse(gameRow.away_lineup_json) || [],
    homeLineup: tryParse(gameRow.home_lineup_json) || [],
    // Bullpen wOBA: away team's bullpen faces home batters, home team's bullpen faces away batters.
    // awayBullpenWoba/homeBullpenWoba feed the model; the per-side values stay for the debug report.
    awayBullpenWoba: awayBpWoba, homeBullpenWoba: homeBpWoba,
    awayBullpenVsR: awayBpVsR, awayBullpenVsL: awayBpVsL,
    homeBullpenVsR: homeBpVsR, homeBullpenVsL: homeBpVsL,
    // Availability travels with the wOBA onto the game object, so runModel
    // and every display path can see the pool that produced the number.
    bullpenAvailability: _bullpenAvail,
    // Starter projected IP (null when no projection uploaded)
    awaySpProjIP: awaySpProjIP, homeSpProjIP: homeSpProjIP,
    // Catcher framing per-game run value (null when ingest not built,
    // no catcher in lineup, or no framing row). Applied in runModel only
    // when CATCHER_FRAMING_ENABLED.
    awayCatcherFramingRvPerGame: awayCatcherFramingRvPerGame,
    homeCatcherFramingRvPerGame: homeCatcherFramingRvPerGame,
    // Team defensive run value (sum of 7 non-catcher fielders' per-game FRV);
    // null when ingest not built / no fielders resolved. Applied in runModel
    // only when DEFENSE_FRV_ENABLED.
    awayFieldingRunsPerGame: awayFieldingRunsPerGame,
    homeFieldingRunsPerGame: homeFieldingRunsPerGame,
    // Lineup BsR per game (null = no usable number; runModel prices it at 0
    // and counts it). Applied only when BSR_ENABLED.
    awayBsRPerGame: _bsr.away ? _bsr.away.value : null,
    homeBsRPerGame: _bsr.home ? _bsr.home.value : null,
    // Active-roster gate: null on either side → getBatterWoba opts out
    // of the gate for that side. Backtest game-builders (frv-backtest,
    // baserunning-backtest, temp-backtest, etc.) never attach these,
    // so historical scoring stays untouched.
    awayRosterSet, homeRosterSet,
  };
  // Venue-aware market baseline override (feat/venue-aware-signals). When
  // SIGNAL_VENUE_AWARE_ENABLED is on AND the caller pre-fetched the venue
  // comparison slate for this date, override game.market_{away,home}_ml on
  // the object handed to runModel with the winner's net_american per side.
  // Fillable-at-stake guard inside _pickBestML rejects partial fills. On
  // unavailable / non-fillable → falls back to Kalshi-direct market_line
  // (gameRow.market_*) and marks _venueStaleFlag so bet_signals.venue_stale
  // records the fallback.
  const _venueAware = !!(settings && settings.SIGNAL_VENUE_AWARE_ENABLED);
  let _venueByMarket = { ml_away: null, ml_home: null }; // filled in when override applies
  let _venueStaleFlag = _venueAware; // start true; cleared once a valid override lands
  let _venueServedFromSnapshot = false; // audit flag when tier-1 came from snapshot
  let _venueRowUsed = null; // the comparison row the override read (#484: depth at signal time)
  // START STATE, COMPUTED ONCE AND EARLY. (2026-09-02)
  //
  // This used to be evaluated only at the refusal further down, AFTER the
  // venue override had re-fetched live prices, after the market gate had
  // rejected them, and after the suppression audit row that puts a pill on
  // the operator's card had already been written. The refusal did its job
  // -- no signal price was written -- but three artifacts of a live in-game
  // market had already landed by the time it ran. sd-cin 2026-09-02.
  //
  // Non-fatal: an unknown start state must not take the pass down, and
  // false means "proceed as before", which is the pre-existing behaviour.
  let _startedNow = false;
  try { _startedNow = !!gameHasStarted(gameRow, gameRow.game_date); }
  catch (e) { _startedNow = false; }

  // FIX 3: the venue override does not run on a started game.
  //
  // _pickBestML reads whatever Kalshi/Poly are quoting RIGHT NOW. On a
  // live game that is an in-game price (-1775/-2580 on sd-cin, top of the
  // 8th). Nothing here consulted odds_locked_at or the start state, so the
  // odds job could correctly freeze game_log at the pre-game price while
  // this path kept pulling live quotes into the pricing inputs every pass.
  // The magnitude guard rejected them, which is the second line of defence
  // working; this is the first.
  if (_venueAware && _startedNow) {
    console.log('[venue-guard] ' + gameRow.game_id + ': game has started --'
      + ' skipping the venue-aware override; live in-game quotes are not a'
      + ' pre-game market.');
  }
  if (_venueAware && !_startedNow) {
    // Tier discipline (mirrors refreshSignalBaselines):
    //   (a) prefetched opts.venueRowsByGid (only runLineupJob provides this)
    //   (b) sync peek of runComparisonCached (60s TTL, shared with jobs+route)
    //   (c) per-game venue_comparison_snapshot ≤30 min old
    // Any of (a)/(b)/(c) → venue_stale=0. None → fall through to
    // Kalshi-direct with venue_stale=1 (tier-3).
    if (!_venueRows) {
      try {
        const { peekCachedRowsByGid } = require('./odds-comparison');
        if (typeof peekCachedRowsByGid === 'function') {
          _venueRows = peekCachedRowsByGid(gameRow.game_date) || null;
        }
      } catch (e) { /* module missing → stay null, fall to snapshot */ }
    }
    let rowForGame = _venueRows && _venueRows[gameRow.game_id];
    if (!rowForGame) {
      const snap = _loadFreshSnapshotForGid(gameRow.game_date, gameRow.game_id);
      if (snap) { rowForGame = snap; _venueServedFromSnapshot = true; }
    }
    if (rowForGame) {
      _venueRowUsed = rowForGame;
      const bestA = _pickBestML(rowForGame, 'away');
      const bestH = _pickBestML(rowForGame, 'home');
      if (bestA) { game.market_away_ml = bestA.ml; _venueByMarket.ml_away = bestA.venue; _venueStaleFlag = false; }
      if (bestH) { game.market_home_ml = bestH.ml; _venueByMarket.ml_home = bestH.venue; _venueStaleFlag = false; }
    }
  }
  // Signal-suppression gate (2026-07-28 CLE-CIN DH incident). Three
  // failure classes; any one nulls the runtime market_*_ml so
  // getSignals falls through its null-market suppression path.
  // Runtime-only null; game_log row is NOT modified so post-lock
  // immutability is preserved and the DB retains the raw values for
  // audit.
  //
  //   1. Structural impossibility: pair fails checkMarketMLPairSanity
  //      (both dogs, implied-sum wildly outside book vig band). Fires
  //      on a bad venue-aware pair even when odds_flag_reason didn't
  //      catch it (e.g. best-away from Poly + best-home from Kalshi
  //      producing a pair no single venue ever quoted).
  //   2. Hard-favorite divergence: checkBookDivergence stamped
  //      "disagree on favorite" (Kalshi and xcheck pick opposite
  //      sides above the pick'em noise threshold). Prior to this
  //      fix, that flag was only informational — emitted a 1.0PP
  //      play on 7/28 CLE-CIN against garbage.
  //   3. DH-crossed source rejection: dh-assignment-guard stamped
  //      "start-time mismatch" — the fresh source's ticker was
  //      rejected because its embedded start_time didn't match
  //      statsapi's game_time. The DB row may still hold a prior
  //      last-good market via COALESCE, but that value is now
  //      untrustworthy relative to the fresh source signal, so we
  //      suppress until the next clean pass.
  // FIX 2: name the real cause. checkMarketMLPairSanity is source-agnostic
  // and, for out-of-band magnitudes, says "treating as corrupt feed data".
  // That is right for a feed sentinel and WRONG for a started game, where
  // an extreme line is a legitimate in-game market. The message sent the
  // first reader of sd-cin to the April corrupt-feed class. market-sanity
  // stays pure; the caller, which is the thing that knows the game state,
  // rewords it.
  let _pairReason = checkMarketMLPairSanity(game.market_away_ml, game.market_home_ml);
  if (_pairReason && _startedNow) {
    _pairReason = 'live in-game market on a started game ('
      + game.market_away_ml + ' / ' + game.market_home_ml
      + ') -- not a pre-game price, and not corrupt feed data';
  }
  const _favDisagree = /disagree on favorite/i.test(gameRow.odds_flag_reason || '');
  const _dhCrossed = /start-time mismatch|DH-crossed|wrong-leg market/i.test(gameRow.odds_flag_reason || '');
  if (_pairReason || _favDisagree || _dhCrossed) {
    const reason = _pairReason
      || (_dhCrossed ? 'DH-crossed source rejected' : null)
      || 'sources disagree on favorite';
    console.warn('[signal-suppress] ' + gameRow.game_date + '/' + gameRow.game_id
      + ': ML signals suppressed — ' + reason
      + ' (market_away_ml=' + game.market_away_ml + ' market_home_ml=' + game.market_home_ml + ')');
    // CARRY THE REASON, don't just null. (2026-08-31)
    //
    // Nulling alone made this gate invisible: getSignals saw a null
    // market, never pushed an ML signal, and outSuppressed is only
    // populated by the edge-cap loop over already-pushed signals. So the
    // operator got a market price in the UI (this row is deliberately
    // NOT modified, for post-lock immutability) and no signal, with no
    // pill and nothing in bet_signal_audit. The console.warn above was
    // the only trace, and nobody reads server logs to find out why a
    // game is quiet.
    game._mlGateReason = reason;
    game._mlGateRawAway = game.market_away_ml;
    game._mlGateRawHome = game.market_home_ml;
    game.market_away_ml = null;
    game.market_home_ml = null;
  }
  const stdModel = runModel(game, wobaIdx, settings, 'standard');
  // Phase 2 shadow: compute the opener-aware model whenever a side is
  // opener-led, regardless of the use_opener_logic flag. Persisted into
  // opener_model_* alongside the standard model_* so we can compare
  // outputs side-by-side for ≥1 week before flipping the flag.
  //
  // The bulk_guy_* requirement was dropped here so the bullpen_game
  // branch in model.buildOpenerOpts also runs through opener_aware
  // mode — a side flagged is_opener_game with NO bulk man (true
  // bullpen day) was previously falling through to the standard 75/25
  // SP/RP path because hasOpenerSide gated on bulk_guy. Now any
  // opener-flagged side gets opener_model_* written; the model picks
  // the right branch (3-way 'opener' or collapsed 'bullpen_game') via
  // game_type.
  const hasOpenerSide = (game.is_opener_game_away === 1)
                     || (game.is_opener_game_home === 1);
  const openerModel = hasOpenerSide
    ? runModel(game, wobaIdx, settings, 'opener_aware')
    : null;
  const useOpenerLogic = settings && settings.USE_OPENER_LOGIC === true;
  // Pick which model output feeds getSignals. Standard is the default;
  // when the flag is on AND a non-suppressed opener-aware result exists,
  // signals fire off opener-aware instead.
  const model = (useOpenerLogic && openerModel && !openerModel._suppressed)
    ? openerModel
    : stdModel;
  // Empty/partial lineups → runModel returned a sentinel. Skip ALL DB
  // writes downstream: model_* would be null (and .toFixed would throw),
  // and signals would crash on null marketLine math. Locked bet_lines
  // remain untouched in bet_signals — they survive by no-op. When the
  // lineup re-populates and processGameSignals runs again, the normal
  // path takes over and refreshes signals as usual.
  const suppressed = !!(model && model._suppressed);
  if (suppressed) {
    console.log('[model] Suppressed signals for ' + gameRow.game_id + ': ' + model._suppressed_detail);
  }
  if (hasOpenerSide && openerModel && !openerModel._suppressed && stdModel && !stdModel._suppressed) {
    console.log('[opener-model] ' + gameRow.game_id
      + ' std=' + stdModel.aML + '/' + stdModel.hML + '@' + stdModel.estTot.toFixed(2)
      + ' opener=' + openerModel.aML + '/' + openerModel.hML + '@' + openerModel.estTot.toFixed(2)
      + ' active=' + (useOpenerLogic ? 'opener' : 'std'));
  }
  // When suppressed, emit empty signals — the bet_signals lifecycle below
  // still runs (DELETE unlocked, deactivate locked-but-no-longer-qualifying)
  // so stale signals from a prior run get cleaned up. Locked bet_lines are
  // preserved by the existing locked-line restore loop.
  // outSuppressed collects signals removed by the edge-sanity hard cap
  // (feat/edge-sanity-cap). Always allocated; getSignals ignores it when
  // the cap is disabled. Written to bet_signal_audit after the emitted
  // signals loop so a burst of suppressions is queryable as an
  // input-breakage alarm.
  const outSuppressed = [];
  const signals = suppressed ? [] : getSignals(game, model, settings, outSuppressed);
  // FIX 1: no operator-facing suppression artifact from a post-start pass.
  //
  // This block writes the bet_signal_audit row that renders as a pill. It
  // sits ~290 lines ABOVE the post-start refusal, so a started game could
  // produce a pill describing a live in-game market while the refusal
  // below correctly declined to price it. The guard was not failing --
  // it simply did not cover the artifact added in #332.
  //
  // The refusal still runs below and still writes refused_post_start_pricing,
  // so the pass is not silent; it just does not editorialise about a market
  // it has already decided not to trust.
  if (_startedNow && outSuppressed.length) {
    console.log('[signals] ' + gameRow.game_id + ': game has started -- not writing '
      + outSuppressed.length + ' suppression audit row(s); the post-start refusal below'
      + ' is the correct record for this pass.');
  }
  if (!_startedNow && outSuppressed.length) {
    for (const sup of outSuppressed) {
      try {
        q.insertBetSignalAudit({
          signal_id: null,
          game_date: gameRow.game_date,
          game_id: gameRow.game_id,
          signal_type: sup.type,
          signal_side: sup.side,
          // A market gate is not an edge cap. Writing both under the same
          // action would make 'burst of edge-cap suppressions' -- the
          // input-breakage alarm this table exists for -- fire on a
          // completely different failure.
          action: sup.gate ? 'suppressed_market_gate' : 'suppressed_edge_cap',
          bet_line: null,
          closing_line: null,
          clv: null,
          source: 'getSignals',
          detail: JSON.stringify({
            reason: sup.reason,
            edge: sup.edge,
            marketLine: sup.marketLine,
            modelLine: sup.modelLine,
            category: sup.category,
          }),
        });
      } catch (e) {
        // Non-critical — cap already suppressed; audit-log failure just
        // means we lose reviewability of this one suppression. Do not
        // block the signal-write path.
        console.warn('[edge-cap-audit] ' + gameRow.game_id + ': ' + e.message);
      }
    }
  }
  // If lineup is projected (not yet confirmed), save as proj_model snapshot.
  // Skip the model_* UPDATE entirely when suppressed (model values are null
  // and .toFixed would throw; we'd rather leave prior values than null them
  // out — the lineups_complete health check + the empty signals array
  // already communicate the suppression state to the UI).
  const isProjected = !gameRow.away_lineup_status || gameRow.away_lineup_status === 'projected';
  const hasProjSnapshot = gameRow.proj_model_away_ml != null;
  // model_* always stores the STANDARD model output regardless of which
  // model fed signals. Phase 2 stores opener-aware separately into
  // opener_model_* below. The flag only swaps which one drives signals,
  // not which writes to which column.
  if (!suppressed && isProjected) {
    // Lineup still projected — keep proj snapshot current
    db.prepare(`UPDATE game_log SET proj_model_away_ml=?, proj_model_home_ml=?, proj_model_total=?, model_away_ml=?, model_home_ml=?, model_total=?, proj_market_away_ml=COALESCE(proj_market_away_ml, ?), proj_market_home_ml=COALESCE(proj_market_home_ml, ?), proj_market_total=COALESCE(proj_market_total, ?), updated_at=datetime('now') WHERE game_date=? AND game_id=?`)
      .run(stdModel.aML, stdModel.hML, parseFloat(stdModel.estTot.toFixed(2)), stdModel.aML, stdModel.hML, parseFloat(stdModel.estTot.toFixed(2)), gameRow.market_away_ml||null, gameRow.market_home_ml||null, gameRow.market_total||null, gameRow.game_date, gameRow.game_id);
  } else if (!suppressed) {
    // Confirmed lineup — proj snapshot is frozen, update current model only
    db.prepare(`UPDATE game_log SET model_away_ml=?, model_home_ml=?, model_total=?, updated_at=datetime('now') WHERE game_date=? AND game_id=?`)
      .run(stdModel.aML, stdModel.hML, parseFloat(stdModel.estTot.toFixed(2)), gameRow.game_date, gameRow.game_id);
  }
  // Phase 2 shadow persistence. Independent of model_* — fires whenever
  // the opener-aware run produced a non-suppressed output. Doesn't touch
  // any column other than opener_model_* + opener_model_computed_at.
  if (!suppressed && openerModel && !openerModel._suppressed) {
    db.prepare(`UPDATE game_log SET opener_model_away_ml=?, opener_model_home_ml=?, opener_model_total=?, opener_model_computed_at=datetime('now'), updated_at=datetime('now') WHERE game_date=? AND game_id=?`)
      .run(openerModel.aML, openerModel.hML, parseFloat(openerModel.estTot.toFixed(2)), gameRow.game_date, gameRow.game_id);
  }
  // Bullpen wOBA persistence. Captures the values that fed runModel at this
  // signal-fire time, independent of suppression status (bullpen wOBA is
  // computed above at lines ~282-283 before suppression branches). Without
  // this persistence, the model can't be replayed on historical games at
  // new settings — woba_data is wiped+reloaded daily, so the inputs
  // disappear. May 2026 calibration analysis flagged this as the blocker
  // for any future settings-tuning backtest.
  try {
    db.prepare(`UPDATE game_log SET
      away_bullpen_woba=?, home_bullpen_woba=?,
      away_bullpen_woba_vs_l=?, away_bullpen_woba_vs_r=?,
      home_bullpen_woba_vs_l=?, home_bullpen_woba_vs_r=?
      WHERE game_date=? AND game_id=?`)
      .run(
        awayBpWoba, homeBpWoba,
        awayBpVsL, awayBpVsR,
        homeBpVsL, homeBpVsR,
        gameRow.game_date, gameRow.game_id
      );
  } catch (e) {
    // Non-critical — log and continue. Doesn't block signal firing.
    console.warn('[bullpen-persist] ' + gameRow.game_id + ': ' + e.message);
  }
  // Catcher-framing inputs (feat/matchups-framing-impact). Raw rv +
  // state code per side. Settings gating (MUTE × ENABLED) is applied
  // at READ time by the route via applyCatcherFramingDelta in
  // services/model.js — toggle flips take effect immediately without
  // requiring a rescore. Non-critical write — wrap try/catch so a
  // schema migration mid-deploy can't break signal firing.
  try {
    db.prepare(`UPDATE game_log SET
      away_catcher_name=?, home_catcher_name=?,
      away_catcher_framing_rv_per_game=?, home_catcher_framing_rv_per_game=?,
      away_catcher_framing_state=?, home_catcher_framing_state=?
      WHERE game_date=? AND game_id=?`)
      .run(
        awayCatcherName, homeCatcherName,
        awayCatcherFramingRvPerGame, homeCatcherFramingRvPerGame,
        awayCatcherFramingState, homeCatcherFramingState,
        gameRow.game_date, gameRow.game_id
      );
  } catch (e) {
    console.warn('[framing-persist] ' + gameRow.game_id + ': ' + e.message);
  }
  // PR 4 + PR B: persist the weights runModel actually used. SP weights
  // come from stdModel (standard non-opener path). Opener/bulk/bullpen
  // weights come from openerModel — they're the realized PA-weighted
  // totals from buildPerPositionWeights' renormalization, not raw
  // forecast-derived numbers. Null on standard games (no openerModel).
  // Gated on !suppressed because stdModel returns a partial-data object
  // when suppressed. Non-critical write — wrap in try/catch.
  if (!suppressed && stdModel) {
    try {
      const om = (openerModel && !openerModel._suppressed) ? openerModel : null;
      db.prepare(`UPDATE game_log SET
        away_sp_weight_used=?, home_sp_weight_used=?,
        away_bulk_weight_used=?, home_bulk_weight_used=?,
        away_opener_weight_used=?, home_opener_weight_used=?,
        away_bullpen_weight_used=?, home_bullpen_weight_used=?
        WHERE game_date=? AND game_id=?`)
        .run(
          stdModel.awaySpWeightUsed != null ? stdModel.awaySpWeightUsed : null,
          stdModel.homeSpWeightUsed != null ? stdModel.homeSpWeightUsed : null,
          om && om.awayBulkWeightUsed    != null ? om.awayBulkWeightUsed    : null,
          om && om.homeBulkWeightUsed    != null ? om.homeBulkWeightUsed    : null,
          om && om.awayOpenerWeightUsed  != null ? om.awayOpenerWeightUsed  : null,
          om && om.homeOpenerWeightUsed  != null ? om.homeOpenerWeightUsed  : null,
          om && om.awayBullpenWeightUsed != null ? om.awayBullpenWeightUsed : null,
          om && om.homeBullpenWeightUsed != null ? om.homeBullpenWeightUsed : null,
          gameRow.game_date, gameRow.game_id
        );
    } catch (e) {
      console.warn('[weight-persist] ' + gameRow.game_id + ': ' + e.message);
    }
  }
  // BsR inputs + shadow. The inputs are written on every pass (term on or
  // off) so the harness and the card read the number the price used. The
  // shadow is written only with the term on: the win prob and ML decision
  // WITHOUT BsR, beside the decision WITH it. getSignals is pure, so the
  // shadow decision is the same function on the no-BsR lines. Non-critical.
  try {
    let offWp = null, offDec = null, onDec = null;
    if (!suppressed && model && model.bsrOff) {
      const mlSide = (sigs) => { const m = (sigs || []).find(x => x.type === 'ML'); return m ? m.side : 'none'; };
      const shadowModel = Object.assign({}, model, {
        rawHW: model.bsrOff.rawHW, adjHW: model.bsrOff.adjHW, adjAW: model.bsrOff.adjAW,
        aML: model.bsrOff.aML, hML: model.bsrOff.hML });
      offWp = model.bsrOff.adjHW;
      offDec = mlSide(getSignals(game, shadowModel, settings, []));
      onDec = mlSide(signals);
      if (offDec !== onDec) {
        console.log('[bsr-shadow] ' + gameRow.game_date + '/' + gameRow.game_id
          + ' ML decision ' + offDec + ' -> ' + onDec
          + ' (home wp ' + offWp.toFixed(4) + ' -> ' + model.adjHW.toFixed(4) + ')');
      }
    }
    db.prepare(`UPDATE game_log SET
      away_bsr_per_game=?, home_bsr_per_game=?, away_bsr_state=?, home_bsr_state=?,
      bsr_off_home_wp=?, bsr_off_ml_decision=?, bsr_on_ml_decision=?
      WHERE game_date=? AND game_id=?`)
      .run(
        _bsr.away ? _bsr.away.value : null, _bsr.home ? _bsr.home.value : null,
        _bsr.away ? _bsr.away.status : null, _bsr.home ? _bsr.home.status : null,
        offWp, offDec, onDec,
        gameRow.game_date, gameRow.game_id
      );
  } catch (e) {
    console.warn('[bsr-persist] ' + gameRow.game_id + ': ' + e.message);
  }
  const gl = q.getGameById.get(gameRow.game_date, gameRow.game_id);
  if (!gl) return;
  // Compute lineup content hash once; every signal emitted this pass
  // shares the same digest. Consumed by refreshSignalBaselines' guard.
  const _lineupHash = _computeLineupHash(gl);
  // Post-lock, pre-final freeze (fix/post-lock-immutability-guard, 2026-07-12).
  // Once game_log.odds_locked_at is set (T-10 pregame freeze OR game-start
  // catchup), bet_signals writes for that game are frozen per owner's
  // "one number pregame, freeze at T-10" ruling from PR #164/#228.
  //
  // Without this guard, later processGameSignals passes — any of the 6
  // caller sites — read gameRow.market_*_ml (also frozen; processOddsArray
  // skips locked rows correctly) but then run the venue-override block
  // against LIVE runComparisonCached data. In-play Poly/Kalshi books can
  // have very thin ladders where a $100 stake walks past top-of-book to
  // avg_price=0.22, producing net_american=+355 for a game whose true
  // pregame line was +113. The UPSERT then stomps market_line with the
  // in-play value. 34 historical rows corrupted this way since April;
  // closing_line was clean on all of them (captured by cron_closing_lock
  // at odds_locked_at time, from the frozen pre-lock game_log price).
  //
  // closing_line + clv still flow via cron_closing_lock (a separate path
  // that fires at lock time, once). outcome + pnl still flow via the
  // graded-game branch above (which runs when gl.away_score != null).
  // See docs/post-lock-immutability-2026-07-12.md.
  if (gl.odds_locked_at && gl.away_score == null) return;
  // If game is already final (scored), freeze all signals — don't rewrite
  if (gl.away_score != null) {
    // Just grade any ungraded signals and return — never wipe a completed game's signals
    const existing = db.prepare('SELECT * FROM bet_signals WHERE game_date=? AND game_id=?').all(gameRow.game_date, gameRow.game_id);
    const updateSig = db.prepare('UPDATE bet_signals SET outcome=?, pnl=? WHERE id=?');
    // Step 2 runline companion: ML signals get a parallel grading
    // pass on the captured spread snapshot. Total signals leave
    // companion_spread_* null. Only fires when companion_spread_outcome
    // is currently NULL (un-graded) — same "don't rewrite a graded
    // signal" guard as the ML grading above.
    const updateRunline = db.prepare('UPDATE bet_signals SET companion_spread_outcome=?, companion_spread_pnl=? WHERE id=?');
    for (const ex of existing) {
      if (ex.outcome !== 'pending') continue;
      // bet_line / bet_price carried through (2026-09-23). This passed
      // only market_line, so a manually-locked bet was graded at the
      // market's number and the market's price -- the ones the operator
      // did NOT take. calcPnl prefers the struck values when given them;
      // it was never given them here.
      const { outcome, pnl } = calcPnl(
        {type:ex.signal_type, side:ex.signal_side, marketLine:ex.market_line,
         bet_line:ex.bet_line, bet_price:ex.bet_price,
         overPrice:gl.over_price, underPrice:gl.under_price},
        gl.away_score, gl.home_score, gl.market_total, gl.over_price, gl.under_price
      );
      if (outcome !== 'pending') updateSig.run(outcome, pnl, ex.id);
    }
    // Independent loop for runline grading — only ML signals participate,
    // and we re-check companion_spread_outcome separately so a row whose
    // ML grading already landed in a prior pass can still pick up its
    // runline grade now that this PR's columns exist.
    for (const ex of existing) {
      if (ex.signal_type !== 'ML') continue;
      if (ex.companion_spread_outcome != null && ex.companion_spread_outcome !== 'pending') continue;
      const r = calcRunlinePnl(ex.signal_side, ex.companion_spread_line, ex.companion_spread_price, gl.away_score, gl.home_score);
      if (r.outcome !== 'pending') updateRunline.run(r.outcome, r.pnl, ex.id);
    }
    // Empirical-spread grading. Piggy-backs on the same "game is
    // final" entry point as the bet_signals grading above. Extracted
    // to empiricalSpreadEdge.gradeEmpiricalSpreadOutcomesForGame so
    // the same function is shared with runScoreJob (the 4AM PT score
    // cron that lands when games go final — the path that ACTUALLY
    // fires under cron) and the backfill admin endpoint. See the
    // header comment on that function for the truth table, the
    // dual-track guarantee (SELECT does not filter by capture_track),
    // and the price-freeze rationale.
    try {
      const gradedAt = nowPtIso();
      empiricalSpreadEdge.gradeEmpiricalSpreadOutcomesForGame(db, q, gl, gradedAt);
      // Market capture grading (ML + totals) shares the same entry
      // point as the spread grader so no path can grade one market
      // type without the others. Idempotent — only rows with
      // outcome IS NULL are touched.
      try {
        const empMc = require('./empirical-market-capture');
        empMc.gradeMarketCapturesForGame(db, q, gl, gradedAt);
      } catch (mErr) {
        console.warn('[empirical-market] grading failed for ' + gameRow.game_id
          + ' (non-fatal): ' + (mErr && mErr.message));
      }
    } catch (gerr) {
      console.warn('[empirical-spreads] grading failed for ' + gameRow.game_id
        + ' (non-fatal): ' + gerr.message);
    }
    return;
  }

  // UPSERT lifecycle (feat/upsert-signal-refresh, 2026-07-08). Replaces
  // the DELETE-unlocked + INSERT-fresh + restore-locks + dedupe dance
  // with per-tuple UPSERTs. Ownership rule from the owner's design
  // ruling: the ML market baseline is the venue winner's fee-adjusted
  // net-at-size, refreshed every cron pass. bet_locked_at freezes the
  // baseline permanently for locked rows (WHERE guard inside the
  // prepared statement); pregame refresh flows through unlocked rows.
  //
  //   existingByKey: snapshot of the current DB state per (type, side)
  //   BEFORE any UPSERT. Used to (a) compute per-column deltas for the
  //   bet_signal_audit entries so refresh history is reconstructable,
  //   (b) detect orphan rows to deactivate at the tail.
  const existingRows = db.prepare(
    'SELECT id, signal_type, signal_side, market_line, model_line, edge_pct, category, price_venue, venue_stale, is_active, bet_line, bet_locked_at, closing_line, clv, notes, '
    + 'ml_price_source, ml_xcheck_status, ml_xcheck_source, ml_depth_usd, ml_depth_reason FROM bet_signals WHERE game_date=? AND game_id=?'
  ).all(gameRow.game_date, gameRow.game_id);
  const existingByKey = {};
  for (const r of existingRows) existingByKey[r.signal_type + '|' + r.signal_side] = r;
  // Emit-time model snapshot threaded into every UPSERT below.
  // (feat/emit-time-model-snapshot, 2026-08-11.) Captures WHICH model
  // drove the signal + BOTH model outputs at emit so retrospective
  // analyses can distinguish emit-time from snapshot state on game_log's
  // model_* / opener_model_* columns (which are rewritten every
  // processGameSignals cycle). Values are per-game, not per-signal, so
  // computed once above the loop.
  //   'opener'     — opener-aware model won the tie at line ~893
  //   'suppressed' — USE_OPENER_LOGIC on AND openerModel computed but
  //                  _suppressed; std used as fallback. Distinguishes
  //                  forced-fallback from "opener never attempted".
  //   'std'        — everything else (flag off, or no opener side).
  const _modelLineSource = (model === openerModel)
    ? 'opener'
    : (useOpenerLogic && openerModel && openerModel._suppressed)
      ? 'suppressed'
      : 'std';
  const _stdModelTotalAtEmit = (stdModel && !stdModel._suppressed && stdModel.estTot != null)
    ? parseFloat(stdModel.estTot.toFixed(2)) : null;
  const _openerModelTotalAtEmit = (openerModel && !openerModel._suppressed && openerModel.estTot != null)
    ? parseFloat(openerModel.estTot.toFixed(2)) : null;
  // Home/away ML at emit. The pair is what pins spread-edge cell
  // classification (via noVigHomeProb); without both frozen, the cell
  // that scored a spread play is not reconstructable post-emit.
  // stdModel is the source of truth for these — opener-model ML at
  // emit is not persisted separately; if an operator wants opener-
  // aware ML at emit later, they can derive it from
  // opener_model_total_at_emit + the same-day sp_forecast_ip snapshot.
  // Stored as INTEGER American odds (matching bet_signals.model_line).
  const _stdModelHomeMlAtEmit = (stdModel && !stdModel._suppressed && stdModel.hML != null && Number.isFinite(stdModel.hML))
    ? Math.round(stdModel.hML) : null;
  const _stdModelAwayMlAtEmit = (stdModel && !stdModel._suppressed && stdModel.aML != null && Number.isFinite(stdModel.aML))
    ? Math.round(stdModel.aML) : null;
  // REFUSE TO PRICE A STARTED GAME. (2026-08-25)
  //
  // runOddsJob has had this check since 2026-08-22 (jobs.js, the
  // `Skipping started game` branch) and it stops game_log taking a live
  // price. It never covered THIS path. processGameSignals re-runs the
  // model and upserts market_line / edge_pct onto EXISTING signals, and
  // it had no start check at all -- measured on the audit trail,
  // 3,532 of 8,848 pricing writes in July-August (39.9%) landed after
  // real first pitch.
  //
  // WHY THE WHOLE UPSERT AND NOT JUST market_line. Freezing the market
  // field alone would leave edge_pct and category derived from a price
  // the row no longer carries -- internally inconsistent, and worse than
  // either consistent state. All eight callers of processGameSignals are
  // model-rescoring paths (lineups, weather, the 7AM rerun, the odds job,
  // date rescore, opener detection, POST /rerun); NONE of them is the
  // closing-capture path, which lives in runOddsJob's started-game branch
  // and calls writeClosing directly. So refusing here costs no legitimate
  // consumer anything.
  //
  // NOT COVERED BY bet_locked_at. Only 2.6% of signals are ever locked --
  // the lock protects the operator's logged bets, not the emitted corpus
  // that calibration reads -- and 67 post-first-pitch pricing writes
  // landed on locked rows anyway.
  //
  // A REFUSAL, not a flag: the price it would write is a live in-game
  // price, which is the thing this whole exercise is about.
  // _startedNow is computed once, near the top of this function, so the
  // venue override, the gate wording, the suppression audit and this
  // refusal all agree about one thing rather than re-deciding it.
  if (_startedNow && signals.length) {
    console.log('[signals] ' + gameRow.game_id + ': game has started -- refusing to'
      + ' write ' + signals.length + ' signal price(s). Closing capture and grading are'
      + ' unaffected (different path).');
    try {
      q.insertBetSignalAudit({
        signal_id: null, game_date: gameRow.game_date, game_id: gameRow.game_id,
        signal_type: null, signal_side: null,
        action: 'refused_post_start_pricing',
        bet_line: null, closing_line: null, clv: null,
        source: 'process_game_signals',
        detail: JSON.stringify({ signals: signals.length }),
      });
    } catch (e) { /* audit is non-fatal */ }
    return;
  }

  for (const sig of signals) {
    // Venue-aware market baseline for the STORED market_line + PnL grading.
    // When the venue override landed on the game object, use game.market_*
    // (which already carries the winning venue's net_american). Otherwise
    // fall back to gl.market_* (Kalshi-direct). PnL grading uses the same
    // baseline so ROI reflects the price the model actually saw.
    const _mkAwayML = _venueByMarket.ml_away ? game.market_away_ml : gl.market_away_ml;
    const _mkHomeML = _venueByMarket.ml_home ? game.market_home_ml : gl.market_home_ml;
    const _sigMarketLine = sig.type === 'ML'
      ? (sig.side === 'away' ? _mkAwayML : _mkHomeML)
      : gl.market_total;
    const _sigVenue = sig.type === 'ML'
      ? (sig.side === 'away' ? _venueByMarket.ml_away : _venueByMarket.ml_home)
      : null;
    const { outcome, pnl } = (gl.away_score != null)
      ? calcPnl({type:sig.type, side:sig.side, marketLine:_sigMarketLine, over_price:gl.over_price, under_price:gl.under_price}, gl.away_score, gl.home_score, gl.market_total)
      : { outcome: 'pending', pnl: 0 };
    // Step 2 runline companion: snapshot the spread for ML signals,
    // null for Total. Side-of-signal picks the matching half of the
    // game_log spread pair (the spread is signed REAL, so 'away' gets
    // market_away_spread and 'home' gets market_home_spread). Grade at
    // fire time too if scores are already in (rare late re-run path).
    const _spreadLine  = sig.type === 'ML'
      ? (sig.side === 'away' ? gl.market_away_spread       : gl.market_home_spread)       : null;
    const _spreadPrice = sig.type === 'ML'
      ? (sig.side === 'away' ? gl.market_away_spread_price : gl.market_home_spread_price) : null;
    const _spreadSrc   = sig.type === 'ML' ? (gl.market_spread_src || null) : null;
    let _spreadOutcome = null, _spreadPnl = null;
    if (sig.type === 'ML' && gl.away_score != null) {
      const r = calcRunlinePnl(sig.side, _spreadLine, _spreadPrice, gl.away_score, gl.home_score);
      _spreadOutcome = r.outcome === 'pending' ? null : r.outcome;
      _spreadPnl     = r.outcome === 'pending' ? null : r.pnl;
    }
    // Snapshot the pre-UPSERT row for this key so audit deltas are
    // computable AFTER the row moves. Absent → treat as insert; present
    // and bet_locked_at IS NOT NULL → UPSERT is a no-op (the WHERE guard
    // catches it), audit skipped so it doesn't record a phantom refresh.
    const _sigKey = sig.type + '|' + sig.side;
    const _preRow = existingByKey[_sigKey] || null;

    // DO NOT DOWNGRADE A VENUE-SOURCED PRICE. (2026-08-25)
    //
    // WHY, measured: processGameSignals lost the venue on 2,093 passes and
    // overwrote a venue-comparison price with the single-source
    // Kalshi-direct fallback, which is systematically WORSE --
    // poly->null +0.6822pp, kalshi->null +0.4437pp. refreshSignalBaselines
    // then re-acquired the venue and restored it, which is the whole
    // ping-pong: 2,728 of 5,493 price changes (49.7%) were one writer
    // undoing the other.
    //
    // WHY NOT MAKE THE FALLBACK RELIABLE INSTEAD. All three tiers are
    // OPPORTUNISTIC and none guarantees coverage:
    //   (a) opts.venueRowsByGid  -- only 1 of 8 callers supplies it
    //   (b) peekCachedRowsByGid  -- 60-SECOND TTL sync peek; hits only if
    //                               something fetched in the last minute
    //   (c) venue_comparison_snapshot <= 30 min old -- but snapshots are
    //       written roughly ONCE PER GAME PER DAY (627 rows over 48 days,
    //       ~15 games/day), so a rescore lands inside that window rarely
    // Making it reliable means a live venue fetch on every caller,
    // including the 7AM rerun over a whole slate. That is a network round
    // trip per game on a path that does not need one.
    //
    // So the rule is the stricter one: IF WE CANNOT RESOLVE A VENUE, WE DO
    // NOT REPLACE A PRICE THAT CAME FROM ONE. Leaving the existing value
    // is better than degrading it -- a slightly older best-of-venues price
    // beats a current single-source one, and refreshSignalBaselines will
    // refresh it properly on its own cadence.
    //
    // VERIFIED, per the CLAUDE.md rule that a fix-claim carries its number.
    // Counterfactual replay of this guard's predicate over the 5,493
    // historical price writes:
    //
    //   writes dropped (venue -> null)   2093
    //   market_line changes  5493  ->  3400
    //   REVERSAL RATE        49.7%  ->   5.1%
    //
    //   node scripts/measure-price-oscillation.js --replay-guard
    //
    // That is a PROJECTION on historical rows, not a live result. The live
    // before/after needs production days with the guard running; re-run the
    // same command without --replay-guard against a window after deploy.
    //
    // NOTE ON THE OTHER CRITERION. The ticket asked for 'both writers near
    // 0.0000pp'. That target is WRONG here and the replay shows why: with
    // venue->null blocked, the surviving upsert writes are disproportionately
    // null->venue ACQUISITIONS, which legitimately improve the price, so the
    // mean lands at -0.4005pp by composition rather than bias. The
    // like-for-like comparison is writes where the venue did NOT change, and
    // that was already near-symmetric before this change (-0.2391pp, 53.2%
    // down) -- the same evidence that ruled out bid-vs-ask.
    //
    // Narrow by construction: only fires when THIS pass resolved no venue
    // AND the existing row has one. A pass that resolves a venue writes
    // normally, including venue->venue moves.
    let _mktLineOut = _sigMarketLine;
    let _edgeOut = sig.edge;
    let _venueOut = _sigVenue;
    let _staleOut = (_venueAware && (_sigVenue == null)) ? 1 : 0;
    let _preservedVenue = false;
    if (sig.type === 'ML' && _venueAware && _sigVenue == null
        && _preRow && _preRow.price_venue != null && _preRow.market_line != null) {
      _mktLineOut = _preRow.market_line;
      _edgeOut    = _preRow.edge_pct;
      _venueOut   = _preRow.price_venue;
      _staleOut   = _preRow.venue_stale;
      _preservedVenue = true;
      _venueDowngradesBlocked++;
      console.log('[venue-guard] ' + gameRow.game_id + ' ' + sig.type + '/' + sig.side
        + ': no venue resolved this pass -- keeping the existing ' + _preRow.price_venue
        + ' price ' + _preRow.market_line + ' rather than downgrading to '
        + _sigMarketLine + ' (single-source fallback).');
    }
    // PRICE PROVENANCE AT SIGNAL TIME (#484, 2026-10-02). Display only:
    // computed from values already in hand, after every pricing decision
    // above, and read by nothing that decides a signal or a price.
    //   source: the venue whose price this row carries -- the venue winner
    //     when the override priced it, else the stored market's ml_source.
    //   cross-check: the odds job's last unlocked-pass answer for the game.
    //   depth: from the comparison row the override read; no new fetch.
    // A preserved venue price (the no-downgrade guard above) keeps the
    // provenance that came with it.
    const _prov = { ml_price_source: null, ml_xcheck_status: null, ml_xcheck_source: null, ml_depth_usd: null, ml_depth_reason: null };
    if (sig.type === 'ML') {
      if (_preservedVenue) {
        for (const k of Object.keys(_prov)) _prov[k] = _preRow[k] != null ? _preRow[k] : null;
      } else {
        _prov.ml_price_source = normVenue(_venueOut || gl.ml_source || null);
        _prov.ml_xcheck_status = gl.ml_xcheck_status || null;
        _prov.ml_xcheck_source = gl.ml_xcheck_source || null;
        if (_venueOut) {
          const _d = depthForSignal(_venueRowUsed, _venueOut, sig.side);
          _prov.ml_depth_usd = _d.usd; _prov.ml_depth_reason = _d.reason;
        } else {
          _prov.ml_depth_reason = !_venueAware ? 'venue-aware pricing off: stored market price, no order book read'
            : _startedNow ? 'game started: no pre-game order book read'
            : !_venueRowUsed ? 'no venue comparison available: stored market price'
            : 'no fillable venue quote at the $100 stake: stored market price';
        }
      }
    }
    q.upsertSignal.run({
      ml_price_source: _prov.ml_price_source,
      ml_xcheck_status: _prov.ml_xcheck_status,
      ml_xcheck_source: _prov.ml_xcheck_source,
      ml_depth_usd: _prov.ml_depth_usd,
      ml_depth_reason: _prov.ml_depth_reason,
      game_log_id: gl.id,
      game_date: gameRow.game_date,
      game_id: gameRow.game_id,
      signal_type: sig.type,
      signal_side: sig.side,
      // signal_label is NULL for continuous-edge rows
      // (feat/continuous-edge-score); pre-cutover rows carry their
      // legacy "1★"/"2★"/"3★" string. category is direction-only
      // ('fav'|'dog'|'over'|'under') post-cutover.
      signal_label: sig.label,
      category: sig.category,
      market_line: _mktLineOut,
      model_line: sig.type === 'ML'
        ? (sig.side === 'away' ? model.aML : model.hML)
        : parseFloat(model.estTot.toFixed(2)),
      edge_pct: _edgeOut,
      outcome,
      pnl,
      // Cohort assignment by game_date. The model has gone through several
      // major changes; cohort is used to filter backtest output so each
      // version's ROI is measured cleanly against its own signals.
      //
      //   v3-pretuning : pre-2026-04-24 (early v3, before settings retune)
      //   v3           : 2026-04-24 — 2026-05-11
      //   v4           : 2026-05-12 — 2026-05-19
      //                  (PR 4 forecast-modulated weights + opener/bulk
      //                  redesign + role-aware F4 baselines; wOBA blend
      //                  W_PROJ/W_ACT = 0.70/0.30)
      //   v5           : 2026-05-20 — 2026-05-29
      //                  (wOBA blend retuned to 0.45/0.55 after the blend
      //                  sweep showed actuals were underweighted — ROI
      //                  peaked near 0.45/0.55 across 545 games)
      //   v6           : 2026-05-30 — 2026-07-05
      //                  (continuous edge score replaces star tiers;
      //                  signals report raw pp edges via edge_pct,
      //                  signal_label NULL. Plus forecastForPitcher
      //                  defensive fix — null on league_only instead of
      //                  leaking 5.45 baseline.)
      //   v7           : 2026-07-06 onward — birth certificate in
      //                  docs/cohort-v7-cutover-2026-07-05.md. Signal
      //                  stack materially changed vs v6: park-neutral
      //                  inputs LIVE (#142/#144/#146, actuals-only,
      //                  PA-weighted stints); edge-sanity cap LIVE
      //                  (soft/hard); opener precedence + RR gate
      //                  (#148/#149); SP-SP tandem forecast split with
      //                  flat weights (#150/#151); SP-forecast fuzzy
      //                  resolver (#154). RUN_MULT=46 (temporary 50
      //                  window during 2026-07-04 → 2026-07-05 stayed
      //                  v6 by game_date boundary). Framing
      //                  effectively LIVE (mute=1.0, coverage ramping
      //                  from ingest cutover 2026-06-17).
      //   Note (2026-07-08 amendment): SIGNAL_VENUE_AWARE_ENABLED, when
      //                  flipped ON, keeps the cohort at v7 rather than
      //                  cutting v8 — one day of pre-venue-aware v7
      //                  signals (~30 rows on 2026-07-06/07-07) isn't
      //                  worth a cohort split. See v7 birth cert amendment
      //                  in docs/cohort-v7-cutover-2026-07-05.md for the
      //                  small known heterogeneity note.
      cohort: cohortForGameDate(gameRow.game_date),
      companion_spread_line:    _spreadLine,
      companion_spread_price:   _spreadPrice,
      companion_spread_outcome: _spreadOutcome,
      companion_spread_pnl:     _spreadPnl,
      companion_spread_src:     _spreadSrc,
      // Edge-sanity soft-cap flag (feat/edge-sanity-cap). getSignals
      // sets sig.edge_suspect=true when SIGNAL_EDGE_SOFT_CAP_PP <= edge
      // < SIGNAL_EDGE_HARD_CAP_PP. Downstream UI reads this to render
      // a warning + exclude from "best plays" emphasis.
      edge_suspect: sig.edge_suspect ? 1 : 0,
      // Venue-aware signal edges (feat/venue-aware-signals). price_venue
      // records which venue supplied the baseline ('poly'|'kalshi'|null
      // for totals until Stage 2 lands them). venue_stale=1 marks a v8
      // row that couldn't obtain a fillable venue-best baseline and fell
      // back to Kalshi-direct — visible in backtest so ROI can segment.
      price_venue: _venueOut,
      venue_stale: _staleOut,
      // Lineup content hash — used by refreshSignalBaselines' staleness
      // guard. Same for all signals emitted this pass since they share
      // the same gl row. Nulls collapse to empty strings inside the
      // helper so hash is stable pre-lineup-population.
      lineup_hash: _lineupHash,
      // Emit-time model snapshot — see _modelLineSource comment above
      // for the enum semantics. Frozen once bet_locked_at is set by the
      // upsertSignal WHERE guard. home/away ML at emit is what makes
      // spread-edge cell classification pinnable on graded games.
      model_line_source:          _modelLineSource,
      model_total_at_emit:        _stdModelTotalAtEmit,
      opener_model_total_at_emit: _openerModelTotalAtEmit,
      model_home_ml_at_emit:      _stdModelHomeMlAtEmit,
      model_away_ml_at_emit:      _stdModelAwayMlAtEmit,
    });

    // REACTIVATE A LOCKED ROW THAT IS EMITTING AGAIN. (2026-08-30)
    //
    // upsertSignal above sets is_active = 1, but that lives inside its
    // WHERE bet_locked_at IS NULL guard and never reaches a locked row.
    // deactivateSignal has no such guard, so for a locked bet going dark
    // was a one-way door -- and notes was stuck behind the same guard,
    // which is why the card kept showing the explanation written at the
    // moment it went dark rather than the current situation.
    //
    // Runs only when the pre-pass row was LOCKED and INACTIVE. The
    // statement touches is_active, notes and updated_at only; every
    // field the lock protects is absent from its SET list by
    // construction, so this cannot re-price a locked bet.
    if (_preRow && _preRow.bet_locked_at && _preRow.is_active === 0) {
      try {
        const _rr = q.reactivateLockedSignal.run(
          gameRow.game_date, gameRow.game_id, sig.type, sig.side);
        if (_rr && _rr.changes) {
          console.log('[signal-reactivate] ' + gameRow.game_date + '/' + gameRow.game_id
            + ' ' + sig.type + '/' + sig.side + ': locked bet is emitting again'
            + ' (edge ' + (sig.edge != null ? (sig.edge * 100).toFixed(2) + 'pp' : 'n/a')
            + ') -- reactivated, baseline left frozen at lock time.');
          try {
            q.insertBetSignalAudit({
              signal_id: _preRow.id, game_date: gameRow.game_date, game_id: gameRow.game_id,
              signal_type: sig.type, signal_side: sig.side, action: 'reactivated',
              bet_line: _preRow.bet_line, closing_line: _preRow.closing_line, clv: _preRow.clv,
              source: 'process_game_signals_upsert',
              detail: 'locked bet re-emitting at edge '
                + (sig.edge != null ? (sig.edge * 100).toFixed(2) + 'pp' : 'n/a')
                + '; baseline frozen at lock time',
            });
          } catch (e) { /* audit failure must not block the lifecycle */ }
        }
      } catch (e) {
        console.error('[signal-reactivate] failed for ' + gameRow.game_id + ': ' + e.message);
      }
    }
    // A logged bet kept active while the model did not emit it (#519) is
    // emitting again: drop the "Model no longer recommends" note. Only that
    // note, only on a logged row; nothing else changes.
    if (_preRow && _preRow.bet_line != null && _preRow.is_active === 1
        && typeof _preRow.notes === 'string' && _preRow.notes.indexOf('Model no longer recommends:') === 0) {
      try {
        const _cr = q.clearLoggedBetNotEmittedNote.run(_preRow.id);
        if (_cr && _cr.changes) {
          q.insertBetSignalAudit({
            signal_id: _preRow.id, game_date: gameRow.game_date, game_id: gameRow.game_id,
            signal_type: sig.type, signal_side: sig.side, action: 'emitted_again',
            bet_line: _preRow.bet_line, closing_line: _preRow.closing_line, clv: _preRow.clv,
            source: 'process_game_signals_upsert',
            detail: 'cleared: ' + _preRow.notes,
          });
        }
      } catch (e) { /* non-fatal: a stale note, nothing else */ }
    }
    // Refresh audit trail. Records action='insert' on first sight and
    // action='refresh' on every subsequent pass that changes a tracked
    // column. Locked rows produce no audit because the WHERE guard on
    // upsertSignal makes the UPDATE a no-op — nothing to record.
    try {
      const _mlWasLocked = _preRow && _preRow.bet_locked_at != null;
      if (!_mlWasLocked) {
        const _modelLineNew = sig.type === 'ML'
          ? (sig.side === 'away' ? model.aML : model.hML)
          : parseFloat(model.estTot.toFixed(2));
        const _newSnap = {
          market_line: _mktLineOut,
          model_line:  _modelLineNew,
          edge_pct:    _edgeOut,
          category:    sig.category,
          price_venue: _venueOut,
          venue_stale: _staleOut,
        };
        const _delta = {};
        let _changed = false;
        if (!_preRow) {
          // first sighting — record baseline for future comparison
          _delta.first_sight = _newSnap;
          _changed = true;
        } else {
          for (const k of Object.keys(_newSnap)) {
            if (_preRow[k] !== _newSnap[k]) {
              _delta[k] = { from: _preRow[k], to: _newSnap[k] };
              _changed = true;
            }
          }
        }
        if (_changed) {
          q.insertBetSignalAudit({
            signal_id: _preRow ? _preRow.id : null,
            game_date: gameRow.game_date,
            game_id: gameRow.game_id,
            signal_type: sig.type,
            signal_side: sig.side,
            action: _preRow ? 'refresh' : 'insert',
            bet_line: null,
            closing_line: null,
            clv: null,
            source: 'process_game_signals_upsert',
            detail: JSON.stringify(_delta),
          });
        }
      }
    } catch (e) {
      // Audit failure never blocks signal write.
      console.warn('[upsert-audit] ' + gameRow.game_id + '/' + sig.type + '/' + sig.side + ': ' + e.message);
    }
    // Audit-log soft-flagged signals too (in addition to insertSignal's
    // edge_suspect column) so operators can grep the audit table for a
    // combined count of flagged + suppressed events by day — a burst is
    // an input-breakage alarm.
    if (sig.edge_suspect) {
      try {
        q.insertBetSignalAudit({
          signal_id: null,  // no lastInsertRowid tracking here; join on game_id+type+side
          game_date: gameRow.game_date,
          game_id: gameRow.game_id,
          signal_type: sig.type,
          signal_side: sig.side,
          action: 'flagged_soft_cap',
          bet_line: null, closing_line: null, clv: null,
          source: 'getSignals',
          detail: JSON.stringify({ edge: sig.edge, category: sig.category }),
        });
      } catch (e) {
        console.warn('[edge-cap-flag-audit] ' + gameRow.game_id + ': ' + e.message);
      }
    }
  }

  // Remove any duplicate signals (same type+side) — keep highest ID
  // Audit which rows are about to be deleted, for forensic "where did my lock go?" queries.
  const dupRows = db.prepare(
    "SELECT id, signal_type, signal_side, bet_line, closing_line, clv, " +
    "(SELECT MAX(id) FROM bet_signals WHERE game_date=? AND game_id=? AND signal_type=outer.signal_type AND signal_side=outer.signal_side) AS keep_id " +
    "FROM bet_signals AS outer WHERE game_date=? AND game_id=? AND id NOT IN (" +
    "  SELECT MAX(id) FROM bet_signals WHERE game_date=? AND game_id=? GROUP BY signal_type, signal_side" +
    ")"
  ).all(gameRow.game_date, gameRow.game_id, gameRow.game_date, gameRow.game_id, gameRow.game_date, gameRow.game_id);
  for (const dup of dupRows) {
    try {
      q.insertBetSignalAudit({
        signal_id: dup.id,
        game_date: gameRow.game_date,
        game_id: gameRow.game_id,
        signal_type: dup.signal_type,
        signal_side: dup.signal_side,
        action: 'auto_delete',
        bet_line: dup.bet_line,
        closing_line: dup.closing_line,
        clv: dup.clv,
        source: 'process_game_signals_dedupe',
        detail: 'duplicate type+side, keeping max(id)=' + dup.keep_id,
      });
    } catch(e) { /* audit failure must not block lifecycle */ }
  }
  // Deactivate orphans (feat/upsert-signal-refresh). An orphan is any
  // row from existingByKey whose (type, side) is NOT in the current
  // `signals` array — meaning getSignals no longer emits for that
  // tuple. Deactivation semantics:
  //
  //   - Unlocked (bet_line IS NULL): is_active=0. bet_signals_audit
  //     action='deactivated'. The row stays in the table so a later
  //     cron pass with fresh inputs can UPSERT it back to is_active=1
  //     (the ON CONFLICT DO UPDATE sets is_active=1 unconditionally
  //     inside the WHERE-guarded UPDATE).
  //
  //   - Locked (bet_line IS NOT NULL): is_active=0 same as before,
  //     but bet_line/bet_locked_at/closing_line/clv are preserved by
  //     the surgical UPDATE (deactivateSignal only touches is_active
  //     + notes + updated_at). The row remains queryable for CLV /
  //     backtest / audit purposes.
  //
  // No more DELETE + INSERT + restore-locks dance. The UPSERT's WHERE
  // bet_locked_at IS NULL guard is the lock-preservation mechanism.
  const currentKeys = new Set(signals.map(s => s.type + '|' + s.side));
  for (const [key, preRow] of Object.entries(existingByKey)) {
    if (currentKeys.has(key)) continue;
    if (preRow.is_active === 0) continue; // already deactivated
    const [dType, dSide] = key.split('|');
    // Note text — when suppressed (incomplete lineup), model_* values
    // are null so skip the .toFixed reference to the fresh model
    // output and log the suppression reason instead.
    const finalMdl = suppressed
      ? null
      : (dType === 'Total'
          ? parseFloat(model.estTot.toFixed(2))
          : (dSide === 'away' ? model.aML : model.hML));
    const mktRef = dType === 'Total'
      ? (gameRow.market_total != null ? ', mkt=' + gameRow.market_total : '')
      : (dSide === 'away'
          ? (gameRow.market_away_ml != null ? ', mkt=' + gameRow.market_away_ml : '')
          : (gameRow.market_home_ml != null ? ', mkt=' + gameRow.market_home_ml : ''));
    // NAME THE ACTUAL SUPPRESSION REASON. (2026-08-30)
    //
    // This said "Lineup incomplete" for EVERY suppression, which was true
    // when incomplete_lineup was the only one. It is now one of several --
    // no_park_factor, bullpen_unavailable, post-start pricing -- and the
    // note is what a logged bet displays to explain why its signal went
    // away. A note that names the wrong cause sends the reader after the
    // wrong thing, which is the same defect as the 401 handler asking for
    // an app password on a rejected admin token.
    const REASON_TEXT = {
      incomplete_lineup:   'Lineup incomplete',
      bullpen_unavailable: 'Bullpen below the usable floor',
      no_park_factor:      'No park factor for this venue',
    };
    const reasonKey = model && model._suppressed;
    const note = suppressed
      ? (REASON_TEXT[reasonKey] || ('Model suppressed (' + reasonKey + ')'))
        + ' (' + (model._suppressed_detail || 'no detail') + ') — model output suppressed, signal deactivated.'
      : _deactivationReason(dType, dSide, finalMdl, mktRef, outSuppressed);

    // WHY THE SIGNAL LEFT, not an assumption about why. (2026-08-30)
    //
    // The line above used to be an unconditional
    //   '... — edge no longer meets threshold.'
    // for every non-_suppressed deactivation. That is only ONE of the ways
    // a signal drops out of `signals`. The edge cap removes signals AFTER
    // they are computed, so a capped signal is equally absent from the
    // array and got the below-floor text.
    //
    // Observed on a real logged bet, col-atl 2026-08-30, both rows written
    // in the same second:
    //   18:29:47 suppressed_edge_cap  {"reason":"edge_hard_cap","edge":0.1004}
    //   18:29:47 deactivated          '... edge no longer meets threshold.'
    //
    // The note said the OPPOSITE of the truth. The model had not cooled on
    // that bet -- it liked it at 10.04pp, so much that the 8pp hard cap
    // rejected it as implausible. 'Model went off it' and 'model is wildly
    // on it and we distrust the number' point a reader in opposite
    // directions when deciding whether to hedge. Same defect the
    // 'Lineup incomplete' hardcode had, in its sibling branch.

    // A LOGGED BET IS NEVER DEACTIVATED. (2026-10-07, #519)
    //
    // Logged = bet_line IS NOT NULL (utils/logged-bets.js and every other
    // "what was actually bet" query). Deactivating one took a real bet off the
    // card and, after first pitch, did so on a manual rerun of a past date --
    // 266 logged bets this season, including 10/01 phi-atl (ATL ML -103, a
    // doubleheader-guard false positive). The money was never affected (grading
    // and every total ignore is_active), but the bet should stay where it was
    // struck. So: say WHY the model no longer emits it -- a short note on the
    // bet and an audit row -- and change nothing else: not is_active, outcome,
    // pnl, a price or the lock. Written only when the reason changes, so the
    // cron does not add a row every pass. q.deactivateSignal also refuses
    // logged rows (AND bet_line IS NULL) as a backstop.
    if (preRow.bet_line != null) {
      const shortNote = 'Model no longer recommends: ' + _notEmittedShortReason(suppressed, reasonKey, REASON_TEXT, dType, dSide, outSuppressed);
      if (preRow.notes !== shortNote) {
        q.noteLoggedBetNotEmitted.run(shortNote, preRow.id);
        try {
          q.insertBetSignalAudit({
            signal_id: preRow.id, game_date: gameRow.game_date, game_id: gameRow.game_id,
            signal_type: dType, signal_side: dSide, action: 'no_longer_emitted',
            bet_line: preRow.bet_line, closing_line: preRow.closing_line, clv: preRow.clv,
            source: 'process_game_signals_upsert',
            detail: shortNote + ' | ' + note,
          });
        } catch (e) { /* audit failure must not block lifecycle */ }
        console.log('[model] Logged bet kept active, no longer emitted: ' + dType + '/' + dSide + ' | ' + note);
      }
      continue;
    }

    q.deactivateSignal.run(note, gameRow.game_date, gameRow.game_id, dType, dSide);
    try {
      q.insertBetSignalAudit({
        signal_id: preRow.id,
        game_date: gameRow.game_date,
        game_id: gameRow.game_id,
        signal_type: dType,
        signal_side: dSide,
        action: 'deactivated',
        bet_line: preRow.bet_line,
        closing_line: preRow.closing_line,
        clv: preRow.clv,
        source: 'process_game_signals_upsert',
        detail: note,
      });
    } catch (e) { /* audit failure must not block lifecycle */ }
    console.log('[model] Deactivated stale signal: ' + dType + '/' + dSide + ' | ' + note);
  }
  return { model, signals };
}

// Fetch statsapi's schedule for dateStr and upsert every game it returns.
// Idempotent — upsertGame ON CONFLICT(game_date, game_id) preserves all
// downstream-written fields (odds, model, lineup confirmations) and only
// touches the matchup + SP columns the bootstrap is responsible for.
//
// Used by every job that needs "schedule is current" before its real
// work — runOddsJob and runWeatherJob both call it at the top, so an
// overnight schedule change (e.g. a postponement makeup added after
// last night's prefetch) gets a game_log row before odds/weather try
// to enrich it. runLineupJob keeps its own inline bootstrap loop because
// it has additional pre-bootstrap cleanup (dropping stale unplayed rows).
//
// Returns the array of rows from fetchSchedule (empty on fetch failure
// — failure is non-fatal, callers degrade open).

// Odds-cron tail refresh (feat/upsert-signal-refresh, 2026-07-08).
// Lightweight per-side rewrite of bet_signals.market_line + edge_pct
// against fresh venue-comparison rows, WITHOUT rebuilding the model.
// Called from runOddsJob's tail so a market move re-anchors edges even
// between full lineup-cron passes.
//
// Design rulings enforced here:
//
//   Staleness guard — skip games where the LATEST lineup capture is
//   newer than the row's last baseline write. bet_signals.updated_at
//   is bumped by processGameSignals when the model output persists;
//   game_log.lineups_quality_at is bumped when RotoWire pushes a new
//   lineup. If lineups_quality_at > updated_at, the persisted model
//   snapshot is stale relative to the lineup that shipped after it;
//   refreshing edge from a stale model against fresh prices produces
//   a false-precision number. Skip; next full processGameSignals pass
//   picks it up cleanly.
//
//   Freeze — skip games with game_log.odds_locked_at set. The T-10
//   pregame freeze rule from PR #163 applies here too.
//
//   Locked-row protection — never touch bet_signals rows with
//   bet_locked_at IS NOT NULL (WHERE guard on the UPDATE).
//
//   Fallback tiers (owner's tightened ruling):
//     tier 1: venue winner's net_american (fillable, fee-adjusted).
//             venue_stale = 0.
//     tier 2: Kalshi net_american (fillable, fee-adjusted, when tier 1
//             is unavailable OR venue-aware is OFF). venue_stale = 1.
//     tier 3: raw game_log.market_*_ml Kalshi-direct capture. Last
//             resort when Kalshi book is not computable. venue_stale = 1.
//
// Returns { refreshed, staleSkip, lockedGameSkip, lockedRowSkip,
//           lockedByOdds, unchanged }.
async function refreshSignalBaselines(dateStr, settings, opts) {
  const stats = { refreshed: 0, staleSkip: 0, lockedGameSkip: 0, lockedRowSkip: 0, unchanged: 0, noComparison: 0, snapshotServed: 0 };
  const _venueAware = !!(settings && settings.SIGNAL_VENUE_AWARE_ENABLED);
  let venueRowsByGid = (opts && opts.venueRowsByGid) || null;
  if (_venueAware && !venueRowsByGid) {
    try { venueRowsByGid = await _fetchVenueSlateCached(dateStr); }
    catch (e) { console.warn('[refresh-tail] venue fetch failed: ' + e.message); venueRowsByGid = {}; }
  }
  const activeRows = db.prepare(
    "SELECT bs.id, bs.game_id, bs.signal_type, bs.signal_side, bs.market_line, bs.model_line, bs.edge_pct, bs.category, bs.price_venue, bs.venue_stale, bs.bet_locked_at, bs.updated_at, bs.created_at, bs.lineup_hash, "
  + "gl.odds_locked_at, gl.lineups_quality_at, gl.market_away_ml, gl.market_home_ml, gl.ml_xcheck_status, gl.ml_xcheck_source, "
  + "gl.away_lineup_json, gl.home_lineup_json, gl.away_lineup_status, gl.home_lineup_status "
  + "FROM bet_signals bs JOIN game_log gl ON gl.game_date = bs.game_date AND gl.game_id = bs.game_id "
  + "WHERE bs.game_date = ? AND bs.is_active = 1 AND bs.signal_type = 'ML'"
  ).all(dateStr);
  const updateStmt = db.prepare(
    "UPDATE bet_signals SET market_line=?, edge_pct=?, price_venue=?, venue_stale=?, "
  + "ml_price_source=?, ml_xcheck_status=?, ml_xcheck_source=?, ml_depth_usd=?, ml_depth_reason=?, updated_at=datetime('now') "
  + "WHERE id=? AND bet_locked_at IS NULL"
  );
  // Snapshot-fallback tier (feat/venue-comparison-resilience, 2026-07-10).
  // When a live cmpRow isn't available (Poly/Kalshi transient failure OR
  // 60s-cache-expired-and-refresh-failed OR game_id not matched), load
  // the most recent snapshot from venue_comparison_snapshot and use it
  // as tier-1 IF the snapshot age is within SNAPSHOT_FRESH_MAX_MS
  // (parameterized, default 30 min per owner ruling).
  //
  // Rationale: 07-10 incident — 100% of active ML signals ended up at
  // tier-3 raw game_log captures because the tail-refresh at 18:00 UTC
  // hit an empty live-fetch and the pre-fix code fell through. The
  // snapshot from 17:54:11 UTC (6 min stale) held valid venue-winner
  // nets — under the new logic those become tier-1 with venue_stale=0
  // (the row didn't downgrade even though the live fetch failed).
  const SNAPSHOT_FRESH_MAX_MS = Number((settings && settings.SNAPSHOT_FRESH_MAX_MS) || 30 * 60 * 1000);
  const snapStmt = db.prepare(
    "SELECT snapshot_at, snapshot_json FROM venue_comparison_snapshot "
  + "WHERE game_date=? AND game_id=?"
  );
  const snapshotCache = {};
  function loadFreshSnapshotForGid(gid) {
    if (snapshotCache[gid] !== undefined) return snapshotCache[gid];
    const s = snapStmt.get(dateStr, gid);
    if (!s) { snapshotCache[gid] = null; return null; }
    try {
      const ageMs = Date.now() - new Date(s.snapshot_at).getTime();
      if (ageMs > SNAPSHOT_FRESH_MAX_MS) { snapshotCache[gid] = null; return null; }
      const parsed = JSON.parse(s.snapshot_json);
      parsed._snapshot_at = s.snapshot_at;
      parsed._snapshot_age_ms = ageMs;
      snapshotCache[gid] = parsed;
      return parsed;
    } catch (e) { snapshotCache[gid] = null; return null; }
  }
  const impliedP = ml => ml < 0 ? Math.abs(ml)/(Math.abs(ml)+100) : 100/(ml+100);
  for (const row of activeRows) {
    // 1) Per-bet freeze
    if (row.bet_locked_at) { stats.lockedRowSkip++; continue; }
    // 2) T-10 pregame freeze (game-level)
    if (row.odds_locked_at) { stats.lockedGameSkip++; continue; }
    // 3) Staleness guard: skip only when the lineup CONTENT changed since
    //    this row was last written by processGameSignals. The prior guard
    //    used the lineups_quality_at timestamp, which bumps on every
    //    RotoWire pull even when RotoWire re-served an identical lineup
    //    — that froze the tail-refresh on rows RotoWire touched without
    //    materially changing (07-10 incident: 5 games stuck at
    //    updated_at='2026-07-09' with venue_stale=1 tier-3 baselines).
    //
    //    Hash mismatch means processGameSignals is about to rewrite
    //    model_line off a fresh lineup — refreshing market_line here
    //    would compute an interim edge against stale model_line.
    //
    //    Fail-open on NULL row.lineup_hash (row emitted before this
    //    migration): refresh, don't skip. The tail-refresh only touches
    //    market_line/edge_pct/price_venue/venue_stale, never model_line,
    //    so at worst the row edge_pct lands one pass early.
    const currentLineupHash = _computeLineupHash({
      away_lineup_json:   row.away_lineup_json,
      home_lineup_json:   row.home_lineup_json,
      away_lineup_status: row.away_lineup_status,
      home_lineup_status: row.home_lineup_status,
    });
    if (row.lineup_hash && currentLineupHash && row.lineup_hash !== currentLineupHash) {
      stats.staleSkip++;
      continue;
    }
    // 4) Pick baseline per fallback tiers.
    //    tier 1a: live venue winner
    //    tier 1b: snapshot venue winner (age ≤ SNAPSHOT_FRESH_MAX_MS)
    //            — same semantics as tier 1a, marked venue_stale=0
    //    tier 2:  Kalshi net-at-size (from either live cmpRow or fresh
    //            snapshot; fee-adjusted, venue_stale=1)
    //    tier 3:  raw game_log Kalshi-direct capture (venue_stale=1)
    let cmpRow = venueRowsByGid ? venueRowsByGid[row.game_id] : null;
    let servedFromSnapshot = false;
    if (!cmpRow && _venueAware) {
      const snap = loadFreshSnapshotForGid(row.game_id);
      if (snap) { cmpRow = snap; servedFromSnapshot = true; }
    }
    // Market-sanity guard for the venue-aware pair (2026-07-28 CLE-CIN
    // DH). _pickBestML runs per-side independently, so the two sides of a
    // refresh over one active_row can silently combine into an incoherent
    // pair. Compute both sides' winners here, check the pair, and skip
    // the write if it fails — the row keeps its prior last-good baseline
    // until the next cron. Counter surfaces in stats so an operator can
    // notice when the guard fires broadly. Only runs on the venue-aware
    // (tier-1) path; Kalshi-solo tier-2 is single-source and pair-
    // coherent by construction.
    let pairSuppressed = false;
    if (_venueAware && cmpRow) {
      const winA = _pickBestML(cmpRow, 'away');
      const winH = _pickBestML(cmpRow, 'home');
      if (winA && winH) {
        const pairReason = checkMarketMLPairSanity(winA.ml, winH.ml);
        if (pairReason) {
          pairSuppressed = true;
          console.warn('[refresh-tail] ' + dateStr + '/' + row.game_id
            + ' (signal_id ' + row.id + '): venue-pair rejected — ' + pairReason
            + '; leaving prior baseline in place');
        }
      }
    }
    let newMarket = null, newVenue = null, newStale = 1;
    if (_venueAware && cmpRow && !pairSuppressed) {
      const best = _pickBestML(cmpRow, row.signal_side);
      if (best) { newMarket = best.ml; newVenue = best.venue; newStale = 0; }
    }
    if (newMarket == null && cmpRow) {
      // Tier 2: Kalshi net (fillable, fee-adjusted). Same tier whether
      // sourced from live cmpRow or fresh snapshot.
      const K = cmpRow.kalshi && cmpRow.kalshi[row.signal_side];
      if (K && K.net_american != null && !K.partial) {
        newMarket = K.net_american; newVenue = 'kalshi'; newStale = 1;
      }
    }
    // Tier 3 raw-capture fallback removed (feat/demote-unabated,
    // 2026-07-10). Post-#230 the game_log.market_*_ml columns hold
    // Kalshi/Poly baselines only (never Unabated), so the "last resort
    // raw capture" was either (a) already Kalshi/Poly and thus
    // redundant with tier-1/2, or (b) NULL because neither venue
    // covered the game. Snapshot-fallback tier from #166 replaces this
    // path. Downstream: unchanged unlocked rows stay at their prior
    // Kalshi/Poly value until a future cron resolves fresh data.
    if (newMarket == null) { stats.noComparison++; continue; }
    if (servedFromSnapshot) stats.snapshotServed++;
    // 5) Skip write if nothing changed.
    if (newMarket === row.market_line && newVenue === row.price_venue && (newStale ? 1 : 0) === row.venue_stale) {
      stats.unchanged++;
      continue;
    }
    // 6) Recompute edge from the persisted model_line snapshot. Same
    //    formula as services/model.js:getSignals; category tells us
    //    which side of the edge lives on this row.
    const modelP = impliedP(row.model_line);
    const marketP = impliedP(newMarket);
    const newEdge = Math.max(0, modelP - marketP);
    // Provenance moves with the baseline it describes (#484); display only.
    const _d = depthForSignal(cmpRow, newVenue, row.signal_side);
    const res = updateStmt.run(newMarket, parseFloat(newEdge.toFixed(4)), newVenue, newStale,
      normVenue(newVenue), row.ml_xcheck_status || null, row.ml_xcheck_source || null, _d.usd, _d.reason, row.id);
    if (res.changes > 0) {
      stats.refreshed++;
      try {
        q.insertBetSignalAudit({
          signal_id: row.id,
          game_date: dateStr,
          game_id: row.game_id,
          signal_type: row.signal_type,
          signal_side: row.signal_side,
          action: 'refresh_odds_tail',
          bet_line: null,
          closing_line: null,
          clv: null,
          source: 'refreshSignalBaselines',
          detail: JSON.stringify({
            market_line: { from: row.market_line, to: newMarket },
            edge_pct:    { from: row.edge_pct,    to: parseFloat(newEdge.toFixed(4)) },
            price_venue: { from: row.price_venue, to: newVenue },
            venue_stale: { from: row.venue_stale, to: newStale },
            source:      servedFromSnapshot ? 'snapshot' : (cmpRow ? 'live' : 'game_log_capture'),
            snapshot_at: servedFromSnapshot && cmpRow ? cmpRow._snapshot_at : null,
            snapshot_age_ms: servedFromSnapshot && cmpRow ? cmpRow._snapshot_age_ms : null,
          }),
        });
      } catch (e) { /* audit failure never blocks refresh */ }
    }
  }
  return stats;
}

// statsapi-side SP capture with backfill, shared by both bootstrap paths
// (ensureScheduleBootstrap above and runLineupJob's inline bootstrap loop).
//
// Priority order (highest wins):
//   1. THIS pass's statsapi probable (bootObj.name) — fresh + authoritative.
//   2. existingRow.statsapi_<away|home>_sp — already captured by a prior pass.
//   3. existingRow.<away|home>_sp, IFF rotowire_<away|home>_sp doesn't
//      match it (rules out RotoWire-fill as the source of the value).
//      Catches:
//       - rows written before this branch's schema existed (statsapi_*_sp
//         was added recently; pre-branch writes never populated it).
//       - mid-day bootstrap passes where statsapi cleared its probable
//         (g.away_sp is null this pass, but earlier in the day it had a
//         value that's now sitting in away_sp via the upsert's COALESCE).
//         Without this backfill the column stays null and the conflict
//         flag silently fails to fire for doubleheader g2 legs, which
//         statsapi often shows-then-clears the probable for.
//   4. null — preserve whatever's in the column (likely null).
//
// Live bug this fixes: det-bal-g2 on 2026-05-24 had bootstrap log
// 'away_sp=null' but existingRow.away_sp held 'Framber Valdez' at merge
// time (carried via COALESCE from an earlier pass / day). statsapi_away_sp
// stayed null, so the conflict detector saw "either side null" and
// returned 0 instead of catching the genuine Valdez-vs-Melton mismatch.
function deriveStatsapiSp(bootObj, existing, sourceKey) {
  if (bootObj && bootObj.name) return bootObj.name;
  if (!existing) return null;
  const existingStatsapi = existing['statsapi_' + sourceKey];
  if (existingStatsapi) return existingStatsapi;
  const existingMerged = existing[sourceKey];
  const existingRotowire = existing['rotowire_' + sourceKey];
  if (existingMerged && existingMerged !== existingRotowire) {
    return existingMerged;
  }
  return null;
}

async function ensureScheduleBootstrap(dateStr) {
  let rows = [];
  try {
    rows = await fetchSchedule(dateStr);
  } catch (e) {
    console.warn('[bootstrap] statsapi fetch failed for ' + dateStr + ': ' + e.message);
    return [];
  }
  for (const g of rows) {
    const existingRow = q.getGameById.get(dateStr, g.game_id);
    // statsapi is the authoritative source; values flow through unchanged.
    // Log source attribution so the per-game write trail is greppable —
    // pairs with the [lineups] write log in runLineupJob's RotoWire path.
    console.log('[bootstrap] ' + g.game_id + ' write from statsapi: '
      + 'away_sp=' + (g.away_sp ? g.away_sp.name : 'null') + ', '
      + 'home_sp=' + (g.home_sp ? g.home_sp.name : 'null') + ', '
      + 'game_time=' + (g.time || 'null'));
    q.upsertGame.run({
      game_date: dateStr,
      game_id: g.game_id,
      away_team: g.away_team,
      home_team: g.home_team,
      game_time: g.time || null,
      away_sp: g.away_sp ? g.away_sp.name : null,
      away_sp_hand: g.away_sp ? g.away_sp.hand : null,
      home_sp: g.home_sp ? g.home_sp.name : null,
      home_sp_hand: g.home_sp ? g.home_sp.hand : null,
      // The id the schedule feed already gave us, persisted so joins do
      // not have to re-derive it from an abbreviated name. Null when the
      // feed had no probable pitcher; the name fallback covers those.
      away_sp_id: g.away_sp && g.away_sp.id != null ? Number(g.away_sp.id) : null,
      home_sp_id: g.home_sp && g.home_sp.id != null ? Number(g.home_sp.id) : null,
      // Per-source SP capture: bootstrap is the statsapi source. Persist
      // statsapi's probable SPs distinctly so they survive even if the
      // merged away_sp/home_sp gets a different value from a later pass.
      // rotowire_*_sp null here → COALESCE preserves any value RotoWire
      // already wrote. deriveStatsapiSp handles backfill when this pass's
      // statsapi probable is null but the row already carries a non-
      // RotoWire-sourced value (see helper definition above).
      statsapi_away_sp: deriveStatsapiSp(g.away_sp, existingRow, 'away_sp'),
      statsapi_home_sp: deriveStatsapiSp(g.home_sp, existingRow, 'home_sp'),
      rotowire_away_sp: null,
      rotowire_home_sp: null,
      // statsapi never carries the announced bulk; only RotoWire's PRIM
      // tag does. Null here lets the upsert COALESCE preserve any value
      // a prior RotoWire pass already wrote.
      bulk_guy_away_announced: null,
      bulk_guy_home_announced: null,
      // SP proj_ip is captured by the lineup-job (which has the canonical
      // SP names). Bootstrap passes null and COALESCE preserves any value
      // already written.
      away_sp_proj_ip: null,
      home_sp_proj_ip: null,
      // F4 forecast IP is captured by the lineup-job too. Same null +
      // COALESCE pattern as proj_ip — bootstrap never writes these.
      away_sp_forecast_ip: null,
      home_sp_forecast_ip: null,
      away_sp_forecast_n_priors: null,
      home_sp_forecast_n_priors: null,
      away_bulk_forecast_ip: null,
      home_bulk_forecast_ip: null,
      away_opener_forecast_ip: null,
      home_opener_forecast_ip: null,
      market_away_ml: existingRow ? (existingRow.market_away_ml || null) : null,
      market_home_ml: existingRow ? (existingRow.market_home_ml || null) : null,
      market_total:   existingRow ? existingRow.market_total : null,
      park_factor:    existingRow ? existingRow.park_factor : 1.0,
      // Carries the row's existing stamp rather than minting one: this
      // pass copies a factor, it does not resolve one. COALESCE on the
      // conflict path means null here preserves what is stored anyway.
      park_factor_source: existingRow ? existingRow.park_factor_source : null,
      model_away_ml:  existingRow ? existingRow.model_away_ml : null,
      model_home_ml:  existingRow ? existingRow.model_home_ml : null,
      model_total:    existingRow ? existingRow.model_total : null,
      lineup_source:  existingRow ? existingRow.lineup_source : 'auto',
      venue_id:       g.venue_id != null ? g.venue_id : (existingRow ? existingRow.venue_id : null),
      venue_name:     g.venue_name != null ? g.venue_name : (existingRow ? existingRow.venue_name : null),
      game_number:    g.game_number != null ? g.game_number : 1,
      game_pk:        g.game_pk != null ? g.game_pk : null,
    });
  }
  if (rows.length > 0) console.log('[bootstrap] statsapi upserted ' + rows.length + ' row(s) for ' + dateStr);
  return rows;
}

// THE WRONG-DATE ORPHAN DELETE. (narrowed 2026-09-21)
//
// This used to be, at both call sites below:
//
//   DELETE FROM game_log WHERE game_date=? AND away_score IS NULL
//
// i.e. every unplayed row for the date, followed by a re-insert from
// statsapi. That discarded the whole row and not just the columns the
// re-insert rewrites, because a fresh INSERT reaches none of
// upsertGame's ON CONFLICT guards:
//
//   124 of game_log's 165 columns are not named by the INSERT at all
//   (weather among them: temp_f, wind_*, temp_run_adj, roof_*,
//   weather_* -- 99-100% populated before a refresh), and 11 more are
//   supplied as `existingRow ? existingRow.x : <default>` while
//   `existingRow` is read AFTER the delete and is therefore always
//   undefined. park_factor reset to a plausible-looking 1.0 that way.
//
// Reported instance: 2026-09-16, a manual Pull Weather at 10:09 wiped
// by the lineup pull at 10:14, temp_f NULL on 15 games. Lineup pulls
// run ten times a day; only some are followed by a weather job.
//
// WHAT THE ORIGINAL DELETE WAS FOR. Commit 3e71b5c (2026-04-20) added
// it alongside a fail-closed fix to services/scraper.js's RotoWire date
// guard. The guard had been fail-open, so an unmatched date silently
// wrote YESTERDAY's lineups under today's dateStr; the delete cleaned
// up rows that bug had already produced. The same commit stopped them
// being produced.
//
// WHY A NARROW DELETE IS STILL RIGHT, rather than none at all.
// fetchSchedule's auto-prune (services/scraper.js ~1391) now removes
// schedule orphans properly -- soft-delete, an audit row, a guard for
// locked bets, and a guard against pruning on a statsapi outage -- and
// it runs earlier in this same job. But it only considers rows with
// `game_pk IS NOT NULL`, and a wrong-date RotoWire row has no game_pk.
// That residual class is exactly what this deletes, and nothing else:
//
//   unplayed  AND  game_pk IS NULL  AND  not among the ids we are
//   about to write
//
// A real game on today's slate fails all three tests, so its row
// survives, upsertGame takes the ON CONFLICT path, and the 36 columns
// that clause touches are the only ones that move -- none of them
// weather. Verified: node scripts/test-lineup-refresh-preserves.js
function buildOrphanDeleteSql(idCount) {
  if (!Number.isInteger(idCount) || idCount < 1) {
    throw new Error('buildOrphanDeleteSql needs the count of ids being written; '
      + 'got ' + idCount + '. Deleting without that list would be the old '
      + 'unscoped sweep.');
  }
  return 'DELETE FROM game_log WHERE game_date=? AND away_score IS NULL '
    + 'AND game_pk IS NULL AND game_id NOT IN ('
    + new Array(idCount).fill('?').join(',') + ')';
}

async function runLineupJob(dateStr) {
  dateStr = dateStr || todayStr();
  console.log('[lineup-job] Starting for ' + dateStr);
  let gamesUpdated = 0;
  try {
    // Step 0: belt-and-suspenders roster freshness check
    // (fix/roster-staleness-on-lineup-pass). The 6AM PT cron is the
    // only scheduled roster refresh, so any callup/IL-return whose
    // status.code='A' lands AFTER 6AM PT today is invisible to the
    // catcher-framing resolver (and any other team_rosters consumer)
    // for the remainder of the day. runRosterJobIfStale only fires
    // the statsapi pull when the most recent team_rosters row is
    // older than maxAgeHrs — so on a healthy 6AM cron this is a fast
    // no-op skip, but lineup-job passes after midday will catch
    // mid-morning + early-afternoon transactions before they break
    // signal scoring. 4h chosen so the 8AM lineup-job sees the 6AM
    // roster (2h old → skip), the noon lineup-job triggers a refresh
    // (6h old), and post-noon passes piggyback on the noon refresh
    // until the 5-6PM pass triggers another. Caps max-callup-
    // staleness at ~4h instead of 24h with no new cron entries.
    try {
      await runRosterJobIfStale(4);
    } catch (e) {
      console.warn('[lineup-job] runRosterJobIfStale failed (non-fatal): ' + (e && e.message));
    }

    // Step 1: bootstrap game_log from statsapi schedule. statsapi has the
    // canonical schedule (matchups + scheduled time + probable SPs) for
    // dates well before RotoWire publishes. Bootstrap rows are upserted
    // immediately; if the chained RotoWire fetch later fails or skips, the
    // bootstrap rows remain — which is exactly what the caller needs for
    // future-date "Load Games" UI clicks. Bootstrap failure is logged but
    // not fatal: we still proceed to RotoWire so an error in statsapi
    // doesn't block confirmed-lineup ingestion when both sources are alive.
    let bootstrapRows = [];
    try {
      bootstrapRows = await fetchSchedule(dateStr);
    } catch (e) {
      console.warn('[lineup-job] statsapi bootstrap failed for ' + dateStr + ': ' + e.message);
    }
    if (bootstrapRows.length > 0) {
      // Drop wrong-date orphans ONLY -- see buildOrphanDeleteSql above
      // for why this is no longer "every unplayed row". The rows for the
      // games we are about to write survive, so the upsert below takes
      // the ON CONFLICT path and everything it does not name (weather,
      // opener detection, bullpen wOBA, market prices, lineups) stays.
      // Wrapped in try/catch because bet_signals FK blocks the delete
      // when a signal has a user-locked bet_line -- the upsert still
      // updates via ON CONFLICT in that case.
      try {
        const keepIds = bootstrapRows.map(g => g.game_id);
        const info = db.prepare(buildOrphanDeleteSql(keepIds.length)).run(dateStr, ...keepIds);
        if (info.changes > 0) console.log('[lineup-job] Removed ' + info.changes + ' wrong-date orphan row(s) for ' + dateStr + ' (pre-bootstrap; no game_pk, not in the statsapi slate)');
      } catch (e) {
        console.warn('[lineup-job] Pre-bootstrap orphan cleanup skipped (likely bet_signals FK):', e && e.message);
      }
      for (const g of bootstrapRows) {
        const existingRow = q.getGameById.get(dateStr, g.game_id);
        console.log('[bootstrap] ' + g.game_id + ' write from statsapi: '
          + 'away_sp=' + (g.away_sp ? g.away_sp.name : 'null') + ', '
          + 'home_sp=' + (g.home_sp ? g.home_sp.name : 'null') + ', '
          + 'game_time=' + (g.time || 'null'));
        q.upsertGame.run({
          game_date: dateStr,
          game_id: g.game_id,
          away_team: g.away_team,
          home_team: g.home_team,
          game_time: g.time || null,
          away_sp: g.away_sp ? g.away_sp.name : null,
          away_sp_hand: g.away_sp ? g.away_sp.hand : null,
          home_sp: g.home_sp ? g.home_sp.name : null,
          home_sp_hand: g.home_sp ? g.home_sp.hand : null,
          // The id the schedule feed already gave us, persisted so joins do
          // not have to re-derive it from an abbreviated name. Null when the
          // feed had no probable pitcher; the name fallback covers those.
          away_sp_id: g.away_sp && g.away_sp.id != null ? Number(g.away_sp.id) : null,
          home_sp_id: g.home_sp && g.home_sp.id != null ? Number(g.home_sp.id) : null,
          // Per-source SP capture: bootstrap is the statsapi source. Same
          // pattern as ensureScheduleBootstrap above. deriveStatsapiSp
          // handles the backfill case (see helper definition near the top
          // of this module) — critical for doubleheader g2 legs where
          // statsapi sometimes shows-then-clears a probable mid-day.
          statsapi_away_sp: deriveStatsapiSp(g.away_sp, existingRow, 'away_sp'),
          statsapi_home_sp: deriveStatsapiSp(g.home_sp, existingRow, 'home_sp'),
          rotowire_away_sp: null,
          rotowire_home_sp: null,
          // statsapi bootstrap doesn't know about PRIM; null preserves any
          // existing RotoWire-written value via COALESCE in upsertGame.
          bulk_guy_away_announced: null,
          bulk_guy_home_announced: null,
          // statsapi bootstrap leaves proj_ip to the lineup-job pass.
          away_sp_proj_ip: null,
          home_sp_proj_ip: null,
          // F4 forecast IP also left to the lineup-job pass.
          away_sp_forecast_ip: null,
          home_sp_forecast_ip: null,
          away_sp_forecast_n_priors: null,
          home_sp_forecast_n_priors: null,
          away_bulk_forecast_ip: null,
          home_bulk_forecast_ip: null,
          away_opener_forecast_ip: null,
          home_opener_forecast_ip: null,
          // Preserve all downstream-written fields when the row already
          // exists. Bootstrap is matchup + SP only; everything else is owned
          // by other jobs (odds, model, lineup confirmations).
          market_away_ml: existingRow ? (existingRow.market_away_ml || null) : null,
          market_home_ml: existingRow ? (existingRow.market_home_ml || null) : null,
          market_total:   existingRow ? existingRow.market_total : null,
          park_factor:    existingRow ? existingRow.park_factor : 1.0,
          park_factor_source: existingRow ? existingRow.park_factor_source : null,
          model_away_ml:  existingRow ? existingRow.model_away_ml : null,
          model_home_ml:  existingRow ? existingRow.model_home_ml : null,
          model_total:    existingRow ? existingRow.model_total : null,
          lineup_source:  existingRow ? existingRow.lineup_source : 'auto',
          venue_id:       g.venue_id != null ? g.venue_id : (existingRow ? existingRow.venue_id : null),
          venue_name:     g.venue_name != null ? g.venue_name : (existingRow ? existingRow.venue_name : null),
          // statsapi is the source of truth for doubleheader markers.
          game_number:    g.game_number != null ? g.game_number : 1,
          game_pk:        g.game_pk != null ? g.game_pk : null,
        });
      }
      console.log('[lineup-job] statsapi bootstrap upserted ' + bootstrapRows.length + ' rows for ' + dateStr);
    }

    // Step 2: RotoWire enrichment. If RotoWire skips (date mismatch / past
    // / future), we still consider the job a success when bootstrap rows
    // landed — the user gets matchups + probable SPs even without
    // confirmed lineups.
    //
    // Split fetch into raw + parse so the snapshot system can capture the
    // upstream HTML before any Cheerio parsing; /api/replay/lineups re-runs
    // parseLineupsHtml against the captured payload.
    const rawResp = await fetchLineupsRaw(dateStr);
    let result;
    if (rawResp.skipped) {
      result = rawResp;
    } else {
      writeSnapshot('lineups', dateStr, { html: rawResp.html, fetched_at: rawResp.fetched_at });
      result = parseLineupsHtml(rawResp.html, dateStr);
    }

    if (result && result.skipped) {
      console.log('[lineup-job] RotoWire skipped: ' + result.message);
      const successFromBootstrap = bootstrapRows.length > 0;
      const cronStatus = successFromBootstrap ? 'bootstrap-only' : 'skipped';
      q.logCron.run('lineups', dateStr, cronStatus, result.message + (successFromBootstrap ? ' (statsapi bootstrap kept ' + bootstrapRows.length + ' rows)' : ''), bootstrapRows.length);
      return {
        success: successFromBootstrap,
        skipped: !successFromBootstrap,
        reason: result.reason,
        message: result.message,
        bootstrap: bootstrapRows.length,
        date: dateStr,
      };
    }

    const games = Array.isArray(result) ? result : [];
  // Normalize team codes — fix common scraper mistakes
  const TEAM_NORM = {'WSH':'WAS','OAK':'ATH','CWS':'CWS'};
  for (const g of games) {
    if (TEAM_NORM[g.away_team]) g.away_team = TEAM_NORM[g.away_team];
    if (TEAM_NORM[g.home_team]) g.home_team = TEAM_NORM[g.home_team];
    // Recompute game_id after normalization, preserving any '-g{N}'
    // doubleheader suffix that parseLineupsHtml assigned. Stripping it
    // here was the silent collapse that re-collided RotoWire's two DH
    // sections back into one game_id.
    const dhMatch = (g.game_id || '').match(/-g\d+$/);
    g.game_id = (g.away_team + '-' + g.home_team).toLowerCase() + (dhMatch ? dhMatch[0] : '');
  }
  // Deduplicate by game_id (keep last). With the DH suffix preserved
  // above, doubleheader legs now have distinct game_ids and survive dedup.
  const seen = {}; for (const g of games) seen[g.game_id] = g;
  games.length = 0; Object.values(seen).forEach(g => games.push(g));
    if (!games.length) {
      // RotoWire returned an empty list. If statsapi bootstrap landed rows,
      // the call still succeeded for the caller's purpose (game_log has
      // matchups + probable SPs). Otherwise the job genuinely failed.
      const successFromBootstrap = bootstrapRows.length > 0;
      const status = successFromBootstrap ? 'bootstrap-only' : 'error';
      const msg = 'No games returned from RotoWire' + (successFromBootstrap ? ' (statsapi bootstrap kept ' + bootstrapRows.length + ' rows)' : '');
      q.logCron.run('lineups', dateStr, status, msg, bootstrapRows.length);
      return successFromBootstrap
        ? { success: true, skipped: false, bootstrap: bootstrapRows.length, gamesUpdated: 0, date: dateStr }
        : { success: false, error: 'No games returned', date: dateStr };
    }

    // --- Horizon capture (2026-08-26) --------------------------------
    // Append this pull to lineup_captures, at whatever horizon it is.
    //
    // Placed HERE, after team normalisation and game_id recomputation, so
    // the captured game_id is the same key game_log uses -- capturing
    // before this point would store pre-normalisation ids (OAK/WSH, no DH
    // suffix) that no join could ever match.
    //
    // The capture is what makes the same-day horizon exist at all: these
    // same-day pulls already run nine times a day and have been discarded
    // by the COALESCE on game_log's proj_* snapshot since April. Nothing
    // below this block changes; the projected-snapshot behaviour is
    // deliberate and is left alone.
    //
    // NON-FATAL BY CONSTRUCTION. A capture failure must never take down a
    // lineup pull -- the pull feeds pricing, the capture feeds an analysis
    // that does not exist yet. Same rule as the feature-gate health call in
    // the 6AM chain.
    // The start ANCHOR has to exist before the capture reads it. game_log
    // only gets scheduled_start_utc from refreshFirstPitch, which the 4AM
    // score job runs for YESTERDAY -- so without this, today's and
    // tomorrow's rows carry no anchor when the lineup crons fire, and every
    // capture would store lead_minutes=NULL. Not backfillable later:
    // first_pitch_utc does not exist for a game that has not started.
    //
    // onlyMissing keeps it cheap. After the first pull of the day there is
    // nothing left to fetch, so the remaining nine pulls skip it entirely.
    try { await refreshFirstPitch(dateStr, { onlyMissing: true }); }
    catch (e) { console.warn('[first-pitch] anchor refresh failed (non-fatal): ' + (e && e.message)); }

    try {
      const { captureSlate } = require('./lineup-capture');
      const cap = captureSlate(games, dateStr, rawResp && rawResp.fetched_at);
      console.log('[lineup-capture] ' + dateStr + ' horizon=' + (cap.horizon || 'none')
        + ' rows=' + cap.written + ' started_blocks=' + cap.started
        + ' no_anchor=' + cap.noAnchor
        + (cap.reason ? ' reason=' + cap.reason : ''));
    } catch (e) {
      console.error('[lineup-capture] failed (non-fatal):', e && e.message);
    }

    // The second cleanup is GONE. (2026-09-21)
    //
    // It ran only when the statsapi bootstrap returned nothing, and in
    // that state there is no id list to scope a delete against -- the
    // only form available is the unscoped "every unplayed row" sweep
    // that cost the 2026-09-16 weather wipe.
    //
    // An empty statsapi response is also precisely when pruning is
    // least safe. fetchSchedule's own auto-prune refuses to run on it
    // for that reason ("prune skipped: statsapi returned 0 games (avoid
    // wiping slate on transient outage)"), and this had the opposite
    // policy on the same signal. Leaving a stale row costs a wrong row;
    // deleting the slate during an upstream outage costs the slate.
    //
    // Wrong-date orphans are still removed on every pass where
    // statsapi DID answer, which is the pass that can tell them apart.

    const settings = getSettings();
    const wobaIdx = getWobaIndex();

    // F4 SP IP-per-start forecast index. Built once per slate; reused for
    // every game. The pure forecast function (services/model.js
    // forecastSpIP) takes this index and a pitcher mlb_id plus the game
    // date, and returns a Bayesian-shrinkage IP forecast. Diagnostic in
    // this PR — the model does not yet consume these values (PR 4 wires
    // them into the SP/bullpen split).
    const spStartIndex = buildSpStartIndex(db, settings);
    if (spStartIndex.buildError) {
      console.warn('[lineup-job] SP forecast index build failed: ' + spStartIndex.buildError + ' — forecasts will use league baseline fallback');
    }
    // Helper: resolve a pitcher name on a given team to their mlb_id via
    // team_rosters, then call forecastSpIP. Returns the forecast IP (a
    // number), or null when:
    //   * name was missing,
    //   * neither the exact nor the diacritic-normalized roster row
    //     matched (pitcher not in team_rosters — produce a VISIBLE null
    //     rather than the silent league baseline that source!=='fallback'
    //     used to let through),
    //   * the forecast itself reported source='fallback' (no index data).
    // PR 4's gate accepts any non-null number; the COALESCE in upsertGame
    // preserves prior values when this is null.
    const rosterLookup = db.prepare(
      "SELECT mlb_id FROM team_rosters WHERE team=? AND player_name=?"
    );
    // Normalized-name fallback for accents / casing / punctuation.
    // Rotowire and other ingestion paths sometimes flatten 'Martín Pérez'
    // to 'Martin Perez', which the exact-match SQL above misses — the
    // pitcher was then silently treated as unknown and forecastSpIP
    // returned the ~5.45 IP league baseline tagged 'league_only'. With
    // 'league_only' upstream of the (source!=='fallback') gate, that
    // baseline flowed through as a real forecast. The map below catches
    // those cases at JS level. Built once per slate (small table, ~1200
    // rows). normName already does NFD-strip + lowercase + punctuation
    // collapse so it covers the brief's requested normalization and a
    // bit more.
    const rosterByNorm = new Map();
    for (const row of db.prepare(
      "SELECT team, player_name, mlb_id FROM team_rosters WHERE team IS NOT NULL AND player_name IS NOT NULL"
    ).all()) {
      const key = row.team + ':' + normName(row.player_name);
      // First write wins — if two roster rows normalize to the same key
      // on the same team, prefer the first (rare; would indicate a
      // duplicate roster row anyway).
      if (!rosterByNorm.has(key)) rosterByNorm.set(key, row.mlb_id);
    }
    // Returns an object so the writer can persist both the forecast IP
    // and the count of clean priors behind it (needed by the SP-weight
    // confidence haircut in services/model.js
    // computeSpPitWeightFromForecast). Returns null when truly no info.
    //
    // Semantics:
    //   - pitcher not in roster / source='fallback' → null. Persist
    //     null and let runModel fall through to SP_PIT_WEIGHT (0.80) —
    //     same as pre-haircut behavior; this case is structurally
    //     "we don't even know who's pitching."
    //   - source='league_only' → { forecast: f0_league, n_priors: 0 }.
    //     Pre-fix this returned null and the no-priors case landed at
    //     0.80; now we persist 0 priors so the haircut targets the
    //     low-confidence weight (~0.62) instead.
    //   - source='shrinkage' → { forecast, n_priors: total_clean_priors }.
    //     The graduated haircut ramps weight from low-conf back to the
    //     forecast-driven weight as n_priors grows.
    const forecastForPitcher = (pitcherName, team, role) => {
      if (!pitcherName || !team) return null;
      let mlbId = null;
      const r = rosterLookup.get(team, pitcherName);
      if (r) mlbId = r.mlb_id;
      if (mlbId == null) {
        const key = team + ':' + normName(pitcherName);
        if (rosterByNorm.has(key)) mlbId = rosterByNorm.get(key);
      }
      // Abbreviated-name fallback (docs/sp-forecast-abbrev-name-2026-07-04.md).
      // RotoWire occasionally writes SPs as 'Y. Yamamoto' / 'C. Sanchez' /
      // 'S. Woods Richardson'. Exact + normalized-exact both miss because
      // team_rosters has the full name ('Yoshinobu Yamamoto'). Without this
      // fallback the SP forecast column persisted null and the model priced
      // the pitcher at SP_FORECAST_LOW_CONF_TARGET=0.62 — the same
      // low-confidence weight assigned to a genuine no-priors pitcher. Fired
      // silently for ~20 games since 2026-03-01 (S. Woods Richardson,
      // E. Rodriguez, C. Sanchez, B. Williamson recurring).
      //
      // Pattern mirrors utils/names.js fuzzyLookup's isAbbrev branch: scope
      // the scan to this team, match by first-initial + last-name against
      // rosterByNorm. Only resolves when exactly one roster entry matches
      // (ambiguous cases like two 'E. Rodriguez' on the same team return
      // null and stay in the low-conf bucket — safer than resolving to the
      // wrong pitcher). Cost: O(roster-for-team) per unresolved abbrev,
      // typically ~40 entries — trivial vs. the forecastSpIP call itself.
      if (mlbId == null) {
        const norm = normName(pitcherName);
        const parts = norm.split(' ');
        const isAbbrev = parts.length >= 2 && parts[0].length === 1;
        if (isAbbrev) {
          const initial = parts[0];
          const last = parts[parts.length - 1];
          const prefix = team + ':';
          let matches = 0;
          let matchId = null;
          let matchNormName = null;
          for (const [k, v] of rosterByNorm.entries()) {
            if (!k.startsWith(prefix)) continue;
            const rn = k.slice(prefix.length);
            const p = stripSfx(rn).split(' ');
            if (p[p.length - 1] === last && p[0] && p[0][0] === initial) {
              matches++;
              matchId = v;
              matchNormName = rn;
              if (matches > 1) break;
            }
          }
          if (matches === 1) {
            mlbId = matchId;
            console.log('[forecast-for-pitcher] abbrev-resolved name=' + pitcherName
              + ' team=' + team + ' → ' + matchNormName + ' mlbId=' + mlbId);
          } else if (matches > 1) {
            console.log('[forecast-null-resolve] abbrev-ambiguous name=' + pitcherName
              + ' team=' + team + ' role=' + (role || 'start') + ' matches=' + matches);
          }
        }
      }
      if (mlbId == null) {
        // Distinct log tag for the health counter — greppable and structured.
        console.log('[forecast-null-resolve] name=' + pitcherName
          + ' team=' + team + ' role=' + (role || 'start') + ' reason=unresolved-name');
        return null;
      }
      const out = forecastSpIP({
        index: spStartIndex,
        pitcherMlbId: mlbId,
        gameDate: dateStr,
        settings,
        role: role || 'start',
      });
      console.log('[forecast-for-pitcher] name=' + pitcherName + ' team=' + team + ' role=' + (role || 'start') + ' mlbId=' + mlbId + ' source=' + out.source + ' forecast=' + (out.forecast != null ? out.forecast.toFixed(4) : 'null') + ' n_priors=' + ((out.components && out.components.total_clean_priors) || 0));
      if (out.source === 'fallback') {
        console.log('[forecast-null-resolve] name=' + pitcherName + ' team=' + team
          + ' role=' + (role || 'start') + ' reason=index-fallback mlbId=' + mlbId);
        return null;
      }
      // league_only persists with n_priors=0 (low-conf haircut target);
      // shrinkage persists with its actual prior count.
      const nPriors = (out.components && out.components.total_clean_priors) || 0;
      return { forecast: out.forecast, n_priors: nPriors };
    };
    // Back-compat unwrappers for the bulk/opener writes that don't need
    // n_priors (only the SP slot consumes the haircut today).
    const forecastIp     = (n, t, r) => { const v = forecastForPitcher(n, t, r); return v ? v.forecast : null; };
    const forecastNPriors = (n, t, r) => { const v = forecastForPitcher(n, t, r); return v ? v.n_priors : null; };
    // updateLineup also writes the proj_* snapshot columns wrapped in
    // COALESCE so the FIRST non-empty projected write wins and subsequent
    // updates (still projected, or transitioned to confirmed) preserve the
    // original snapshot. Caller passes the values when capture conditions
    // are met, null otherwise — when it passes null COALESCE is a no-op
    // (preserves existing, including null-staying-null when projection
    // never happened).
    const updateLineup = db.prepare(
    `UPDATE game_log SET
      away_lineup_json=?, home_lineup_json=?,
      away_lineup_status=?, home_lineup_status=?,
      proj_away_lineup_json = COALESCE(proj_away_lineup_json, ?),
      proj_home_lineup_json = COALESCE(proj_home_lineup_json, ?),
      proj_away_sp = COALESCE(proj_away_sp, ?),
      proj_home_sp = COALESCE(proj_home_sp, ?),
      proj_lineup_captured_at = COALESCE(proj_lineup_captured_at, ?),
      lineups_quality='fresh', lineups_quality_at=datetime('now'),
      updated_at=datetime('now')
     WHERE game_date=? AND game_id=?`
  );

    // Venue-aware signal edges (feat/venue-aware-signals). Prefetch the
    // slate-wide venue comparison once so per-game processGameSignals stays
    // synchronous. Off-path when the setting is off — the fetch is
    // skipped and processGameSignals runs without an override.
    let _venueRowsByGid = null;
    if (settings && settings.SIGNAL_VENUE_AWARE_ENABLED) {
      try {
        _venueRowsByGid = await _fetchVenueSlateCached(dateStr);
        console.log('[venue-aware] fetched ' + Object.keys(_venueRowsByGid).length + ' comparison rows for ' + dateStr);
      } catch (e) {
        console.warn('[venue-aware] prefetch failed for ' + dateStr + ' — falling back per-game to Kalshi-direct (venue_stale=1): ' + e.message);
        _venueRowsByGid = {};
      }
    }

    for (const g of games) {
      const gameId = g.game_id || makeGameId(g.away_team, g.home_team);
      let awayLU = (g.away_lineup || []).map(b => ({ name: b.name, hand: b.hand, pos: b.pos || null }));
      let homeLU = (g.home_lineup || []).map(b => ({ name: b.name, hand: b.hand, pos: b.pos || null }));

      // Manual lineup-override integration (feat/lineup-override-backend).
      // Rule: CONFIRMED WINS. The override is applied ONLY while the
      // incoming side's status is 'projected' (or null/bootstrap). When
      // RotoWire posts a 'confirmed' lineup for the side, the override
      // is auto-deleted and RotoWire's confirmed lineup is used (real
      // beats guess).
      //
      // Per-side independence: away override doesn't affect home, and
      // vice versa. Null-safety: no override → existing behavior
      // unchanged.
      const _luIncomingAwayStatus = g.away_lineup_status
        || (g.lineup_status === 'confirmed' ? 'confirmed' : 'projected');
      const _luIncomingHomeStatus = g.home_lineup_status
        || (g.lineup_status === 'confirmed' ? 'confirmed' : 'projected');
      const _luOvAway = q.getLineupOverride
        ? q.getLineupOverride.get(dateStr, gameId, 'away') : null;
      const _luOvHome = q.getLineupOverride
        ? q.getLineupOverride.get(dateStr, gameId, 'home') : null;
      if (_luOvAway) {
        if (_luIncomingAwayStatus === 'confirmed') {
          q.deleteLineupOverride.run(dateStr, gameId, 'away');
          console.log('[lineups] ' + gameId + '/away: confirmed lineup posted, clearing manual override');
        } else {
          try {
            const ovLu = JSON.parse(_luOvAway.lineup_json);
            if (Array.isArray(ovLu) && ovLu.length > 0) {
              awayLU = ovLu;
              console.log('[lineups] ' + gameId + '/away: using manual lineup_override ('
                + ovLu.length + ' batters), RotoWire projected lineup ignored');
            }
          } catch (e) {
            console.warn('[lineups] ' + gameId + '/away: lineup_override JSON parse failed (using RotoWire): ' + e.message);
          }
        }
      }
      if (_luOvHome) {
        if (_luIncomingHomeStatus === 'confirmed') {
          q.deleteLineupOverride.run(dateStr, gameId, 'home');
          console.log('[lineups] ' + gameId + '/home: confirmed lineup posted, clearing manual override');
        } else {
          try {
            const ovLu = JSON.parse(_luOvHome.lineup_json);
            if (Array.isArray(ovLu) && ovLu.length > 0) {
              homeLU = ovLu;
              console.log('[lineups] ' + gameId + '/home: using manual lineup_override ('
                + ovLu.length + ' batters), RotoWire projected lineup ignored');
            }
          } catch (e) {
            console.warn('[lineups] ' + gameId + '/home: lineup_override JSON parse failed (using RotoWire): ' + e.message);
          }
        }
      }

      const existingRow = q.getGameById.get(dateStr, gameId);
        // Lock odds 10min before game start — only for TODAY's games, never future dates
        const todayForLock = new Date().toLocaleDateString('en-CA',{timeZone:'America/Los_Angeles'});
        if (existingRow && !existingRow.odds_locked_at && existingRow.game_time && dateStr === todayForLock) {
          const tm = existingRow.game_time.match(/(\d+):(\d+)\s*(AM|PM)/i);
          if (tm) {
            let h=parseInt(tm[1]),mn=parseInt(tm[2]),ap=tm[3].toUpperCase();
            if(ap==='PM'&&h!==12)h+=12; if(ap==='AM'&&h===12)h=0;
            // game_time is stored in ET (scraper.fmtET, RotoWire's
            // .lineup__time). Subtract 3 hours to compare against PT
            // wall-clock. Cross-midnight wrap-around isn't a real case for
            // MLB so the simple modulo is safe.
            let gameMinsPT = h*60+mn - 3*60;
            if (gameMinsPT < 0) gameMinsPT += 24*60;
            const nowPT=new Date(new Date().toLocaleString('en-US',{timeZone:'America/Los_Angeles'}));
            const minsToGame=gameMinsPT-(nowPT.getHours()*60+nowPT.getMinutes());
            if(minsToGame<=10&&minsToGame>=-240){
              // The lock itself lives in lockGameOdds (shared with the
              // per-game lock pass, #488); same statements, label and detail.
              lockGameOdds(dateStr, gameId, minsToGame+'min', 'odds locked at game start gate');
            }
          }
        }
        // SP source precedence (gated by sp_prefer_rotowire, default ON):
        //   sp_prefer_rotowire = TRUE  (default, the current policy):
        //     RotoWire wins on conflict. RotoWire scrapes posted /
        //     announced lineups, which lead statsapi probables on
        //     reshuffled or doubleheader games (det-bal-g2 2026-05-24
        //     was the case that motivated this — statsapi had stale
        //     'Framber Valdez', RotoWire had correct 'Troy Melton').
        //   sp_prefer_rotowire = FALSE (legacy "Option B" precedence):
        //     statsapi wins on conflict — RotoWire can fill in when
        //     statsapi is null but cannot override a non-null statsapi.
        //     Kept reachable via the toggle so we can roll back without
        //     a redeploy if RotoWire-wins turns out worse.
        //
        // CRITICAL null-safety, INDEPENDENT OF THE TOGGLE: a NULL RotoWire
        // value never overwrites a present statsapi value. Both conflict
        // branches gate on `rwAwaySp` (resp. rwHomeSp) being truthy. When
        // RotoWire hasn't posted, the default `writeAwaySp = rwAwaySp`
        // is `null` and the upsert's COALESCE(excluded, existing) keeps
        // the statsapi value.
        //
        // game_time precedence is UNCHANGED — statsapi continues to own
        // game_time. Only the SP fields flip; the brief was explicit.
        //
        // sp_source_conflict still fires on every disagreement (in the
        // post-upsert block below) regardless of which value won the
        // merge — the flag is computed from the per-source columns, not
        // from the merged result.
        const SP_PREFER_ROTOWIRE = !!(settings && settings.SP_PREFER_ROTOWIRE);
        const rwAwaySp   = g.away_sp && g.away_sp.name || null;
        const rwHomeSp   = g.home_sp && g.home_sp.name || null;
        const rwAwayHand = g.away_sp && g.away_sp.hand || null;
        const rwHomeHand = g.home_sp && g.home_sp.hand || null;
        const rwTime     = g.time || null;
        let writeAwaySp = rwAwaySp, writeAwayHand = rwAwayHand;
        let writeHomeSp = rwHomeSp, writeHomeHand = rwHomeHand;
        let writeTime   = rwTime;

        // Piece 4 / durability guard (feat/opener-name-override): when
        // an opener_override carries a non-null opener_name for this
        // side, pin the SP to it BEFORE the conflict logic runs. Without
        // this, detectOpeners pins the SP correctly but the next
        // runLineupJob pass overwrites it with RotoWire's value
        // (was-cle 2026-05-25 case: RotoWire keeps reporting the bulk
        // pitcher in the SP slot, so without this guard the pin reverts
        // every lineup-job run).
        //
        // Per-side independent: an away override only pins away_sp;
        // home conflict logic still runs for the home side, and vice
        // versa. Bulk-only overrides (opener_name null) DO NOT touch
        // the SP — they only affect is_opener/bulk_guy via detectOpeners.
        //
        // The hand for the pinned name is set to null because the
        // override doesn't carry hand info — letting the upsert's
        // COALESCE preserve whatever's already in the row is safer
        // than asserting RotoWire's hand for the wrong pitcher (e.g.
        // RotoWire's rwAwayHand would be Littell's hand when the
        // override pins Poulin).
        //
        // Survives the SP_PREFER_ROTOWIRE toggle: a manual override is
        // more authoritative than either auto-source.
        const _ovAway = q.getOpenerOverride.get(dateStr, gameId, 'away');
        const _ovHome = q.getOpenerOverride.get(dateStr, gameId, 'home');
        const _awaySpPinned = !!(_ovAway && _ovAway.opener_name);
        const _homeSpPinned = !!(_ovHome && _ovHome.opener_name);
        // The pinned id/hand (feat/roster-pitcher-picker, 2026-09-19).
        // The comment above says the override "doesn't carry hand info"
        // -- it does now, when the operator picked from the roster
        // dropdown, so the hand is asserted instead of deferred and the
        // id is passed into upsertGame where the away_sp_id CASE's
        // "supplied id wins" branch takes it. Both stay NULL on the
        // free-text escape hatch, which restores exactly the previous
        // behaviour for that case: COALESCE keeps the stored hand, and
        // the changed name clears the stale id.
        const _pinHandOf = (v) => (v === 'L' || v === 'R' || v === 'S') ? v : null;
        let writeAwaySpId = null, writeHomeSpId = null;
        if (_awaySpPinned) {
          writeAwaySp = _ovAway.opener_name;
          writeAwayHand = _pinHandOf(_ovAway.opener_name_hand);
          writeAwaySpId = _ovAway.opener_name_id != null ? _ovAway.opener_name_id : null;
          console.log('[lineups] ' + gameId + '/away: SP pinned by opener_override'
            + " (opener_name='" + _ovAway.opener_name + "')"
            + (rwAwaySp && rwAwaySp !== _ovAway.opener_name
                ? ", RotoWire value '" + rwAwaySp + "' ignored"
                : ''));
        }
        if (_homeSpPinned) {
          writeHomeSp = _ovHome.opener_name;
          writeHomeHand = _pinHandOf(_ovHome.opener_name_hand);
          writeHomeSpId = _ovHome.opener_name_id != null ? _ovHome.opener_name_id : null;
          console.log('[lineups] ' + gameId + '/home: SP pinned by opener_override'
            + " (opener_name='" + _ovHome.opener_name + "')"
            + (rwHomeSp && rwHomeSp !== _ovHome.opener_name
                ? ", RotoWire value '" + rwHomeSp + "' ignored"
                : ''));
        }

        if (existingRow) {
          // Skip the away conflict logic when an override pinned the SP —
          // the override is more authoritative than either auto-source.
          if (!_awaySpPinned && existingRow.away_sp && rwAwaySp && existingRow.away_sp !== rwAwaySp) {
            if (SP_PREFER_ROTOWIRE) {
              console.warn('[lineups] SP conflict, using RotoWire over statsapi for ' + gameId
                + ': statsapi=\'' + existingRow.away_sp + '\', rotowire=\'' + rwAwaySp + '\'');
              // writeAwaySp already equals rwAwaySp by default — let RotoWire win.
            } else {
              console.warn('[lineups] SP conflict, preserving statsapi for ' + gameId
                + ': statsapi=\'' + existingRow.away_sp + '\', rotowire=\'' + rwAwaySp + '\'');
              writeAwaySp = null; writeAwayHand = null;
            }
          }
          if (!_homeSpPinned && existingRow.home_sp && rwHomeSp && existingRow.home_sp !== rwHomeSp) {
            if (SP_PREFER_ROTOWIRE) {
              console.warn('[lineups] SP conflict, using RotoWire over statsapi for ' + gameId
                + ': statsapi=\'' + existingRow.home_sp + '\', rotowire=\'' + rwHomeSp + '\'');
            } else {
              console.warn('[lineups] SP conflict, preserving statsapi for ' + gameId
                + ': statsapi=\'' + existingRow.home_sp + '\', rotowire=\'' + rwHomeSp + '\'');
              writeHomeSp = null; writeHomeHand = null;
            }
          }
          // game_time unchanged — statsapi still owns it.
          if (existingRow.game_time && rwTime && existingRow.game_time !== rwTime) {
            console.warn('[lineups] not overwriting game_time for ' + gameId
              + ': statsapi=\'' + existingRow.game_time + '\', rotowire=\'' + rwTime + '\'');
            writeTime = null;
          }
        }
        // Source attribution. Greppable per-side labels so production logs
        // make it obvious which source landed which value. Cases:
        //   rotowire-null            — RotoWire didn't supply a value; whatever
        //                              was in the row (likely statsapi-bootstrapped)
        //                              is preserved via the upsert's COALESCE.
        //   preserved-statsapi       — sp_prefer_rotowire is OFF and we declined
        //                              to overwrite a non-null statsapi value
        //                              (legacy Option-B precedence).
        //   rotowire-fill            — existing was null; RotoWire fills.
        //   rotowire-wins-conflict   — sp_prefer_rotowire is ON, existing was
        //                              non-null and disagreed with RotoWire,
        //                              and we overwrote with RotoWire's value
        //                              (the policy that fixed det-bal-g2).
        //   rotowire-overwrite-same  — existing == new value; merge is a no-op
        //                              in terms of stored state.
        //   opener-override-pin      — feat/opener-name-override piece 4:
        //                              the side's SP was pinned by an
        //                              opener_override.opener_name BEFORE
        //                              the merge ran; both RotoWire and
        //                              statsapi are bypassed for this side.
        const fmtSrc = (rw, write, existing, pinned) => {
          if (pinned) return 'opener-override-pin';
          if (rw == null) return 'rotowire-null';
          if (write == null && existing) return 'preserved-statsapi';
          if (existing == null) return 'rotowire-fill';
          if (existing !== write) return 'rotowire-wins-conflict';
          return 'rotowire-overwrite-same'; // existing == new, no harm
        };
        console.log('[lineups] ' + gameId + ' write: '
          + 'away_sp=' + (writeAwaySp ?? existingRow?.away_sp ?? 'null') + '(' + fmtSrc(rwAwaySp, writeAwaySp, existingRow?.away_sp, _awaySpPinned) + '), '
          + 'home_sp=' + (writeHomeSp ?? existingRow?.home_sp ?? 'null') + '(' + fmtSrc(rwHomeSp, writeHomeSp, existingRow?.home_sp, _homeSpPinned) + '), '
          + 'game_time=' + (writeTime ?? existingRow?.game_time ?? 'null') + '(' + fmtSrc(rwTime, writeTime, existingRow?.game_time, false) + ')');

        q.upsertGame.run({
        game_date: dateStr,
        game_id: gameId,
        away_team: g.away_team,
        home_team: g.home_team,
        game_time: writeTime,
        away_sp: writeAwaySp,
        away_sp_hand: writeAwayHand,
        home_sp: writeHomeSp,
        home_sp_hand: writeHomeHand,
        // RotoWire carries no MLBAM id, so null. The upsert's CASE keeps the
        // stored id when the name is unchanged and clears it when a different
        // name arrives. Omitting the keys instead threw "Missing named
        // parameter away_sp_id" on every lineup pull from the #407 deploy
        // (2026-09-15 01:30Z) -- 0/15 lineups on 09-15, weather wiped on 09-16.
        // Re-run: node scripts/test-game-log-sp-id.js
        // ... except when an opener_override pinned a ROSTER pick, whose
        // id is authoritative and takes the CASE's "supplied id wins"
        // branch. Null on every other path, pinned-free-text included.
        away_sp_id: writeAwaySpId,
        home_sp_id: writeHomeSpId,
        // Per-source SP capture: RotoWire writes its RAW value (rwAwaySp /
        // rwHomeSp), independent of the Option-B precedence merge above
        // that may have rejected it in favor of statsapi for away_sp /
        // home_sp. statsapi_*_sp null here → COALESCE preserves the
        // bootstrap-written statsapi value. Both source columns thus end
        // up holding each source's unfiltered original, which lets the
        // post-upsert conflict detector compare apples to apples.
        statsapi_away_sp: null,
        statsapi_home_sp: null,
        rotowire_away_sp: rwAwaySp,
        rotowire_home_sp: rwHomeSp,
        // RotoWire's PRIM-tagged announced bulk pitcher. Null when no PRIM
        // tag was found on this side; the upsert's COALESCE preserves any
        // previously-captured value across refreshes.
        bulk_guy_away_announced: g.away_bulk_announced ? g.away_bulk_announced.name : null,
        bulk_guy_home_announced: g.home_bulk_announced ? g.home_bulk_announced.name : null,
        // Look up SP projected IP/start from pit_proj_ip via the existing
        // exact + last-name fallback in q.getPitcherProjIP. Resolves to the
        // SP we're about to persist (writeAwaySp/writeHomeSp), preferring
        // RotoWire's name when not preserved by statsapi. Falls back to
        // statsapi's existing SP name if the RotoWire name was rejected by
        // the reconciliation guard. Null means no projection match — the
        // model's existing flat-weight fallback applies (model behavior
        // unchanged by this column).
        away_sp_proj_ip: q.getPitcherProjIP
          ? q.getPitcherProjIP(writeAwaySp || existingRow?.away_sp || (g.away_sp && g.away_sp.name) || '')
          : null,
        home_sp_proj_ip: q.getPitcherProjIP
          ? q.getPitcherProjIP(writeHomeSp || existingRow?.home_sp || (g.home_sp && g.home_sp.name) || '')
          : null,
        // F4 forecast IP for the SP slot. Same name-resolution chain as
        // proj_ip above. Resolves to mlb_id via team_rosters and computes
        // the Bayesian-shrinkage EWMA forecast. Null when SP name is null
        // (e.g., PRIM-detected bullpen game pre-announcement) — the SP
        // forecast column stays null and the model's existing bullpen-
        // sourced fallback for the opener slot continues to apply.
        // Diagnostic only in this PR; PR 4 wires consumption.
        away_sp_forecast_ip: forecastIp(
          writeAwaySp || existingRow?.away_sp || (g.away_sp && g.away_sp.name) || null,
          g.away_team,
          'start'
        ),
        home_sp_forecast_ip: forecastIp(
          writeHomeSp || existingRow?.home_sp || (g.home_sp && g.home_sp.name) || null,
          g.home_team,
          'start'
        ),
        away_sp_forecast_n_priors: forecastNPriors(
          writeAwaySp || existingRow?.away_sp || (g.away_sp && g.away_sp.name) || null,
          g.away_team,
          'start'
        ),
        home_sp_forecast_n_priors: forecastNPriors(
          writeHomeSp || existingRow?.home_sp || (g.home_sp && g.home_sp.name) || null,
          g.home_team,
          'start'
        ),
        // F4 forecast IP for the announced bulk pitcher in opener games.
        // Null when no PRIM-tagged bulk was announced for this side (the
        // common case). When announced, this is the bulk pitcher's
        // historical IP signal — what PR 4 will use to size the bulk slot
        // relative to the bullpen residual. Role='bulk' uses the 5.4 IP
        // baseline (matches design weight 0.60 × 9 IP), keeping bulk
        // forecasts centered on bulk-role expectations.
        // Bulk forecast: pulls from either the RotoWire-announced bulk OR
        // the opener-detection-inferred bulk (legacy bulk_guy_* column on
        // game_log). model.js's buildOpenerOpts reads game.bulk_guy_away
        // (the inferred column) — so the bulk forecast must populate
        // whenever that's set, not only when RotoWire announces.
        away_bulk_forecast_ip: forecastIp(
          (g.away_bulk_announced && g.away_bulk_announced.name)
            || existingRow?.bulk_guy_away
            || null,
          g.away_team,
          'bulk'
        ),
        home_bulk_forecast_ip: forecastIp(
          (g.home_bulk_announced && g.home_bulk_announced.name)
            || existingRow?.bulk_guy_home
            || null,
          g.home_team,
          'bulk'
        ),
        // Opener-role forecast: forecasted unconditionally for every named
        // SP. Used downstream only when is_opener_game_{side}=1 (set by the
        // separate opener-detection pass). Previously gated on
        // g.away_bulk_announced, but that missed bullpen-game patterns —
        // an opener game with no named bulk follower (e.g. TOR-DET 5/16
        // Spencer Miles). Architecturally cleaner to pre-compute for every
        // SP since the per-game cost is one F4 lookup and the column sits
        // unused on non-opener games (where the standard model handles them).
        away_opener_forecast_ip: forecastIp(
          writeAwaySp || existingRow?.away_sp || (g.away_sp && g.away_sp.name) || null,
          g.away_team,
          'opener'
        ),
        home_opener_forecast_ip: forecastIp(
          writeHomeSp || existingRow?.home_sp || (g.home_sp && g.home_sp.name) || null,
          g.home_team,
          'opener'
        ),
        // Lineup job NEVER overwrites odds — only the odds job writes market lines
      market_away_ml: existingRow ? (existingRow.market_away_ml||null) : null, // ML only from Odds API
      market_home_ml: existingRow ? (existingRow.market_home_ml||null) : null, // ML only from Odds API
      market_total:   existingRow ? existingRow.market_total   : g.market_total,
      park_factor: g.park_factor || 1.0,
      // The scraper resolved this alongside the factor; see
      // services/park-factors.js sourceStamp for why it carries a date.
      park_factor_source: g.park_factor_source || null,
        model_away_ml: existingRow ? existingRow.model_away_ml : null,
        model_home_ml: existingRow ? existingRow.model_home_ml : null,
        model_total:   existingRow ? existingRow.model_total   : null,
        lineup_source: 'auto',
        // RotoWire payload doesn't carry venue, so fall back to the existing
        // bootstrapped venue. Statsapi-bootstrapped venue_id wins when set.
        venue_id:   g.venue_id != null ? g.venue_id : (existingRow ? existingRow.venue_id : null),
        venue_name: g.venue_name != null ? g.venue_name : (existingRow ? existingRow.venue_name : null),
        // RotoWire payload doesn't carry doubleheader markers — pass null so
        // the upsert's COALESCE preserves the statsapi-bootstrapped values.
        game_number: g.game_number != null ? g.game_number : null,
        game_pk:     g.game_pk     != null ? g.game_pk     : null,
          away_lineup_status: g.away_lineup_status || (g.lineup_status==='confirmed'?'confirmed':'projected'),
      home_lineup_status: g.home_lineup_status || (g.lineup_status==='confirmed'?'confirmed':'projected'),
      lineup_status: g.lineup_status || 'projected',
      });
      // SP source-discrepancy flag. Both sources have now written for this
      // game (statsapi via bootstrap above, RotoWire via this upsert), so
      // we can compare their raw values. existingRow.statsapi_*_sp is the
      // statsapi value captured pre-RotoWire; rwAwaySp / rwHomeSp are
      // RotoWire's raw values from this pass.
      //
      // Match logic (matches resolveCatcherMlbId pattern for SP-name
      // robustness against "F. Valdez" vs "Framber Valdez" / accents /
      // Jr-Sr-II suffixes):
      //   1. Both null OR either null → not a conflict (one source
      //      unconfirmed, not disagreement).
      //   2. normName + stripSfx full-string equal → not a conflict.
      //   3. Otherwise compare last-name + first-initial.
      //   4. Else → CONFLICT.
      //
      // Behavior: FLAG ONLY. We persist the flag on the row so the UI /
      // API can surface it, but signals are NOT suppressed — pre-game
      // churn often produces brief disagreements that resolve on their
      // own, and silencing legitimate signals on transient mismatch would
      // cost more than the flag is worth.
      const _statsapiAway = existingRow ? existingRow.statsapi_away_sp : null;
      const _statsapiHome = existingRow ? existingRow.statsapi_home_sp : null;
      const _spNamesMatch = (a, b) => {
        if (!a || !b) return false;
        const na = stripSfx(normName(a));
        const nb = stripSfx(normName(b));
        if (na === nb) return true;
        const pa = na.split(' ');
        const pb = nb.split(' ');
        if (pa.length < 2 || pb.length < 2) return false;
        return pa[pa.length - 1] === pb[pb.length - 1]
            && pa[0][0] === pb[0][0];
      };
      const _conflictParts = [];
      if (_statsapiAway && rwAwaySp && !_spNamesMatch(_statsapiAway, rwAwaySp)) {
        _conflictParts.push('away: statsapi=' + _statsapiAway + ', rotowire=' + rwAwaySp);
      }
      if (_statsapiHome && rwHomeSp && !_spNamesMatch(_statsapiHome, rwHomeSp)) {
        _conflictParts.push('home: statsapi=' + _statsapiHome + ', rotowire=' + rwHomeSp);
      }
      const _conflictFlag = _conflictParts.length > 0 ? 1 : 0;
      const _conflictNote = _conflictParts.length > 0 ? _conflictParts.join(' | ') : null;
      try {
        q.updateSpSourceConflict.run({
          game_date: dateStr,
          game_id: gameId,
          sp_source_conflict: _conflictFlag,
          sp_source_conflict_note: _conflictNote,
        });
        if (_conflictFlag) {
          console.warn('[sp-source-conflict] ' + gameId + ' → ' + _conflictNote);
        }
      } catch (e) {
        // Non-fatal: a flag-write failure must not break the lineup-job.
        console.warn('[sp-source-conflict] write failed for ' + gameId + ': ' + e.message);
      }
      const awayStatus = g.away_lineup_status || (g.lineup_status==='confirmed'?'confirmed':'projected');
    const homeStatus = g.home_lineup_status || (g.lineup_status==='confirmed'?'confirmed':'projected');
    // Capture-once snapshot of the first non-empty projected lineup. Skips
    // bootstrap-empty and direct-to-confirmed states; once captured, the
    // COALESCE in updateLineup keeps it frozen across later updates.
    const _captureProj = (awayStatus === 'projected' || homeStatus === 'projected')
      && awayStatus !== 'confirmed' && homeStatus !== 'confirmed'
      && awayLU.length > 0 && homeLU.length > 0;
    const _projAwayJson = _captureProj ? JSON.stringify(awayLU) : null;
    const _projHomeJson = _captureProj ? JSON.stringify(homeLU) : null;
    const _projAwaySP = _captureProj ? (g.away_sp ? g.away_sp.name : null) : null;
    const _projHomeSP = _captureProj ? (g.home_sp ? g.home_sp.name : null) : null;
    const _projAt = _captureProj ? new Date().toISOString() : null;
    updateLineup.run(
      JSON.stringify(awayLU), JSON.stringify(homeLU),
      awayStatus, homeStatus,
      _projAwayJson, _projHomeJson,
      _projAwaySP, _projHomeSP, _projAt,
      dateStr, gameId
    );
      // Clear zeros — treat 0 same as null for market odds
      db.prepare("UPDATE game_log SET market_away_ml=CASE WHEN market_away_ml=0 THEN NULL ELSE market_away_ml END, market_home_ml=CASE WHEN market_home_ml=0 THEN NULL ELSE market_home_ml END, market_total=CASE WHEN market_total=0 THEN NULL ELSE market_total END WHERE game_date=? AND game_id=?").run(dateStr, gameId);
      const gameRow = q.getGameById.get(dateStr, gameId);
      if (gameRow) {
        processGameSignals({
          ...gameRow,
          away_lineup_json: JSON.stringify(awayLU),
          home_lineup_json: JSON.stringify(homeLU),
        }, wobaIdx, settings, { venueRowsByGid: _venueRowsByGid });
        gamesUpdated++;
      }
    }

    q.logCron.run('lineups', dateStr, 'success', 'Pulled ' + games.length + ' games (date verified)', gamesUpdated);
    console.log('[lineup-job] Done — ' + gamesUpdated + ' games processed');

    // Phase 1 of opener support: data layer only. Detection runs after
    // SPs are upserted but doesn't gate signal generation in this PR
    // (processGameSignals already ran inside the per-game loop above).
    // Failure is non-fatal — the lineup job's own success counts as
    // success regardless of whether opener detection ran cleanly.
    try {
      await detectOpeners(dateStr);
    } catch (e) {
      console.warn('[opener-detect] failed (non-fatal): ' + e.message);
    }

    return { success: true, gamesUpdated, date: dateStr };

  } catch (err) {
    console.error('[lineup-job] Error:', err.message);
    q.logCron.run('lineups', dateStr, 'error', err.message, 0);
    return { success: false, error: err.message, date: dateStr };
  }
}

// Convert MLB Stats API's innings-pitched string ("6.1" = 6⅓ IP, "6.2"
// = 6⅔ IP) to a real number. Handles edge cases:
//   "0.0", "" / null / undefined → 0
//   "6.0" → 6, "6.1" → 6.333…, "6.2" → 6.667
//   anything not matching the X.D pattern falls back to parseFloat
function parseInningsString(s) {
  if (s == null) return 0;
  const str = String(s).trim();
  if (!str) return 0;
  const m = str.match(/^(\d+)(?:\.(\d))?$/);
  if (!m) {
    const f = parseFloat(str);
    return isNaN(f) ? 0 : f;
  }
  const whole = parseInt(m[1], 10);
  const partial = m[2] ? parseInt(m[2], 10) : 0;
  return whole + (partial === 1 ? 1/3 : partial === 2 ? 2/3 : 0);
}

// Returns array of { team, pitcher_name, pitcher_mlb_id, pitches_thrown,
// innings_pitched, batters_faced, was_starter, outing_type }.
async function fetchPitcherUsage(dateStr) {
  const fetch = require('node-fetch');
  const [y,m,d] = dateStr.split('-');
  const mmddyyyy = m + '/' + d + '/' + y;
  const schedUrl = 'https://statsapi.mlb.com/api/v1/schedule?sportId=1&date=' + mmddyyyy + '&hydrate=linescore,pitchers';
  const sResp = await fetch(schedUrl);
  if (!sResp.ok) throw new Error('MLB schedule HTTP ' + sResp.status);
  const sched = await sResp.json();
  const games = (sched.dates && sched.dates[0] && sched.dates[0].games) || [];
  const out = [];
  for (const g of games) {
    const status = g.status && g.status.abstractGameState;
    if (status !== 'Final') continue;
    try {
      const boxUrl = 'https://statsapi.mlb.com/api/v1/game/' + g.gamePk + '/boxscore';
      const bResp = await fetch(boxUrl);
      if (!bResp.ok) continue;
      const box = await bResp.json();
      for (const side of ['home','away']) {
        const teamObj = box.teams && box.teams[side];
        if (!teamObj) continue;
        const teamAbbr = (teamObj.team && teamObj.team.abbreviation || '').toUpperCase();
        const pitcherIds = teamObj.pitchers || [];
        for (const pid of pitcherIds) {
          const player = teamObj.players && teamObj.players['ID' + pid];
          if (!player) continue;
          const name = player.person && player.person.fullName;
          if (!name) continue;
          const pitching = (player.stats && player.stats.pitching) || {};
          const pitches = pitching.numberOfPitches != null ? pitching.numberOfPitches
                        : (pitching.pitchesThrown != null ? pitching.pitchesThrown : 0);
          // PR A additions: capture IP, BF, GS-flag and derive an outing_type
          // tag so PR B can score candidates without re-deriving on read.
          // outing_type: 'start' when statsapi credited the gameStarted flag
          // (covers regular SPs *and* openers — the bulk-guy detection
          // discriminates via separate signals), 'long_relief' when the
          // pitcher came on in relief but worked 3+ IP (the bulk-guy
          // signature), 'short_relief' otherwise.
          const ip = parseInningsString(pitching.inningsPitched);
          const bf = Number(pitching.battersFaced) || 0;
          const wasStarter = pitching.gamesStarted ? 1 : 0;
          const outingType = wasStarter ? 'start'
                           : (ip >= 3 ? 'long_relief' : 'short_relief');
          out.push({
            // gamePk and gameNumber were already in scope here and simply
            // never persisted. Without them a doubleheader collapses: the
            // table keys on (date, team, pitcher) so leg 2 REPLACES leg 1,
            // and even when nobody throws twice there is no way to ask
            // which leg an appearance belongs to.
            game_pk: g.gamePk,
            game_number: g.gameNumber || 1,
            team: teamAbbr,
            pitcher_name: name,
            pitcher_mlb_id: pid,
            pitches_thrown: Number(pitches) || 0,
            innings_pitched: ip,
            batters_faced: bf,
            was_starter: wasStarter,
            outing_type: outingType,
          });
        }
      }
    } catch(e) {
      console.log('[pitcher-usage] boxscore fail for gamePk=' + g.gamePk + ': ' + e.message);
    }
  }
  return out;
}

// One-shot: backfill innings_pitched / batters_faced / was_starter /
// outing_type on pitcher_game_log rows from the last 60 days. Statsapi
// has had these fields all along; we just weren't reading them. PR B's
// scored bulk-guy heuristic needs ~30+ days of long-relief / start
// patterns to discriminate, so 60 days covers v3 + the pre-tuning era
// that PR B will lean on.
//
// Idempotency:
//   - app_settings flag 'pitcher_usage_backfill_done' (string 'true')
//     short-circuits the entire function — set on successful completion.
//   - row-level: a date is skipped when ANY pitcher_game_log row for
//     that date already has innings_pitched IS NOT NULL. So a deploy
//     interrupted mid-backfill resumes cleanly on the next start, and
//     ongoing runScoreJob captures (which write the new columns
//     directly) keep the backfill from re-fetching boxscores it
//     doesn't need.
//
// Throttle: 200ms between dates so we're not hammering statsapi for
// 60 boxscore fans-out in a single tight loop. Per-game errors are
// already swallowed inside fetchPitcherUsage.
async function runPitcherUsageBackfill() {
  const flagRow = db.prepare(
    "SELECT value FROM app_settings WHERE key='pitcher_usage_backfill_done'"
  ).get();
  if (flagRow && flagRow.value === 'true') {
    console.log('[pitcher-usage-backfill] flag set — skipping');
    return { success: true, skipped: true, reason: 'flag_set' };
  }

  const dates = [];
  const today = new Date();
  for (let i = 1; i <= 60; i++) {
    const d = new Date(today);
    d.setUTCDate(d.getUTCDate() - i);
    dates.push(d.toISOString().slice(0, 10));
  }

  console.log('[pitcher-usage-backfill] starting — 60-day window, ' + dates.length + ' dates');
  let datesProcessed = 0, datesAlreadyDone = 0, datesFailed = 0, rowsWritten = 0;
  for (const date of dates) {
    const exists = db.prepare(
      "SELECT 1 FROM pitcher_game_log WHERE game_date = ? AND innings_pitched IS NOT NULL LIMIT 1"
    ).get(date);
    if (exists) { datesAlreadyDone++; continue; }

    try {
      const usage = await fetchPitcherUsage(date);
      for (const u of usage) {
        q.upsertPitcherGameLog.run(
          date, u.team, u.pitcher_name, u.pitcher_mlb_id,
          u.pitches_thrown, u.innings_pitched, u.batters_faced,
          u.was_starter, u.outing_type, 1, u.game_pk || null, u.game_number || null
        );
        rowsWritten++;
      }
      // Retire legacy rows superseded by real per-leg rows, so a
      // re-ingest cannot double-count a pitcher. Guarded on the fetch
      // having produced something: a short fetch must never delete.
      try { if (q.dropSupersededPitcherLogRows) q.dropSupersededPitcherLogRows.run(date); }
      catch (e) { console.warn('[pitcher-usage] legacy-row cleanup failed: ' + (e && e.message)); }
      datesProcessed++;
      if (usage.length > 0) {
        console.log('[pitcher-usage-backfill] ' + date + ': ' + usage.length + ' pitcher rows');
      }
    } catch (e) {
      datesFailed++;
      console.warn('[pitcher-usage-backfill] ' + date + ' failed: ' + e.message);
    }
    await new Promise(r => setTimeout(r, 200));
  }

  // Set the done flag only if we didn't have any date-level failures.
  // Partial backfills shouldn't flip the flag — the next deploy will
  // resume on the still-empty dates via the row-level guard above.
  if (datesFailed === 0) {
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('pitcher_usage_backfill_done', 'true')"
    ).run();
    console.log('[pitcher-usage-backfill] done — flag set');
  } else {
    console.warn('[pitcher-usage-backfill] '+datesFailed+' date(s) failed — flag NOT set, will retry on next start');
  }
  console.log('[pitcher-usage-backfill] processed='+datesProcessed
    +', already_done='+datesAlreadyDone+', failed='+datesFailed
    +', rows_written='+rowsWritten);
  return {
    success: datesFailed === 0,
    dates_processed: datesProcessed,
    dates_already_done: datesAlreadyDone,
    dates_failed: datesFailed,
    rows_written: rowsWritten,
  };
}

// Pull real first pitch / scheduled start / status from statsapi for one
// slate and persist them. Idempotent: re-running overwrites with fresher
// values, which is required because firstPitch does not exist until the
// game actually begins and status changes throughout the day.
async function refreshFirstPitch(dateStr, opts) {
  opts = opts || {};
  const { fetchFirstPitch } = require('./first-pitch');
  // opts.onlyMissing -- fetch rows that are still missing something we need:
  // no start anchor at all, OR a game whose scheduled start has passed and
  // whose real first pitch has not been recorded yet. See the note on the
  // query below for why the second clause exists and why it stays bounded.
  //
  // Added 2026-08-26 for the lineup-capture path, which needs a START
  // ANCHOR on TODAY's slate rather than yesterday's. The full refresh is
  // one statsapi call per game and the lineup crons fire ten times a day;
  // running it unconditionally on every pull would be 150 calls a day to
  // re-fetch values that do not change. scheduled_start_utc is known as
  // soon as the game is scheduled and moves only on a postponement, so
  // "already have one" is a sound skip for this caller.
  //
  // The 4AM score-job caller passes nothing and keeps the full refresh,
  // which it needs: first_pitch_utc and game_status DO change through the
  // day, and that path is what fills them in after the fact.
  // ONLY-MISSING NOW MEANS "missing something we still need". (2026-09-02)
  //
  // The predicate was `scheduled_start_utc IS NULL`. That is a sound skip
  // for the lineup-capture caller's OWN need -- it wants a start anchor and
  // an anchor does not change. But it is the reason first_pitch_utc was
  // never populated during a live slate: the first lineup pass of the day
  // sets scheduled_start_utc, and every pass after it skips the game
  // entirely. The only full refresh runs in the 4AM score job FOR
  // YESTERDAY, so first_pitch_utc has only ever been a retrospective value.
  //
  // Measured 2026-09-02, mid-slate: 0/15 games had first_pitch_utc, all 15
  // read game_status 'Scheduled', while one was in the top of the 8th.
  // Yesterday's and the day before's slates: 15/15 and 12/12 populated.
  // So gameHasStarted's authoritative branch has never once fired inside
  // the live window it exists to protect -- every started-game decision has
  // come from the scheduled_start_utc fallback since #306 shipped.
  //
  // WHY THIS IS BOUNDED, which is what the old predicate was protecting.
  // We add only games whose scheduled start has PASSED and which still have
  // no recorded first pitch. That set is empty before the day's first game,
  // and each game leaves it permanently as soon as its first pitch lands.
  // It cannot become the 150-calls-a-day re-fetch the original skip avoided.
  // RE-LANDED 2026-09-03, BOUNDED. Original in #338, reverted in #340
  // during the OOM incident, restored here now that boot is serialised
  // (#341). The revert was expedient, not diagnostic -- #339, which
  // triggered the crash-looping deploy, added one unreferenced script
  // file, and the failures preceded the first lineup pass on the new code.
  //
  // WHY IT MATTERS. The old predicate was `scheduled_start_utc IS NULL`.
  // The first lineup pass of the day sets that column, so every later pass
  // skipped the game, and the only full refresh runs in the 4AM score job
  // FOR YESTERDAY. first_pitch_utc has therefore only ever been a
  // retrospective value: measured 2026-09-02 mid-slate it was 0/15 with
  // one game in the 8th, against 15/15 and 12/12 on the two finished days.
  // gameHasStarted's authoritative branch has never fired inside the live
  // window it exists to protect -- every decision has come from the
  // scheduled_start_utc fallback, which errs conservative (a delayed game
  // reads as started, so we refuse rather than misprice) and is why this
  // has cost nothing yet.
  //
  // WHAT IS DIFFERENT THIS TIME: A PER-PASS CAP.
  //
  // fetchFirstPitch hits the v1.1 feed/live endpoint, which carries every
  // play of a game -- megabytes of JSON. The loop is serial so peak memory
  // is one parse regardless, but the un-capped form re-allocated that for
  // every started game on every one of ~10 daily passes. On a 512MB
  // instance that churn is not free, and it was the only new allocation
  // path in the release that crash-looped, so it re-lands with a bound
  // rather than on the argument that it was probably innocent.
  //
  // CAP CHOSEN FROM THE INCIDENT, not from taste. On 2026-09-02 the uncapped
  // form selected 9 started games at 16:29:48 PT, wrote 6, and stopped --
  // inside the 16:29-16:35 window that OOM-killed the instance four times.
  // The 5PM pass wrote the remaining 3. A serial walk of 9 feed/live
  // payloads that halts after 6 during the crash is the best evidence
  // available about what this path costs, and 6 is therefore NOT a safe
  // bound: it is roughly the number that died. Three.
  //
  // FP_LIVE_CAP games per pass, oldest scheduled start first, so the games
  // most likely to have actually started are served before the ones that
  // may not have. At 10 passes a day a cap of 6 covers a 15-game slate
  // within two passes and converges to zero as first pitches land.
  const FP_LIVE_CAP = 3;
  const rows = opts.onlyMissing
    ? db.prepare(
        'SELECT game_date, game_id, game_pk FROM game_log '
        + 'WHERE game_date = ? AND game_pk IS NOT NULL '
        + '  AND (scheduled_start_utc IS NULL '
        + '       OR (first_pitch_utc IS NULL '
        + "           AND scheduled_start_utc <= strftime('%Y-%m-%dT%H:%M:%SZ','now'))) "
        + 'ORDER BY scheduled_start_utc IS NULL DESC, scheduled_start_utc ASC '
        + 'LIMIT ?'
      ).all(dateStr, FP_LIVE_CAP)
    : db.prepare(
        'SELECT game_date, game_id, game_pk FROM game_log '
        + 'WHERE game_date = ? AND game_pk IS NOT NULL'
      ).all(dateStr);
  if (!rows.length) return 0;
  const upd = db.prepare(
    'UPDATE game_log SET scheduled_start_utc = COALESCE(?, scheduled_start_utc), '
    + 'first_pitch_utc = COALESCE(?, first_pitch_utc), game_status = COALESCE(?, game_status) '
    + 'WHERE game_date = ? AND game_id = ?'
  );
  let n = 0, fp = 0;
  for (const r of rows) {
    try {
      const f = await fetchFirstPitch(r.game_pk, { timeoutMs: 8000 });
      upd.run(f.scheduled_start_utc, f.first_pitch_utc, f.game_status, r.game_date, r.game_id);
      n++; if (f.first_pitch_utc) fp++;
    } catch (e) { /* per-game failure is not fatal for the slate */ }
  }
  console.log('[first-pitch] ' + dateStr + ': updated ' + n + '/' + rows.length + ', ' + fp + ' with real first pitch');
  return n;
}


// Closing values for one signal, whichever type it is. (2026-08-23)
//
// Replaces two copies of an ML-only block. Both closing-capture paths
// filtered signal_type='ML', so totals were NEVER captured -- which is
// why all 761 pre-existing totals closing_line values are exact copies of
// market_line and zero of them differ. That is the signature of a capture
// that never ran, not of a market that never moved: totals move in 39.9%
// of games and their prices in 97.4%.
//
// gameRow is the locked game_log row -- market_*_ml for ML, market_total
// plus over/under_price for totals.
function closingValuesFor(sig, gameRow) {
  if (String(sig.signal_type).toLowerCase() === 'total') {
    const isOver = String(sig.signal_side).toLowerCase() === 'over';
    return {
      closingLine: gameRow.market_total != null ? gameRow.market_total : null,
      closingPrice: isOver ? gameRow.over_price : gameRow.under_price,
    };
  }
  return {
    closingLine: sig.signal_side === 'away' ? gameRow.market_away_ml : gameRow.market_home_ml,
    closingPrice: null,
  };
}

// lockGameOdds -- THE odds lock for one game. (2026-10-07, #488)
//
// Extracted verbatim from runLineupJob's T-10 block so the per-game lock
// pass (runPerGameLockPass, below) runs the same statements in the same
// order and writes the same values. runLineupJob still calls it from the
// same place, under the same conditions, with the same log label and audit
// detail, so the lineup-pull lock is unchanged and stays as the fallback.
//
// What a lock is, all of it: odds_locked_at and market_total_at_emit on
// game_log (one UPDATE, guarded by odds_locked_at IS NULL), then
// closing_line / closing_price / clv on every bet_signals row of the game
// that has no closing_line yet, computed from the game_log row as it stands
// (the frozen pre-lock prices), each with a set_closing_line audit row. No
// odds fetch, no model, no signals: after this, processGameSignals returns
// early for the game (locked and unscored) and the odds passes skip it.
//
// The odds job's started-game catch-up (runOddsJob) locks through here too
// since lock-correctness (2026-10-26, #525): before that it computed closes
// from the freshly fetched odds, which for a started game are in-game prices.
//
// opts.withholdCloses (a reason string): lock the game but write NO closing
// line. Each signal that would have got one gets a withheld_closing_line
// audit row instead, with the reason. The started-game site passes it when
// the stored row's last odds write came after first pitch, so the row may
// hold an in-game price. The ML backfill skips withheld signals, so no
// close is guessed for them later either.
//
// Synchronous on purpose: callers check odds_locked_at and call this in the
// same tick, so nothing can interleave between the check and the lock.
function lockGameOdds(dateStr, gameId, label, detail, opts) {
  const withhold = opts && opts.withholdCloses ? String(opts.withholdCloses) : null;
  // FREEZE THE SPREAD-CELL AXIS HERE, atomically with the
  // lock. (2026-09-11)
  //
  // market_total_at_emit is set in the SAME statement that
  // sets odds_locked_at, guarded by the same
  // `odds_locked_at IS NULL`. That is deliberate: two
  // statements could interleave with an odds pass and leave
  // a row locked-but-unstamped or stamped-but-unlocked, and
  // "the axis froze at lock" has to be true of the row, not
  // just of the intention. Before this, the stamp landed at
  // FIRST COMPUTATION (~04:01), and the cell moves between
  // that build and first pitch on 28.3% of games.
  //
  // market_total may legitimately be NULL here (Kalshi and
  // Poly both silent), leaving the axis unstamped. Such a
  // row falls back to market_total exactly as historical
  // rows do, and is counted below rather than passed over.
  db.prepare("UPDATE game_log SET odds_locked_at=datetime('now'), market_total_at_emit=market_total WHERE game_date=? AND game_id=? AND odds_locked_at IS NULL").run(dateStr,gameId);
  const _lk = q.getGameById.get(dateStr, gameId);
  console.log('[odds] Locked '+gameId+' ('+label+')'
    + '  spread-cell axis=' + (_lk && _lk.market_total_at_emit != null
        ? 'FROZEN@' + _lk.market_total_at_emit
        : 'UNSTAMPED (no market total at lock — cell stays on the fallback)'));
  // Auto-set closing lines on any ML signals for this game.
  //
  // ---- CLV CAVEAT ----
  // When kalshi_direct_primary_enabled is on, market_*_ml below
  // is the FEE-ADJUSTED Kalshi price (set in runOddsJob's
  // Kalshi-direct override block), NOT the raw market. CLV
  // computed here is therefore fee-skewed — systematically
  // inflated by roughly the per-contract fee — and is NOT
  // directly comparable to a true closing line. Known, accepted
  // consequence of storing the all-in price everywhere. See
  // feat/kalshi-fee-adjusted-lines.
  const gameForClose = q.getGameById.get(dateStr, gameId);
  if (gameForClose) {
    // closing_quality (#525): 'verified' only when the close is a confirmed
    // pre-start price: the row's last odds write came before first pitch, or
    // the lock itself runs before the start (every price the row holds was
    // written before now). A row written after first pitch, or a late lock
    // with no write stamp, still gets its close as before, marked 'unverified'.
    const _vsLock = _oddsWriteVsStart(dateStr, gameForClose);
    const _quality = (_vsLock.beforeStart || (Number.isFinite(_vsLock.startMs) && Date.now() < _vsLock.startMs)) ? 'verified' : 'unverified';
    // ML filter removed 2026-08-23 -- totals were never captured.
    const mlSigs = db.prepare("SELECT * FROM bet_signals WHERE game_date=? AND game_id=? AND closing_line IS NULL").all(dateStr, gameId);
    for (const sig of mlSigs) {
      if (withhold) {
        // No close, and none can be confirmed: 'unverified' (#525).
        db.prepare("UPDATE bet_signals SET closing_quality='unverified' WHERE id=? AND closing_line IS NULL").run(sig.id);
        try {
          q.insertBetSignalAudit({
            signal_id: sig.id,
            game_date: dateStr,
            game_id: gameId,
            signal_type: sig.signal_type,
            signal_side: sig.signal_side,
            action: 'withheld_closing_line',
            bet_line: sig.bet_line,
            closing_line: null,
            clv: null,
            source: 'cron_closing_lock',
            detail: detail + ': ' + withhold,
          });
        } catch(e) { /* audit failure must not block lifecycle */ }
        continue;
      }
      const _cw = writeClosing(db, sig, gameForClose, _quality);
      const closingLine = _cw.closingLine;
      const clv = _cw.clv;
      try {
        q.insertBetSignalAudit({
          signal_id: sig.id,
          game_date: dateStr,
          game_id: gameId,
          signal_type: sig.signal_type,
          signal_side: sig.signal_side,
          action: 'set_closing_line',
          bet_line: sig.bet_line,
          closing_line: closingLine,
          clv: clv,
          source: 'cron_closing_lock',
          detail: detail,
        });
      } catch(e) { /* audit failure must not block lifecycle */ }
    }
  }
}

// ---------------------------------------------------------------------
// Per-game odds lock pass. (2026-10-07, #488)
//
// WHY. The lock above only ran inside a lineup pull (8, 10, 12-18 PT and
// 11 PM PT), and only for a game the pull reached between 10 minutes before
// and 4 hours after its first pitch. Measured on the 2026 regular season
// (local copy through 9/30, 2,262 played games): 825 locked at or before
// the scheduled start, 877 locked after it (507 of them 15-30 minutes
// late: a 3:40 PM PT start waits for the 4 PM pull), and 289 never locked
// (mostly 6:38-7:15 PM PT starts: the 6 PM pull is too early and the
// 11 PM pull locked no game all season). A never-locked game gets no real
// closing line or CLV, no top-traders final pass (no_odds_locked_at), and
// drops out of the trends backtest and slate (odds_locked_at required).
// Postseason so far: 9/30 chc-sd and 10/06 mil-sd never locked; 9/29
// chc-sd, 10/03 nyy-tb and 10/03 sd-mil locked about 30 minutes late.
//
// WHAT. A one-minute tick (startCronJobs) reads today's PT game_log rows
// and, for each game whose CURRENT scheduled_start_utc puts it inside the
// lock window and that is not locked yet, queues one job that calls
// lockGameOdds. Reading the start on every tick means a moved start
// re-times the lock with no timers to cancel. The window is the lineup
// path's own (10 minutes before to 4 hours after), so the pass locks at
// T-10, within a minute plus any wait for the job queue.
//
// Skips: already locked, removed (is_removed), postponed or cancelled
// (game_status), placeholder ids (not team-team, e.g. "atl/phi-lad"),
// and rows with no scheduled_start_utc (the lineup-pull lock still covers
// those, by game_time).
//
// STALE START TIMES (lock-correctness, 2026-10-26, #528). scheduled_start_utc
// is written by refreshFirstPitch, whose lineup-pull call (onlyMissing)
// re-reads a game only once its stored start has passed, so when MLB moves a
// start the old time stays until it is over. game_time is rewritten from
// MLB's schedule on every odds and lineup pass. On 2026-10-08 CLE @ CWS still
// had 21:00Z (the original 5:00 PM ET) while game_time said 8:00 PM ET, and
// this pass locked it at 20:50Z, 3 hours early. 10/16 and 10/17 TB @ CLE
// locked early the same way. game_time is not always the right one either: on
// a doubleheader day it can carry the other leg's time.
//
// So when the two disagree by more than 5 minutes, neither decides. The game
// becomes due when the EARLIER time is within T-10, and the queued job
// (refreshLockStarts) asks MLB: one fetchSchedule for the date, cached 15
// minutes (5 after a failure). MLB's start decides and is written back to
// scheduled_start_utc. With no answer from MLB, the LATER of the two decides,
// so the pass never locks more than T-10 ahead of either. When the two agree
// nothing changes: no fetch, same due list, same lock.
const PER_GAME_LOCK_BEFORE_MIN = 10;
const PER_GAME_LOCK_AFTER_MIN = 240;
const LOCK_START_DISAGREE_MIN = 5;
const LOCK_START_CHECK_TTL_MS = 15 * 60000;
const LOCK_START_CHECK_FAIL_TTL_MS = 5 * 60000;
const LOCK_START_FETCH_TIMEOUT_MS = 15000;
const _lockIdOk = (id) => /^[a-z]{2,3}-[a-z]{2,3}(-g?\d)?$/.test(String(id || ''));
const _lockStartChecks = new Map();   // game_date -> { at, rows } (rows null after a failed fetch)

// game_time ("8:00 PM ET", ET wall clock) on game_date -> UTC ms, or NaN.
function _gameTimeUtcMs(dateStr, gameTime) {
  const m = /^(\d{1,2}):(\d{2})\s*(AM|PM)/i.exec(String(gameTime || '').trim());
  if (!m || !/^\d{4}-\d{2}-\d{2}$/.test(String(dateStr || ''))) return NaN;
  let h = parseInt(m[1], 10) % 12;
  if (m[3].toUpperCase() === 'PM') h += 12;
  const [y, mo, d] = dateStr.split('-').map(Number);
  // ET's offset on that date (EDT or EST), from the platform's zone data.
  const noon = new Date(Date.UTC(y, mo - 1, d, 12));
  const etNoon = Date.parse(noon.toLocaleString('sv-SE', { timeZone: 'America/New_York' }).replace(' ', 'T') + 'Z');
  return Date.UTC(y, mo - 1, d, h, parseInt(m[2], 10)) + (noon.getTime() - etNoon);
}

// Was a game_log row's last odds write before first pitch? (#525)
// odds_quality_at is stamped only by runOddsJob's price UPDATE, which never
// runs on a locked or started game, so a write before first pitch means the
// row holds a pre-start price. First pitch is first_pitch_utc when known,
// else the later of scheduled_start_utc and game_time (never the earlier of
// two disagreeing times). afterStart / beforeStart are both false when
// either time is unknown.
function _oddsWriteVsStart(dateStr, g) {
  const qualMs = g && g.odds_quality_at ? Date.parse(String(g.odds_quality_at).replace(' ', 'T') + 'Z') : NaN;
  const startMs = g && g.first_pitch_utc ? Date.parse(g.first_pitch_utc)
    : Math.max(Date.parse((g && g.scheduled_start_utc) || '') || -Infinity, _gameTimeUtcMs(dateStr, g && g.game_time) || -Infinity);
  const known = Number.isFinite(qualMs) && Number.isFinite(startMs);
  return { qualMs, startMs, afterStart: known && qualMs > startMs, beforeStart: known && qualMs < startMs };
}

// The start a lock decision uses for one row. basis:
//   'scheduled'  the two stored times agree (or game_time is unreadable)
//   'mlb'        they disagree; MLB's schedule, checked within the TTL
//   'later'      they disagree; MLB gave no answer within the TTL
//   'check'      they disagree; not checked yet (startMs is the earlier, to
//                queue the check in time; latestMs is the later)
function _lockStart(r, now) {
  const sched = Date.parse(r.scheduled_start_utc);
  const gt = _gameTimeUtcMs(r.game_date, r.game_time);
  if (!Number.isFinite(gt) || Math.abs(gt - sched) <= LOCK_START_DISAGREE_MIN * 60000) {
    return { startMs: sched, latestMs: sched, basis: 'scheduled' };
  }
  const c = _lockStartChecks.get(r.game_date);
  if (c && now - c.at < (c.rows ? LOCK_START_CHECK_TTL_MS : LOCK_START_CHECK_FAIL_TTL_MS)) {
    const m = c.rows && (c.rows.find(x => r.game_pk != null && x.game_pk === r.game_pk)
      || c.rows.find(x => x.game_id === r.game_id));
    const mlb = m ? Date.parse(m.start_utc) : NaN;
    if (Number.isFinite(mlb)) return { startMs: mlb, latestMs: mlb, basis: 'mlb' };
    return { startMs: Math.max(sched, gt), latestMs: Math.max(sched, gt), basis: 'later' };
  }
  return { startMs: Math.min(sched, gt), latestMs: Math.max(sched, gt), basis: 'check' };
}

// -> [{ game_date, game_id, scheduled_start_utc, mins_to_start, start_basis, mins_to_latest }]
// due now. Reads game_log and the in-memory start-check cache; writes nothing.
function dueGameLocks(nowMs) {
  const now = nowMs == null ? Date.now() : nowMs;
  const dateStr = new Date(now).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const rows = db.prepare(
    'SELECT game_date, game_id, game_pk, scheduled_start_utc, game_time, odds_locked_at, game_status, COALESCE(is_removed, 0) AS removed '
    + 'FROM game_log WHERE game_date = ?'
  ).all(dateStr);
  const due = [];
  for (const r of rows) {
    if (r.odds_locked_at || r.removed) continue;
    if (/^(Postponed|Cancelled)/.test(r.game_status || '')) continue;
    if (!_lockIdOk(r.game_id) || !r.scheduled_start_utc) continue;
    if (!Number.isFinite(Date.parse(r.scheduled_start_utc))) continue;
    const s = _lockStart(r, now);
    const minsToStart = (s.startMs - now) / 60000;
    if (minsToStart <= PER_GAME_LOCK_BEFORE_MIN && minsToStart >= -PER_GAME_LOCK_AFTER_MIN) {
      due.push({ game_date: r.game_date, game_id: r.game_id,
        scheduled_start_utc: r.scheduled_start_utc, mins_to_start: Math.round(minsToStart),
        start_basis: s.basis, mins_to_latest: Math.round((s.latestMs - now) / 60000) });
    }
  }
  return due;
}

// The queued job's first step: for due games whose two start times disagree
// and that MLB has not been asked about within the TTL, one fetchSchedule per
// date (the bootstrap's own statsapi path, nothing written but the start).
// Where MLB's start differs from scheduled_start_utc, it is written back, so
// the next tick and gameHasStarted read the right time. Never throws.
async function refreshLockStarts(nowMs) {
  const now = nowMs == null ? Date.now() : nowMs;
  const toCheck = dueGameLocks(now).filter(d => d.start_basis === 'check');
  const dates = [...new Set(toCheck.map(d => d.game_date))];
  for (const date of dates) {
    let timer = null;
    try {
      const rows = await Promise.race([
        fetchSchedule(date),
        new Promise((_, rej) => { timer = setTimeout(() => rej(new Error('timed out after ' + LOCK_START_FETCH_TIMEOUT_MS + 'ms')), LOCK_START_FETCH_TIMEOUT_MS); }),
      ]);
      _lockStartChecks.set(date, { at: now, rows: Array.isArray(rows) ? rows : [] });
    } catch (e) {
      _lockStartChecks.set(date, { at: now, rows: null });
      console.warn('[per-game-lock] start check for ' + date + ' failed (' + (e && e.message)
        + '); locking on the later of the two start times');
    } finally { if (timer) clearTimeout(timer); }
  }
  for (const d of toCheck) {
    const row = q.getGameById.get(d.game_date, d.game_id);
    if (!row || row.odds_locked_at) continue;
    const s = _lockStart(row, now);
    const iso = new Date(s.startMs).toISOString().replace('.000Z', 'Z');
    console.log('[per-game-lock] ' + d.game_id + ': scheduled_start_utc ' + row.scheduled_start_utc
      + ' disagrees with game_time ' + row.game_time + '; ' + (s.basis === 'mlb' ? 'MLB says ' + iso : 'no MLB answer, using the later ' + iso));
    if (s.basis === 'mlb' && Date.parse(row.scheduled_start_utc) !== s.startMs) {
      db.prepare('UPDATE game_log SET scheduled_start_utc = ? WHERE game_date = ? AND game_id = ? AND odds_locked_at IS NULL')
        .run(iso, d.game_date, d.game_id);
    }
  }
}

// Locks every game due now. Re-checks inside the job, so a game the lineup
// pull locked while this waited in the queue is skipped, never re-locked.
// A game still unchecked (start_basis 'check': its two start times disagree
// and refreshLockStarts has not run) locks only once the LATER time is
// within T-10.
function runPerGameLockPass(nowMs) {
  const due = dueGameLocks(nowMs);
  const locked = [];
  for (const d of due) {
    const row = q.getGameById.get(d.game_date, d.game_id);
    if (!row || row.odds_locked_at) continue;
    if (d.start_basis === 'check' && d.mins_to_latest > PER_GAME_LOCK_BEFORE_MIN) {
      console.log('[per-game-lock] ' + d.game_id + ': not locking on the earlier of two disagreeing start times ('
        + row.scheduled_start_utc + ' vs ' + row.game_time + ')');
      continue;
    }
    lockGameOdds(d.game_date, d.game_id, (d.start_basis === 'check' ? d.mins_to_latest : d.mins_to_start) + 'min, per-game lock pass',
      'odds locked at game start gate (per-game lock pass)');
    locked.push(d.game_id);
  }
  // A cron_log row only when a game was locked (at most one per game per
  // day), so the lock leaves a record the way the other jobs do.
  if (locked.length) {
    try {
      q.logCron.run('odds_lock', due[0].game_date, 'success',
        'per-game lock pass locked ' + locked.join(', '), locked.length);
    } catch (e) {
      console.warn('[per-game-lock] cron_log write failed (non-fatal): ' + (e && e.message));
    }
  }
  return { due: due.length, locked };
}

// One write path for both types, so the two call sites cannot drift.
// quality: the closing_quality to record with the close ('verified' |
// 'unverified'); NULL when there is no close to qualify.
function writeClosing(db, sig, gameRow, quality) {
  const { closingLine, closingPrice } = closingValuesFor(sig, gameRow);
  const { clv, lineMove } = clvForSignal(sig.signal_type, sig, closingLine, closingPrice);
  db.prepare('UPDATE bet_signals SET closing_line=?, closing_price=?, clv=?, closing_quality=? WHERE id=?')
    .run(closingLine, closingPrice, clv, closingLine != null ? (quality || null) : null, sig.id);
  return { closingLine, closingPrice, clv, lineMove };
}


// ML closing-line backfill, moved out of GET /backtest. (2026-08-23)
//
// WHY IT MOVED. This ran inside a GET on every request. Scoping it to ML
// stopped it fabricating totals data, but a read endpoint that mutates is
// a standing hazard: the next person to widen the WHERE clause
// reintroduces the bug, and nothing about a GET suggests it writes.
//
// WHAT IT DOES, STATED HONESTLY. It assigns closing_line = market_line --
// i.e. it asserts "the line did not move" for any resolved ML signal the
// real capture missed. That is a GUESS, not an observation, and for a
// meaningful share of rows it is almost certainly wrong: 601 of 993 ML
// rows currently carry a closing_line with no capture audit and a value
// equal to market_line, and 192 of the 273 live ML CLV values rest on
// one. Those are not explained by missing audit history -- in June, 209
// such rows were written while only 2 were genuinely captured.
//
// WHY IT IS KEPT AT ALL. Removing it would leave ML CLV coverage far
// thinner than today, and unlike the totals case the guess is sometimes
// right (66 genuinely-captured ML rows also show closing == market, so a
// flat line is real and common). The fix applied here is not deletion but
// PROVENANCE: every row this touches gets a bet_signal_audit row with
// action='backfilled_closing_line', so a backfilled value is
// distinguishable from a captured one forever after. Indistinguishability
// was the actual defect in the totals case, not the backfill itself.
//
// Consumers that need real closes should require a set_closing_line audit
// row, or closing_line != market_line. Both are now decidable.
function backfillMlClosingLines() {
  const rows = db.prepare(
    "SELECT id, game_date, game_id, signal_type, signal_side, bet_line, market_line "
    + "FROM bet_signals WHERE closing_line IS NULL AND signal_type='ML' "
    + "AND outcome != 'pending' AND market_line IS NOT NULL "
    // A close the lock withheld on purpose (its row may hold an in-game
    // price, see lockGameOdds) stays empty: no assumption either.
    + "AND id NOT IN (SELECT signal_id FROM bet_signal_audit WHERE action = 'withheld_closing_line' AND signal_id IS NOT NULL)"
  ).all();
  if (!rows.length) { console.log('[closing-backfill] nothing to backfill'); return 0; }

  const upd = db.prepare(
    // closing_quality 'unverified' (#525): this close is an assumption.
    "UPDATE bet_signals SET closing_line = market_line, closing_quality = 'unverified', "
    + "clv = CASE WHEN bet_line IS NOT NULL AND market_line IS NOT NULL THEN "
    + "  ROUND(((CASE WHEN market_line < 0 THEN ABS(market_line)*1.0/(ABS(market_line)+100) "
    + "                                    ELSE 100.0/(market_line+100) END) "
    + "        - (CASE WHEN bet_line < 0 THEN ABS(bet_line)*1.0/(ABS(bet_line)+100) "
    + "                                  ELSE 100.0/(bet_line+100) END)) * 1000) / 10.0 "
    + "  ELSE NULL END "
    + "WHERE id = ? AND closing_line IS NULL AND signal_type='ML'"
  );
  let n = 0;
  db.transaction(() => {
    for (const r of rows) {
      const res = upd.run(r.id);
      if (!res.changes) continue;
      n++;
      try {
        q.insertBetSignalAudit({
          signal_id: r.id,
          game_date: r.game_date,
          game_id: r.game_id,
          signal_type: r.signal_type,
          signal_side: r.signal_side,
          action: 'backfilled_closing_line',
          bet_line: r.bet_line,
          closing_line: r.market_line,
          clv: null,
          source: 'cron_backfill_ml_closing',
          detail: 'closing_line set = market_line (' + r.market_line + '). This is an '
            + 'ASSUMPTION that the line did not move, not an observed close. Moved out of '
            + 'GET /backtest 2026-08-23.',
        });
      } catch (e) { /* audit failure must not abort the backfill */ }
    }
  })();
  console.log('[closing-backfill] backfilled ' + n + ' ML closing lines (audit-marked as assumed, not observed)');
  return n;
}

// Historical first-pitch backfill, as a JOB rather than a script.
// (2026-08-26)
//
// scripts/backfill-first-pitch.js opens data/mlb.db directly, which makes
// it a laptop tool. Production is on Render and the rows that need it are
// there: 30 of ~1876 game_log rows carry first_pitch_utc in prod versus
// 1569 on the analysis copy, because refreshFirstPitch has only ever run
// for YESTERDAY inside the 4AM score job -- one day at a time, since the
// guard landed on 2026-08-22.
//
// PARK-FACTOR SHAPE, DELIBERATELY. That table shipped with a monthly cron
// and no bootstrap, production came up with zero rows, and every park
// priced neutral until someone looked. The lesson was that a job which
// only maintains state needs a partner that ESTABLISHES it. This is the
// establishing half; refreshFirstPitch in the score job is the maintaining
// half.
//
// Bounded per run and resumable. Two reasons: statsapi is rate-limited at
// ~120ms per call, so ~1850 rows is roughly four minutes of wall time that
// must not sit in front of a boot; and a partial run is fine because the
// query only selects rows that still lack a value, so the next run resumes
// exactly where this one stopped.
async function runFirstPitchBackfillJob(opts) {
  opts = opts || {};
  const limit = opts.limit || 400;
  const sleepMs = opts.sleepMs != null ? opts.sleepMs : 120;
  const { fetchFirstPitch } = require('./first-pitch');
  const sleep = ms => new Promise(r => setTimeout(r, ms));

  const remainingBefore = db.prepare(
    'SELECT COUNT(*) c FROM game_log WHERE game_pk IS NOT NULL AND scheduled_start_utc IS NULL'
  ).pluck().get();

  // Newest first. A backfill that starts in April spends its whole budget
  // on games nobody is about to analyse; the recent slates are the ones
  // the horizon comparison will pair against first.
  const rows = db.prepare(
    'SELECT game_date, game_id, game_pk FROM game_log '
    + 'WHERE game_pk IS NOT NULL AND scheduled_start_utc IS NULL '
    + 'ORDER BY game_date DESC LIMIT ?'
  ).all(limit);

  const upd = db.prepare(
    'UPDATE game_log SET scheduled_start_utc = COALESCE(?, scheduled_start_utc), '
    + 'first_pitch_utc = COALESCE(?, first_pitch_utc), game_status = COALESCE(?, game_status) '
    + 'WHERE game_date = ? AND game_id = ?'
  );

  let ok = 0, sched = 0, fp = 0, err = 0;
  for (const r of rows) {
    try {
      const f = await fetchFirstPitch(r.game_pk, { timeoutMs: 8000 });
      upd.run(f.scheduled_start_utc, f.first_pitch_utc, f.game_status, r.game_date, r.game_id);
      ok++;
      if (f.scheduled_start_utc) sched++;
      if (f.first_pitch_utc) fp++;
    } catch (e) { err++; }
    if (sleepMs) await sleep(sleepMs);
  }

  const remainingAfter = db.prepare(
    'SELECT COUNT(*) c FROM game_log WHERE game_pk IS NOT NULL AND scheduled_start_utc IS NULL'
  ).pluck().get();

  const res = { success: err === 0, attempted: rows.length, updated: ok, scheduled: sched,
                first_pitch: fp, errors: err,
                remaining_before: remainingBefore, remaining_after: remainingAfter };
  console.log('[first-pitch-backfill] ' + JSON.stringify(res));
  try { q.logCron.run('first_pitch_backfill', todayStr(), err === 0 ? 'success' : 'partial',
    JSON.stringify(res), ok); } catch (e) { /* logging must not fail the job */ }
  return res;
}

// Boot-time establishment, in the background.
//
// NOT awaited by the caller and NOT allowed to delay startup -- a four
// minute statsapi walk in front of a Render boot would look like a failed
// deploy. It runs one bounded batch, and the nightly cron finishes the
// rest over subsequent days.
function runFirstPitchBackfillIfMissing() {
  let remaining = 0;
  try {
    remaining = db.prepare(
      'SELECT COUNT(*) c FROM game_log WHERE game_pk IS NOT NULL AND scheduled_start_utc IS NULL'
    ).pluck().get();
  } catch (e) { return null; }
  if (!remaining) { console.log('[first-pitch-backfill] nothing missing at boot'); return null; }
  console.log('[first-pitch-backfill] ' + remaining + ' rows missing a start anchor at boot; running one batch');
  return runFirstPitchBackfillJob({ limit: 400 })
    .catch(e => console.error('[first-pitch-backfill] boot batch failed (non-fatal):', e && e.message));
}

// Grade every bet_signals row (active + inactive) for one finished game, and
// its runline companion. Moved out of runScoreJob unchanged (2026-10-02, #486)
// so the game_log repair route's "grade" mode can call exactly this and
// nothing else. Pure grading: calcPnl / calcRunlinePnl (services/model.js)
// are arithmetic -- no model run, no odds, no signal generation.
// gameRow: the game_log row (market_total, over_price, under_price are read).
// -> number of bet_signals rows written.
function gradeBetSignalsForGame(dateStr, gameId, gameRow, awayScore, homeScore) {
  // Grade ALL locked signals (active + inactive) so P&L is complete
  const signals = db.prepare('SELECT * FROM bet_signals WHERE game_date=? AND game_id=?').all(dateStr, gameId);
  const updateSignal = db.prepare(`UPDATE bet_signals SET outcome=?, pnl=? WHERE id=?`);
  // Step 2 runline companion: parallel grading on captured
  // spread snapshot. ML-only; Total signals never enter this loop.
  const updateRunline = db.prepare(`UPDATE bet_signals SET companion_spread_outcome=?, companion_spread_pnl=? WHERE id=?`);
  const _ay = awayScore;
  const _hy = homeScore;
  for (const sig of signals) {
    const { outcome } = calcPnl(
      { type: sig.signal_type, side: sig.signal_side, marketLine: sig.market_line, bet_line: sig.bet_line },
      _ay, _hy, gameRow.market_total
    );
    // To-win-100 P&L
    let _pnl = 0;
    if (outcome !== 'pending' && outcome !== 'push') {
      if (sig.signal_type === 'ML') {
        // ML: use locked bet_line price, else market ML price
        const _ml = parseFloat(sig.bet_line || sig.market_line);
        if (!isNaN(_ml) && _ml !== 0) {
          const _stake = _ml > 0 ? parseFloat((10000/_ml).toFixed(2)) : Math.abs(_ml);
          _pnl = outcome === 'win' ? 100 : parseFloat((-_stake).toFixed(2));
        }
      } else {
        // Total: bet_line is the O/U number, NOT the price
        // Use over/under price from game_log, NOT closing_line (which stores the total number)
        //
        // ---- CLV / P&L CAVEAT ----
        // When kalshi_direct_totals_enabled is on, gameRow.over_price
        // / under_price are FEE-ADJUSTED Kalshi asks (set in
        // runOddsJob's totals override block) — NOT raw market
        // prices. Any P&L computed against them inherits the same
        // per-contract fee skew documented at the ML CLV site
        // (~line 1206) and at the override site itself. Known,
        // accepted; see feat/kalshi-fee-adjusted-lines and the
        // totals override block for the design rationale.
        // bet_price first (2026-09-23), matching calcPnl's own
        // precedence. This branch re-derives the P&L instead of
        // using calcPnl's, so it never inherited the struck-price
        // rule when that landed on 2026-08-23 -- the same split
        // that let the grading sites disagree with each other.
        const _price = (sig.bet_price != null && sig.bet_price !== '')
          ? Number(sig.bet_price)
          : (sig.signal_side === 'over' ? (gameRow.over_price || -110) : (gameRow.under_price || -110));
        const _stake = _price < 0 ? Math.abs(_price) : parseFloat((10000/_price).toFixed(2));
        _pnl = outcome === 'win' ? 100 : parseFloat((-_stake).toFixed(2));
      }
    }
    updateSignal.run(outcome, parseFloat(_pnl.toFixed(2)), sig.id);
    // Runline grading runs independently — only for ML signals,
    // only when the companion outcome is currently un-graded
    // (NULL or 'pending'), and only when a spread snapshot was
    // captured at fire time. Pre-Step-2 ML rows have null
    // companion_spread_line, so calcRunlinePnl returns 'pending'
    // and the row stays untouched.
    if (sig.signal_type !== 'ML') continue;
    if (sig.companion_spread_outcome != null && sig.companion_spread_outcome !== 'pending') continue;
    const r = calcRunlinePnl(sig.signal_side, sig.companion_spread_line, sig.companion_spread_price, _ay, _hy);
    if (r.outcome !== 'pending') updateRunline.run(r.outcome, r.pnl, sig.id);
  }
  return signals.length;
}

// THE SCORE FETCH RETRIES TRANSIENT FAILURES. (2026-10-02, #505)
//
// 2026-07-23's pull failed once on `connect ETIMEDOUT` and was never tried
// again: five finished games stayed unscored for ten weeks. 3 attempts in all,
// waiting 30s then 120s (a statsapi blip clears in seconds; a two-minute wait
// covers a short outage without holding the serial queue for long). Only
// socket errors, HTTP 5xx and 429 are retried (utils/transient-retry.js); any
// other 4xx fails at once. Every retry, and a give-up, writes a cron_log row
// under job_type 'scores-retry' -- NOT 'scores', whose rows mean "a pull
// finished" to the health check's cron_health and to the catch-up below.
// The final outcome stays the existing 'scores' success / error row.
const SCORE_RETRY_DELAYS_MS = [30000, 120000];

function _logCronSafe(jobType, runDate, status, message, gamesUpdated) {
  try { q.logCron.run(jobType, runDate, status, message, gamesUpdated || 0); }
  catch (e) { console.warn('[' + jobType + '] cron_log write failed (non-fatal): ' + (e && e.message)); }
}

// o (tests): { fetchRaw, delaysMs, sleep }. -> { value, attempts }
async function fetchScoresWithRetry(dateStr, o) {
  o = o || {};
  const fetchRaw = o.fetchRaw || fetchScoresRaw;
  return retryTransient(() => fetchRaw(dateStr), {
    delaysMs: o.delaysMs || SCORE_RETRY_DELAYS_MS,
    sleep: o.sleep,
    onRetry: (attempt, attempts, err, delay) => {
      const msg = 'attempt ' + attempt + '/' + attempts + ' failed (' + (err && err.message) + '); retrying in ' + Math.round(delay / 1000) + 's';
      console.warn('[score-job] ' + dateStr + ' ' + msg);
      _logCronSafe('scores-retry', dateStr, 'retry', msg, 0);
    },
    onGiveUp: (attempts, err) => {
      const msg = 'gave up after ' + attempts + ' attempts: ' + (err && err.message);
      console.error('[score-job] ' + dateStr + ' ' + msg);
      _logCronSafe('scores-retry', dateStr, 'gave-up', msg, 0);
    },
  });
}

async function runScoreJob(dateStr) {
  dateStr = dateStr || yesterdayStr();
  console.log('[score-job] Starting for ' + dateStr);
  let gamesUpdated = 0;
  // Keep the real first-pitch timestamps current. Runs before the score
  // parse and never blocks it: an odds guard that silently loses its
  // timestamp source would fall back to the display-string parse, which
  // is the behaviour this whole change exists to replace, so a failure
  // here must be loud in the log but harmless to the chain.
  try { await refreshFirstPitch(dateStr); }
  catch (e) { console.warn('[first-pitch] refresh failed (non-fatal): ' + (e && e.message)); }
  try {
    // Snapshot raw statsapi JSON before parsing; /api/replay/scores re-runs
    // parseScoresJson against the captured payload.
    const fetched = await fetchScoresWithRetry(dateStr);
    const rawScoresJson = fetched.value;
    writeSnapshot('scores', dateStr, rawScoresJson);
    const scores = parseScoresJson(rawScoresJson);
    for (const s of scores) {
      const gameId = s.gameId || makeGameId(s.away || s.away_team, s.home || s.home_team);
      q.updateScores.run({
        game_date: dateStr,
        game_id: gameId,
        away_score: s.awayScore ?? s.away_score,
        home_score: s.homeScore ?? s.home_score,
        scores_source: 'mlb-api',
      });
      const gameRow = db.prepare(`SELECT * FROM game_log WHERE game_date=? AND game_id=?`).get(dateStr, gameId);
      if (gameRow) {
        gradeBetSignalsForGame(dateStr, gameId, gameRow, s.awayScore ?? s.away_score, s.homeScore ?? s.home_score);
        // Empirical-spread grading. Before fix/empirical-spread-grading
        // -wiring this never fired from cron: the grader lived only
        // inside processGameSignals's game-final branch, which no cron
        // path invokes after scores land. runScoreJob is the cron that
        // owns the moment scores land — so it now grades the empirical
        // rows directly, same idempotent function as processGameSignals
        // and the backfill endpoint use. Wrapped in its own try/catch
        // so an empirical-side failure can't undo the bet_signals
        // grading the score job already completed for this game.
        try {
          const gradedAt = nowPtIso();
          const r = empiricalSpreadEdge.gradeEmpiricalSpreadOutcomesForGame(db, q, gameRow, gradedAt);
          if (r.graded > 0) {
            console.log('[score-job] empirical-spreads graded ' + r.graded
              + ' row(s) for ' + gameId
              + ' (by track: ' + JSON.stringify(r.byTrack) + ')');
          }
          // ML + totals market captures grade through the same entry
          // point — separate try so an ML/totals grading failure can't
          // undo the spread grading the score job already completed.
          try {
            const empMc = require('./empirical-market-capture');
            const mr = empMc.gradeMarketCapturesForGame(db, q, gameRow, gradedAt);
            if (mr.graded > 0) {
              console.log('[score-job] empirical-market graded ' + mr.graded
                + ' row(s) for ' + gameId
                + ' (by_type=' + JSON.stringify(mr.byType)
                + ', by_outcome=' + JSON.stringify(mr.byOutcome) + ')');
            }
          } catch (mErr) {
            console.warn('[score-job] empirical-market grading failed for '
              + gameId + ' (non-fatal): ' + mErr.message);
          }
        } catch (e) {
          console.warn('[score-job] empirical-spreads grading failed for '
            + gameId + ' (non-fatal): ' + e.message);
        }
        gamesUpdated++;
      }
    }
    // Pull pitcher usage from MLB Stats API and record for fatigue tracking.
    let pitcherRecords = 0;
    try {
      const usage = await fetchPitcherUsage(dateStr);
      for (const u of usage) {
        q.upsertPitcherGameLog.run(
          dateStr, u.team, u.pitcher_name, u.pitcher_mlb_id,
          u.pitches_thrown, u.innings_pitched, u.batters_faced,
          u.was_starter, u.outing_type, 1, u.game_pk || null, u.game_number || null
        );
        pitcherRecords++;
      }
      // Retire legacy rows superseded by real per-leg rows, so a
      // re-ingest cannot double-count a pitcher. Guarded on the fetch
      // having produced something: a short fetch must never delete.
      try { if (q.dropSupersededPitcherLogRows) q.dropSupersededPitcherLogRows.run(dateStr); }
      catch (e) { console.warn('[pitcher-usage] legacy-row cleanup failed: ' + (e && e.message)); }
      console.log('[score-job] Recorded ' + pitcherRecords + ' pitcher appearances for ' + dateStr);
    } catch(e) {
      console.log('[score-job] pitcher-usage fetch failed: ' + e.message);
    }
    q.logCron.run('scores', dateStr, 'success', 'Updated ' + scores.length + ' scores, ' + pitcherRecords + ' pitcher apps'
      + (fetched.attempts > 1 ? ' (score fetch succeeded on attempt ' + fetched.attempts + ')' : ''), gamesUpdated);
    console.log('[score-job] Done — ' + gamesUpdated + ' games updated');
    return { success: true, gamesUpdated, date: dateStr };
  } catch (err) {
    console.error('[score-job] Error:', err.message);
    const tries = err && err.attempts > 1 ? ' (after ' + err.attempts + ' attempts)' : '';
    q.logCron.run('scores', dateStr, 'error', err.message + tries, 0);
    return { success: false, error: err.message, date: dateStr };
  }
}


// Daily score catch-up (#505): services/score-catchup.js has the design. This
// only wires the real dependencies. statsapi reads use the same transient
// retry as the score fetch, with short waits (they are small, read-only
// requests). runScoreJob is called DIRECTLY, never through _queued: the caller
// (the 4:30AM PT cron) already holds the queue, and nesting would deadlock.
async function _statsapiJson(url) {
  const fetch = require('node-fetch');
  const r = await retryTransient(async () => {
    const resp = await fetch(url, { headers: { Accept: 'application/json' }, timeout: 20000 });
    if (!resp.ok) { const e = new Error('HTTP ' + resp.status + ' ' + url); e.status = resp.status; throw e; }
    return resp.json();
  }, { delaysMs: [5000, 15000] });
  return r.value;
}

async function runScoreCatchupJob(o) {
  o = o || {};
  const out = await require('./score-catchup').run({
    db, q, today: o.today || todayStr(),
    runScoreJob: o.runScoreJob || runScoreJob,
    fetchJson: o.fetchJson || _statsapiJson,
  });
  console.log('[score-catchup] done: ran ' + out.ran.length + ', caught up ' + out.caught_up.length
    + ', still unscored ' + out.still_unscored.length + ', already reported ' + out.already_reported.length
    + ', errors ' + out.errors.length);
  return out;
}

// Run weather for all games on a given date. Returns { success, updated, date }.
async function runWeatherJob(date, opts) {
  const startTs = Date.now();
  // opts.archive (default false) forces fetchWindAtCoords onto
  // Open-Meteo's archive-api endpoint. Only backfill callers set this
  // (services/backfill-tasks/weather-backfill-season.js); the cron
  // path never passes opts, so opts.archive is undefined → the
  // fetchWindAtCoords URL branch stays byte-identical to pre-refactor
  // behavior. Verified by test tmp/verify-cron-path-byte-identical.js.
  const archive = !!(opts && opts.archive);
  console.log('[weather] running for '+date + (archive ? ' [archive=true]' : ''));
  let updated = 0;
  const skippedIds = [];
  // Per-reason tally so the cron_log row can answer "how many games hit
  // which failure mode" at a glance — exactly the question we couldn't
  // answer when 3 games went stale on 2026-05-01 with no log signal.
  // dome / no_park are deterministic and counted but NOT added to
  // skippedIds (they're not "unexpected misses"); the transient reasons
  // are both counted and listed.
  const skipReasonCounts = {
    dome: 0,
    no_park: 0,
    empty_response: 0,
    bad_index: 0,
    non_finite_value: 0,
    exception: 0,
    retry_succeeded: 0,
  };

  // Helper: write the cron_log row in its own try/catch so a logging
  // failure (e.g. SQLite lock) can never break the actual job. Same
  // guarantee runOddsJob / runLineupJob have via their q.logCron calls.
  const writeCronLog = (status, message) => {
    try {
      q.logCronStructured.run({
        job_type: 'weather',
        run_date: date,
        status,
        message,
        games_updated: updated,
        games_skipped: skippedIds.length,
        games_skipped_ids: skippedIds.join(','),
        skip_reasons: JSON.stringify(skipReasonCounts),
        duration_ms: Date.now() - startTs,
      });
    } catch (e) {
      console.warn('[weather] cron_log write failed (non-fatal): ' + e.message);
    }
  };

  try {
    // Bootstrap statsapi schedule first so any newly-discovered games
    // (e.g. an overnight postponement makeup) get a game_log row before
    // we start fetching weather. Otherwise a brand-new leg would be
    // weatherless until runLineupJob's next cycle.
    await ensureScheduleBootstrap(date);

    // Roof-status pipeline (two independent stages — each in its own
    // try/catch so a failure in one never blocks the other or the
    // weather job). Both run BEFORE the games-read below so any new
    // announced/actual status is in-DB by the time this job reads
    // each game's row.
    //
    // 1) D-backs forward scraper — writes roof_confidence='announced'
    //    for the next homestand at Chase.
    // 2) Universal post-game corrector — for completed games at any of
    //    the 7 roofed parks, reads statsapi's gameData.weather.condition
    //    and writes roof_confidence='actual'. Self-heals any wrong
    //    forward prior or announced value once the game is final.
    //
    // Precedence enforced downstream in fetchAndApply: actual > announced
    // > prior (estimated). The corrector never DOWNGRADES — it only
    // writes 'actual' for completed games with populated conditions.
    try {
      const { runRoofStatusIngest } = require('./roof-ari');
      const roofRes = await runRoofStatusIngest(date);
      if (roofRes && (roofRes.errors || []).length) {
        console.warn('[weather] roof-ari ingest reported errors: '
          + roofRes.errors.join(', ') + ' (weather job continues)');
      }
    } catch (e) {
      console.warn('[weather] roof-ari ingest crashed (non-fatal, weather continues): ' + e.message);
    }
    try {
      const { runRoofStatusCorrect } = require('./roof-correct');
      const corrRes = await runRoofStatusCorrect({ runDate: date });
      if (corrRes && (corrRes.errors || []).length) {
        console.warn('[weather] roof-correct reported errors: '
          + corrRes.errors.join(', ') + ' (weather job continues)');
      }
    } catch (e) {
      console.warn('[weather] roof-correct crashed (non-fatal, weather continues): ' + e.message);
    }

    const games = q.getGamesByDate.all(date);
    if (!games.length) {
      console.log('[weather] no games for '+date);
      writeCronLog('no_games', 'no games on slate');
      return { success: true, updated: 0, date: date, note: 'no games' };
    }
    const { PARKS, fetchWindAtCoords, computeEffectiveWeather } = require('./weather');
    const { PARK_TZ } = require('./weather')._internal;
    const { rollForwardPrior } = require('./roof-prior');
    const settings = getSettings();
    const wobaIdx = getWobaIndex();
    const month = new Date(date).getMonth() + 1;

    // One-shot fetch + write for a single game. Returns:
    //   { ok: true }                       — weather written, signals will rerun
    //   { ok: false, reason, transient }   — skip. transient=true means a
    //                                         retry might help (Open-Meteo
    //                                         returned bad/empty data this
    //                                         attempt). reason ∈
    //                                         { empty_response, bad_index,
    //                                           non_finite_value, exception }.
    // dome / no_park are deterministic and handled by the outer loop.
    const fetchAndApply = async (game, park, tz, sourceLabel) => {
      try {
        // Pre-2026-07-29: this block had its own inline Open-Meteo fetch
        // and applied game.game_time's ET hour DIRECTLY as an index into
        // the park-local hourly array — off by 1-3h for every non-ET
        // park. The 2026-07-27 TZ fix in services/weather.fetchParkWind
        // was ineffective because the cron never called that function.
        // Now unified through fetchWindAtCoords so park-local ISO
        // indexing applies to override coords too (Mexico City, Vegas,
        // Sacramento). Retry + skipReasonCounts contracts unchanged.
        const wx = await fetchWindAtCoords({
          lat: park.lat, lng: park.lng, tz,
          gameDate: game.game_date, gameTime: game.game_time,
          sourceLabel: (sourceLabel || game.game_id),
          cacheBust: true,
          archive,
        });
        if (wx && wx.error) {
          return { ok: false, reason: wx.error, transient: wx.transient !== false, detail: wx.detail };
        }
        const speed = parseFloat(wx.windSpeed.toFixed(1));
        const dir   = Math.round(wx.windDir);
        const temp  = parseFloat(wx.tempF.toFixed(1));
        const precip = wx.precipProb;
        let roofStatus = 'open', roofConfidence = 'estimated';
        // Resolution precedence (highest wins): actual > announced > prior
        // (estimated) > config heuristic > default-open.
        //
        //   actual    — written by services/roof-correct.js from statsapi
        //               gameData.weather.condition for completed games.
        //               Ground truth; never overwritten.
        //   announced — written by services/roof-ari.js (D-backs forward
        //               scraper) for the next homestand at Chase.
        //   prior     — services/roof-prior.rollForwardPrior(venue_id, date):
        //               per-park empirical defaults (HOU/TEX/MIA/TOR/MIL/SEA)
        //               for pre-game scoring before announced/actual lands.
        //               Stored at roof_confidence='estimated' so a later
        //               announced or actual wins.
        //   config    — the inert retractable config below; no park
        //               carries roofType, so this branch is dead today
        //               but kept as the documented fallback path.
        const announcedRoof = (game.roof_confidence === 'announced' || game.roof_confidence === 'actual')
          ? (game.roof_status || '').toLowerCase()
          : '';
        if (announcedRoof === 'open' || announcedRoof === 'closed' || announcedRoof === 'partial') {
          roofStatus = announcedRoof;
          roofConfidence = game.roof_confidence;
        } else {
          // Forward-prior fallback. rollForwardPrior returns null for
          // venues without a rule (ARI venue 15 included — it expects
          // the scraper above; default-open is the preserved old
          // behavior if the scrape failed). For the other 6 roofed
          // venues, the prior is the per-park empirical default.
          const prior = rollForwardPrior(game.venue_id, date);
          if (prior && (prior.status === 'open' || prior.status === 'closed')) {
            roofStatus = prior.status;
            roofConfidence = prior.confidence || 'estimated';
          } else if (park.roofType === 'retractable') {
            let closed = false;
            if (park.defaultClosed) closed = !(temp < park.tempClose && precip < park.precipClose);
            else if (park.closedBehavior === 'rain_only') closed = precip >= park.precipClose;
            else if (park.aprilDefault === 'closed' && month <= 4) closed = !(temp >= park.tempClose && precip < park.precipClose);
            else if (park.closedBehavior === 'hot') closed = temp >= park.tempClose || precip >= park.precipClose;
            else closed = temp < park.tempClose || precip >= park.precipClose;
            roofStatus = closed ? 'closed' : 'open';
            if (park.partialEnclosure && closed) roofStatus = 'partial';
          }
        }
        // Effective wind_factor / temp_run_adj = raw weather gated by
        // roof state, PER CHANNEL (see weather.js:roofChannelMults for
        // the table and the evidence behind it):
        //   closed at a canopy venue (SEA) → wind x0, temp x1. The
        //                    roof covers but doesn't seal, so ambient
        //                    temp reaches the field and zeroing
        //                    temp_run_adj there was wrong.
        //   closed anywhere else → wind x0, temp x0. Sealed
        //                    retractables, fixed domes, and NULL /
        //                    unrecognized venue_id all land here; this
        //                    is the fail-safe default.
        //   partial        → x0.5 both (dead branch — no park carries
        //                    roofType, so this never fires today)
        //   open           → x1 both
        // Shared helper is the SINGLE source of truth for this gate —
        // also used by services/roof-correct.js when correcting a
        // previously-mis-classified game, and by
        // services/temp-backtest.js so its sweep gates identically.
        const { windFactor: effWind, tempRunAdj: effTemp } =
          computeEffectiveWeather({ windSpeed: speed, windDir: dir, tempF: temp,
            roofStatus, venueId: game.venue_id, park });
        if (q.updateWindData) {
          q.updateWindData.run(speed, dir, effWind, temp, effTemp, roofStatus, roofConfidence, date, game.game_id);
        } else {
          // weather_inputs_valid=1 — see the note on q.updateWindData in
          // db/schema.js. This is the second of the two writers of these
          // columns; both set the flag.
          db.prepare("UPDATE game_log SET wind_speed=?,wind_dir=?,wind_factor=?,temp_f=?,temp_run_adj=?,roof_status=?,roof_confidence=?,weather_quality='fresh',weather_quality_at=datetime('now'),weather_inputs_valid=1 WHERE game_date=? AND game_id=?")
            .run(speed, dir, effWind, temp, effTemp, roofStatus, roofConfidence, date, game.game_id);
        }
        const latestRow = q.getGameById.get(date, game.game_id);
        if (latestRow) processGameSignals(latestRow, wobaIdx, settings);
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: 'exception', transient: true, detail: e.message };
      }
    };

    for (const game of games) {
      const parts = game.game_id.split('-');
      const homeKey = parts[1];
      // Venue-override resolution for weather fetch. Precedence:
      //   1. VENUE_ID_OVERRIDES[game.venue_id] — statsapi-tagged special
      //      venue (Mexico City, 5340). Most specific signal.
      //   2. pickVenueOverride(homeTeam, date) — date-scoped team override
      //      (ATH Las Vegas series 2026-06-08..14).
      //   3. PARKS[homeKey] — the team's default home park.
      // The override carries { lat, lng, tz?, name? } and replaces PARKS
      // for weather-fetch purposes only. Runs BEFORE the PARKS lookup so
      // an override without lat/lng falls through gracefully. This closes
      // the P2 bug where Vegas series games and Mexico City games pulled
      // weather from the team's default home stadium, silently mispricing
      // dozens of games per year.
      const upperHome = (homeKey || '').toUpperCase();
      const venueIdOv = (game.venue_id != null) ? VENUE_ID_OVERRIDES[game.venue_id] : null;
      const teamDateOv = pickVenueOverride(upperHome, game.game_date);
      let park = PARKS[homeKey];
      // Timezone resolution mirrors coord resolution precedence:
      // override.tz > PARK_TZ[homeKey]. Threaded into fetchWindAtCoords
      // so the park-local hour ISO is computed against the RIGHT tz
      // (e.g. an ATH Vegas game uses America/Los_Angeles, an ATH Mexico
      // City game would use America/Mexico_City). Pre-2026-07-29, the
      // cron path silently used a naive-ET-hour index no matter what
      // tz the park was in.
      let tz = PARK_TZ[homeKey];
      let parkSource = 'home';
      // fixedDome is a property of the team's HOME BUILDING, so a venue
      // override means it no longer applies: a Rays game at a neutral
      // outdoor site is outdoors. Cleared unless the override itself
      // declares a fixed dome. Without this, relocating TB would silently
      // keep wind at 0 for an open-air game — the mirror image of the bug
      // the flag fixes.
      if (venueIdOv && venueIdOv.lat != null && venueIdOv.lng != null) {
        park = Object.assign({}, park, { lat: venueIdOv.lat, lng: venueIdOv.lng, name: venueIdOv.name || park?.name, fixedDome: !!venueIdOv.fixedDome });
        if (venueIdOv.tz) tz = venueIdOv.tz;
        parkSource = 'venue_id_override:' + game.venue_id;
      } else if (teamDateOv && teamDateOv.lat != null && teamDateOv.lng != null) {
        park = Object.assign({}, park, { lat: teamDateOv.lat, lng: teamDateOv.lng, name: teamDateOv.venue || park?.name, fixedDome: !!teamDateOv.fixedDome });
        if (teamDateOv.tz) tz = teamDateOv.tz;
        parkSource = 'team_date_override:' + teamDateOv.venue;
      }
      if (parkSource !== 'home') {
        console.log('[weather] '+game.game_id+' using '+parkSource+' (lat='+park.lat+', lng='+park.lng+', tz='+tz+')');
      }
      if (!park) {
        skipReasonCounts.no_park++;
        skippedIds.push(game.game_id);
        console.warn('[weather] '+game.game_id+': no_park (homeKey='+homeKey+')');
        continue;
      }
      if (park.dome) {
        // Domes are deterministically weather-irrelevant; tallied but not
        // listed in skippedIds (which is for unexpected misses we'd want
        // to investigate).
        skipReasonCounts.dome++;
        continue;
      }
      const sourceLabel = game.game_id + ' ' + parkSource;

      let res = await fetchAndApply(game, park, tz, sourceLabel);
      if (!res.ok && res.transient) {
        // Retry once after 1s. The 2026-05-01 incident (3 games stale at
        // the 7AM PT cron) looked like transient Open-Meteo failures —
        // a single retry would have caught all three. Logging the
        // first-attempt reason so we can tell from cron_log how often
        // retries are actually saving us.
        console.warn('[weather] '+game.game_id+': '+res.reason+' on first attempt, retrying in 1s ('+res.detail+')');
        await new Promise(r => setTimeout(r, 1000));
        res = await fetchAndApply(game, park, tz, sourceLabel);
        if (res.ok) {
          skipReasonCounts.retry_succeeded++;
        }
      }

      if (res.ok) {
        updated++;
      } else {
        skipReasonCounts[res.reason] = (skipReasonCounts[res.reason] || 0) + 1;
        skippedIds.push(game.game_id);
        console.warn('[weather] '+game.game_id+' final skip: '+res.reason+' ('+(res.detail||'')+')');
      }
    }

    const status = skippedIds.length === 0 ? 'success' : (updated > 0 ? 'partial' : 'error');
    const message = 'updated '+updated+', skipped '+skippedIds.length
      + (skipReasonCounts.retry_succeeded ? ', retries succeeded '+skipReasonCounts.retry_succeeded : '');
    console.log('[weather] ' + message + ' for ' + date);
    writeCronLog(status, message);

    return {
      success: status !== 'error',
      updated,
      skipped: skippedIds.length,
      skipped_ids: skippedIds,
      skip_reasons: skipReasonCounts,
      date,
    };
  } catch(e) {
    console.error('[weather] job error:', e.message);
    writeCronLog('error', 'job threw: ' + e.message);
    return { success: false, error: e.message, updated: updated, date: date };
  }
}

// PER-JOB MEMORY INSTRUMENTATION. (2026-09-03)
//
// Five OOM kills on 2026-09-03 between 11:18 and 12:48 PT, minutes to an
// hour apart with recovery between -- not a boot loop. Which job actually
// costs what was being INFERRED from payload sizes, which is how the
// feed/live parse got blamed before anyone measured it. Measure instead.
//
// RSS is logged alongside heapUsed on purpose: the container kills on RSS,
// and heapUsed misses Buffers and other external allocations, which is
// exactly where an HTTP-heavy job spends. A job showing a small heap delta
// and a large RSS delta is the one to look at.
function _mb(n) { return (n / 1048576).toFixed(1) + 'MB'; }
// START AND END, not end only. (2026-09-04) The end line lives in a
// finally block, so a job that is OOM-killed mid-flight logs NOTHING and
// the log cannot name it. On 2026-09-04 that produced a boot-kill loop
// diagnosed with zero [job-mem] lines in hand -- the absence looked like
// evidence that no job had started, when in fact _mem wrapped only the
// three cron jobs and none of the boot-path ones.
//
// The END line's format is deliberately unchanged: scripts/analyze-mem-log.js
// parses it with a regex requiring "heap A -> B (+D)", and the START line
// does not match that shape, so the analyzer ignores START lines rather
// than miscounting them as job entries.
// PEAK SAMPLING. (2026-09-05) The START/END pair reports the delta between
// two instants. A job that allocates 200MB and frees it before returning
// shows a small delta and looks harmless -- which is exactly the shape that
// OOM-kills a container mid-flight while logging nothing alarming.
//
// CAVEAT, and it is the same one that sits beside _startMemHeartbeat: an
// interval sampler only runs when the event loop is free, so a peak reached
// INSIDE a synchronous region -- JSON.parse of a large payload, gzipSync, a
// long synchronous loop -- is invisible here. These peaks are LOWER BOUNDS.
// A quiet peak line does not prove there was no spike; it proves there was
// no spike the loop was idle enough to observe. To measure a synchronous
// region, take explicit checkpoints between its steps
// (scripts/measure-odds-snapshot-cost.js was the template -- removed with the
// Unabated fetch 2026-09-17; `git show 4077069` has it).
//
// Emitted as its own [job-peak] line rather than folded into the END line:
// scripts/analyze-mem-log.js parses END with a regex requiring
// "heap A -> B (+D)", and [job-peak] matches neither that nor the [mem]
// heartbeat pattern, so the analyzer ignores it rather than miscounting.
const _MEM_SAMPLE_MS = 150;

async function _mem(label, fn) {
  const b = process.memoryUsage();
  const t0 = Date.now();
  let failed = false;
  console.log('[job-mem] START ' + label
    + '  rss ' + _mb(b.rss)
    + '  heap ' + _mb(b.heapUsed)
    + '  ext ' + _mb(b.external));
  let pRss = b.rss, pHeap = b.heapUsed, pExt = b.external, samples = 0;
  const sampler = setInterval(() => {
    const m = process.memoryUsage();
    samples++;
    if (m.rss > pRss) pRss = m.rss;
    if (m.heapUsed > pHeap) pHeap = m.heapUsed;
    if (m.external > pExt) pExt = m.external;
  }, _MEM_SAMPLE_MS);
  if (sampler.unref) sampler.unref();
  try {
    return await fn();
  } catch (e) {
    failed = true;
    throw e;
  } finally {
    clearInterval(sampler);
    const a = process.memoryUsage();
    const dh = (a.heapUsed - b.heapUsed) / 1048576;
    const dr = (a.rss - b.rss) / 1048576;
    // END LINE FORMAT IS UNCHANGED -- analyze-mem-log.js parses it.
    console.log('[job-mem] ' + label
      + '  heap ' + _mb(b.heapUsed) + ' -> ' + _mb(a.heapUsed)
      + ' (' + (dh >= 0 ? '+' : '') + dh.toFixed(1) + 'MB)'
      + '  rss ' + _mb(b.rss) + ' -> ' + _mb(a.rss)
      + ' (' + (dr >= 0 ? '+' : '') + dr.toFixed(1) + 'MB)'
      + '  ext ' + _mb(a.external)
      + '  ' + (Date.now() - t0) + 'ms'
      + (failed ? '  FAILED' : ''));
    console.log('[job-peak] ' + label
      + '  peak rss ' + _mb(pRss)
      + '  heap ' + _mb(pHeap)
      + '  ext ' + _mb(pExt)
      + '  over base rss ' + _mb(pRss - b.rss)
      + '  samples ' + samples
      + (samples === 0 ? '  (NO SAMPLES -- job was wholly synchronous or shorter than '
          + _MEM_SAMPLE_MS + 'ms; peak is the START reading)' : ''));
  }
}

// SERIAL JOB QUEUE. (2026-09-05)
//
// 8AM PT killed the instance with `lineup 8AM` and `odds 8AM` both STARTed
// on the same minute from a ~240MB resident baseline and neither ENDing.
// 3PM and 5PM fire the same pair and survived from ~219-235MB; 7AM, 8PM and
// 11PM survived. The distinguishing feature of the kill is not which jobs
// ran, it is that two ran AT ONCE from a baseline that leaves room for one.
//
// Boot was serialized for exactly this reason in 2026-09-03 and the cron
// layer was left concurrent. This closes it: one mutex, FIFO, so peak
// becomes max(job) instead of sum(jobs) above the shared baseline.
//
// DO NOT CALL THIS FROM INSIDE A QUEUED JOB. It is a plain mutex with no
// re-entrancy detection, so a nested acquire would wait on a lock its own
// caller holds and deadlock forever. Nothing nests today --
// runMorningCaptureJob calls runLineupJob/runWeatherJob/runOddsJob
// DIRECTLY, not through the queue -- and scripts/test-cron-serialization.js
// asserts that stays true.
let _jobChain = Promise.resolve();
let _jobRunning = null;
let _jobWaiting = 0;

function _queued(label, fn) {
  const queuedAt = Date.now();
  _jobWaiting++;
  const blockedBy = _jobRunning;
  const p = _jobChain.then(async () => {
    _jobWaiting--;
    const waited = Date.now() - queuedAt;
    // Only log a real wait. Every job goes through the queue, so an
    // unconditional line would print a 0ms wait for the common case and
    // train the eye to skip the ones that matter.
    if (waited >= 250) {
      console.log('[job-queue] ' + label + ' waited ' + waited + 'ms'
        + (blockedBy ? ' behind ' + blockedBy : '')
        + (_jobWaiting ? ' (' + _jobWaiting + ' still queued)' : ''));
    }
    _jobRunning = label;
    try {
      return await _mem(label, fn);
    } finally {
      _jobRunning = null;
    }
  });
  // Keep the chain alive after a failure: without this, one rejected job
  // would poison the mutex and every later job would be skipped.
  _jobChain = p.catch(() => {});
  return p;
}

// A SCHEDULED JOB'S FAILURE MUST NOT KILL THE PROCESS. (2026-09-04)
//
// cron.schedule callbacks were calling _mem(...) without awaiting it and
// without a catch. _mem rethrows so its finally-block log still runs, which
// means the returned promise rejects with nobody attached -- and Node 20
// terminates the process on an unhandled rejection by default. One failed
// odds pull therefore took the whole service down.
//
// WHAT THE OLD BEHAVIOUR BOUGHT, since this weakens it: a crash is
// impossible to ignore. Swapping it for a silent catch would trade a loud
// failure for an invisible one, which is worse. So this logs at
// console.error under a tag that exists nowhere else in the codebase --
// grep [cron-failed] -- and the job's own _mem END line still prints with
// its FAILED marker. The failure stays as visible as it was; only the
// process death goes away.
//
// Takes an already-started promise rather than a thunk: every call site
// here has one in hand, and wrapping the invocation instead would change
// when the job starts.
function _cronFire(label, p) {
  Promise.resolve(p).catch(e => {
    console.error('[cron-failed] ' + label + ': '
      + (e && e.message ? e.message : String(e)));
    if (e && e.stack) console.error(e.stack);
  });
}

// HEARTBEAT. Answers "what does the heap actually peak at in a normal
// hour" without waiting for a crash, and a steady climb across samples is
// what RETENTION looks like as opposed to one large transient. Every 60s;
// unref'd so it never holds the process open.
//
// CAVEAT: IT CANNOT SAMPLE DURING SYNCHRONOUS WORK. (2026-09-04) The
// interval only fires when the event loop is free, so any peak reached
// inside a blocking call -- JSON.parse of a large payload, gzipSync, a
// long synchronous loop -- is invisible to it. A quiet heartbeat does NOT
// rule out a peak; it rules out a peak the loop was idle enough to
// observe.
//
// Not hypothetical, and the number is the point: a peak sampler written
// this way reported 0.0MB for a region that actually reached 423.7MB,
// because every step in that region was synchronous. It found nothing and
// looked like good news.
//
// To measure a synchronous region, take explicit checkpoints between its
// steps instead. scripts/measure-odds-snapshot-cost.js was the template (removed
// 2026-09-17 with the Unabated fetch; `git show 4077069` has it).
let _memPeakRss = 0, _memPeakHeap = 0;
function _memSample() {
  const m = process.memoryUsage();
  if (m.rss > _memPeakRss) _memPeakRss = m.rss;
  if (m.heapUsed > _memPeakHeap) _memPeakHeap = m.heapUsed;
  console.log('[mem] rss ' + _mb(m.rss) + '  heap ' + _mb(m.heapUsed)
    + '/' + _mb(m.heapTotal) + '  ext ' + _mb(m.external)
    + '  peakRss ' + _mb(_memPeakRss) + '  peakHeap ' + _mb(_memPeakHeap));
}
function _startMemHeartbeat() {
  // SAMPLE IMMEDIATELY, THEN EVERY 60s. (2026-09-04) With interval-only
  // sampling the first line lands 60s after listen(), so a process killed
  // during boot emits at most one heartbeat and there is no reading of the
  // post-boot baseline to compare it against. The immediate sample IS that
  // baseline: it is taken after the synchronous pre-listen work (schema
  // open, migrations, boot smoke, route registration) and before any job
  // has run.
  _memSample();
  const t = setInterval(_memSample, 60000);
  if (t.unref) t.unref();
  return t;
}

// ---------------------------------------------------------------------
// _snapshotStep — run one job of the 6AM PT daily-snapshot chain and
// RECORD THAT IT RAN. (2026-09-12)
//
// WHY. The five snapshot jobs (FRV, catcher framing, team BsR, player
// BsR, player BsR trailing) each sat in a bare try/catch that only
// console.error'd. None wrote a cron_log row, and there was no
// `job_type` for any of them, so a missed day left NO RECORD AT ALL --
// the only evidence was an absent snapshot_date, which you have to go
// looking for to find.
//
// FOUNDING INSTANCE, 2026-09-03. All five snapshot tables are missing
// that date, and so is the 5:30 PT fg-woba job. It was not an OOM
// restart: 726 cron rows ran that day and there is no gap of 15 minutes
// or more anywhere in the 11:30-14:30 UTC stretch that brackets the 5:30
// and 6:00 PT slots -- the odds/lineups/weather loop ran straight
// through the window the snapshot chain should have fired in. The box
// was up; this chain specifically did not run or failed before writing.
// We found it a week later by diffing snapshot dates against a calendar
// while measuring something else. That is the ARI-roof-scraper shape
// the gate registry exists to prevent, and it applied to the inputs of a
// gated feature whose whole evaluation depends on an unbroken daily
// cadence.
//
// SEMANTICS. status 'success' or 'error', matching the existing
// lineups/scores/odds convention so `status != 'success'` keeps working
// as the health filter. games_updated carries the job's own `applied`
// count where it reports one. NEVER THROWS -- the callers' catch blocks
// stay as they are, and the chain stays non-fatal end to end. A logging
// failure must not be able to break the thing it is logging, so the
// write is itself wrapped.
//
// A job that returns {success:false} is logged as an ERROR even though
// it did not throw. Several of these return a soft failure object when
// the FanGraphs session cookie is missing, and a soft failure that
// writes no snapshot row is exactly the case this exists to catch.
async function _snapshotStep(jobType, fn) {
  const t0 = Date.now();
  let res, thrown = null;
  try {
    res = await fn();
  } catch (e) {
    thrown = e;
  }
  try {
    const okRun = !thrown && !(res && res.success === false);
    const applied = (res && typeof res.applied === 'number') ? res.applied : 0;
    let msg;
    if (thrown) msg = 'threw: ' + (thrown && thrown.message ? thrown.message : String(thrown));
    else if (res && res.success === false) msg = 'returned success:false: ' + (res.error || '(no error given)');
    else msg = 'applied ' + applied
      + (res && res.non_null_bsr_count != null ? ', non_null_bsr ' + res.non_null_bsr_count : '')
      + (res && res.verified_count != null ? ', verified ' + res.verified_count : '')
      + ' in ' + (Date.now() - t0) + 'ms';
    q.logCron.run(jobType, todayStr(), okRun ? 'success' : 'error', msg, applied);
  } catch (logErr) {
    console.warn('[' + jobType + '] cron_log write failed (non-fatal): '
      + (logErr && logErr.message));
  }
  if (thrown) throw thrown;      // preserve the caller's existing catch
  return res;
}

function startCronJobs() {
  _startMemHeartbeat();
  // All schedules below run in America/Los_Angeles. The cron hour is the
  // Pacific-time hour; node-cron handles DST transitions automatically.

  // --- Lineups: 8AM, 10AM, Noon-6PM hourly, 11PM PT (free RotoWire scrapes) ---
  //
  // These are all SAME-DAY pulls, and since 2026-08-26 each one appends to
  // lineup_captures. The grid already spans the whole confirmation window,
  // so the horizon analysis does not bucket by clock hour -- every capture
  // stores lead_minutes against first pitch, and a 3PM PT pull is a 1-hour
  // lead for a 7PM ET game and an 8-hour lead for a 10PM ET game. Lead is
  // the meaningful axis; the clock is not.
  //
  // 10AM added 2026-08-26 to close the one real hole: nothing ran between
  // 8AM and Noon PT, which is 11AM-3PM ET, and early-afternoon ET starts
  // have their first pitch inside it. Those games were the only ones with
  // no capture in the hours when their lineup actually firms up.
  [[8,'8AM'],[10,'10AM'],[12,'Noon'],[13,'1PM'],[14,'2PM'],[15,'3PM'],[16,'4PM'],[17,'5PM'],[18,'6PM']].forEach(([h,label]) => {
    cron.schedule('0 '+h+' * * *', () => {
      console.log('[cron] '+label+' PT lineup pull');
      _cronFire(label + ' PT lineup pull',
        _queued('lineup ' + label, () => runLineupJob(todayStr())));
    }, { timezone: 'America/Los_Angeles' });
  });
  cron.schedule('0 23 * * *', () => {
    console.log('[cron] 11PM PT lineup pull');
    _cronFire('11PM PT lineup pull', runLineupJob(todayStr()));
  }, { timezone: 'America/Los_Angeles' });

  // --- Odds: 4 pulls today (8AM, 11AM, 3PM, 5PM PT) ---
  // Tomorrow's odds pull is handled by the tomorrow-slate prefetch block below.
  [[8,'8AM'],[11,'11AM'],[15,'3PM'],[17,'5PM']].forEach(([h,label]) => {
    cron.schedule('0 '+h+' * * *', () => {
      console.log('[cron] '+label+' PT odds pull');
      _cronFire(label + ' PT odds pull',
        _queued('odds ' + label, () => runOddsJob(todayStr())));
    }, { timezone: 'America/Los_Angeles' });
  });

  // --- Per-game odds lock (#488): every minute, through the job queue ---
  // Not a fixed cron: each game's own scheduled_start_utc decides when it
  // locks (T-10, see runPerGameLockPass). The tick itself is one SELECT on
  // today's rows and queues a job only when a game is due; `pending` keeps
  // a queued or running pass from being queued again behind a long job.
  let _lockPending = false;
  const _lockTick = setInterval(() => {
    if (_lockPending) return;
    let due;
    try { due = dueGameLocks(); }
    catch (e) { console.warn('[per-game-lock] tick failed: ' + (e && e.message)); return; }
    if (!due.length) return;
    _lockPending = true;
    const p = _queued('per-game lock (' + due.map(d => d.game_id).join(', ') + ')',
      async () => { await refreshLockStarts(); return runPerGameLockPass(); });
    _cronFire('per-game lock', p);
    Promise.resolve(p).catch(() => {}).finally(() => { _lockPending = false; });
  }, 60000);
  if (_lockTick.unref) _lockTick.unref();

  // --- Scores: 4AM PT ---
  cron.schedule('0 4 * * *', () => {
    console.log('[cron] 4AM PT score pull');
    _cronFire('4AM PT score pull', _queued('score', () => runScoreJob(yesterdayStr())));
  }, { timezone: 'America/Los_Angeles' });

  // --- 4:30AM PT score catch-up (#505): the last 7 days' finished-but-
  // unscored games, and dates with no logged score run. Queued, so it waits
  // for the 4AM pull (and its retries) to finish. Score job only: no model,
  // odds, weather, lineup or signal work. See services/score-catchup.js.
  cron.schedule('30 4 * * *', () => {
    console.log('[cron] 4:30AM PT score catch-up');
    _cronFire('4:30AM PT score catch-up', _queued('score-catchup', () => runScoreCatchupJob()));
  }, { timezone: 'America/Los_Angeles' });

  // --- 5:30AM PT FG wOBA sync: projections + actuals with retry/backoff ---
  // Prior to 2026-08-01 there was NO automated FG wOBA sync — freshness
  // depended entirely on the owner clicking the bookmarklet or hitting
  // /jobs/refresh-fangraphs manually. When either failed silently (see
  // 2026-07-31 counter bug where "4/4 uploaded (4 err)" hid a full-
  // actuals failure) the model kept blending with stale actuals with
  // no downstream signal.
  //
  // Retry policy: 3 attempts, backoff 15/30/60 min. On attempt 1 if
  // ALL 4 actuals return an upstream-broken signal (HTTP 500 across
  // the whole class), abort further retries — the failure is at FG's
  // splits-leaders API (as of 2026-07-31/08-01) and hammering
  // Cloudflare with 3 retries won't help, but WILL burn the Member
  // session cookie's daily quota. Partial failures still get retried
  // (transient rate limits often clear inside an hour). Total wall
  // time cap: ~105 min including retries; last attempt completes
  // ~7:15 AM PT so the 6AM/7AM/7:30AM downstream chain sees whatever
  // did land.
  //
  // Freshness escalation in /health does the alarming — this cron
  // just tries to keep the data current and logs cleanly.
  cron.schedule('30 5 * * *', () => {
    console.log('[cron] 5:30AM PT FG wOBA sync');
    runFangraphsWobaSyncJob().catch(e => console.error('[cron-fg-woba] uncaught:', e && e.message));
  }, { timezone: 'America/Los_Angeles' });

  // --- 6AM PT roster refresh: pull active 26-man rosters from statsapi ---
  // Catches IL transitions and activations from the previous day. Runs before
  // the 7AM morning refresh so updated rosters are available when bullpen-
  // aware signals compute. Order on this date: roster → odds → weather →
  // lineups → rerun.
  cron.schedule('0 6 * * *', async () => {
    console.log('[cron] 6AM PT roster refresh');
    // Feature-gate health. Runs FIRST and unconditionally so a stale
    // gate announces itself every morning whether or not the rest of the
    // chain succeeds. This is the ARI-scraper lesson generalised: that
    // scraper hid for most of a season because nothing reported its own
    // silence, and a gate that quietly outlives its evaluation window is
    // the same failure with a different shape. Non-fatal by construction
    // — a registry problem must never abort the morning chain.
    try {
      const { logGateHealth } = require('./feature-gate-registry');
      logGateHealth(db);
    } catch (e) { console.warn('[gate-health] skipped (non-fatal): ' + (e && e.message)); }

    // Ingest freshness. Runs alongside the gate-health and settings-sync
    // checks and for the same reason: a pipeline that stops arriving is
    // invisible until someone happens to look at a MAX(date). On
    // 2026-08-23 that cost a day -- an analysis copy eighteen days stale
    // was mistaken for a production outage, and neither question had an
    // answer you could look up. This check answers both, because it is
    // the same question asked of whichever database it is pointed at.
    // Non-fatal by construction.
    try {
      const { logPipelineFreshness } = require('../utils/pipeline-freshness');
      logPipelineFreshness(db);
    } catch (e) { console.warn('[freshness] skipped (non-fatal): ' + (e && e.message)); }

    // getSettings() <-> settings-schema sync. Same slot and same reasoning
    // as the gate-health check above: a setting that is stored, UI-wired
    // and never read by getSettings is a control that does nothing, and it
    // has gone unnoticed twice (catcher framing, then the three
    // hand-conditional keys). Non-fatal by construction.
    // ML closing-line backfill. Moved here from GET /backtest on 2026-08-23 --
    // a read endpoint must not mutate. Non-fatal: a backfill failure must
    // never abort the morning chain.
    try { backfillMlClosingLines(); }
    catch (e) { console.warn('[closing-backfill] skipped (non-fatal): ' + (e && e.message)); }
    try {
      const { logSettingsSchemaSync } = require('../utils/settings-sync-check');
      const sc = require('./settings-schema');
      logSettingsSchemaSync(getSettings(), sc.SETTINGS_SCHEMA || sc.schema || sc);
    } catch (e) { console.warn('[settings-sync] skipped (non-fatal): ' + (e && e.message)); }
    try { await runRosterJob(); }
    catch(e) { console.error('[cron-roster] failed:', e && e.message); }
    // Season-cumulative roster (statsapi fullSeason) — backtest-only
    // resolver source. Runs after the active roster so a statsapi
    // hiccup on this call doesn't block tonight's live roster.
    try { await runSeasonRosterJob(); }
    catch(e) { console.error('[cron-roster-season] failed:', e && e.message); }
    // Refresh the trailing-3yr Fielding Run Value after rosters (daily is
    // ample — it's a multi-season aggregate that barely moves day to day).
    // Non-fatal: a Savant hiccup must not abort the morning chain.
    try { await _snapshotStep('fielding-frv', runFieldingFrvJob); }
    catch(e) { console.error('[cron-frv] failed:', e && e.message); }
    // Catcher framing (Savant leaderboard). SCHEDULED 2026-08-24 -- it never
    // was. The table was populated by hand and the last write was
    // 2026-06-03, so by the time the freshness check found it, every
    // framing value in the model was 82 days old, and CATCHER_FRAMING_MUTE
    // had been evaluated against an input that had not moved in eleven
    // weeks. This is a pricing-path input, which is precisely why it should
    // not depend on someone remembering.
    //
    // Placed immediately after the FRV job because they are the same shape:
    // a daily Savant leaderboard pull of a slow-moving, strongly-regressed
    // aggregate. Non-fatal, like everything else in this chain -- a Savant
    // hiccup must not abort the morning. The freshness check at the top of
    // this block is what now reports a run of failures, so a silent stall
    // cannot repeat.
    try { await _snapshotStep('catcher-framing', runCatcherFramingJob); }
    catch(e) { console.error('[cron-framing] failed:', e && e.message); }
    // Team baserunning (FG team-aggregated BsR). Daily snapshot for
    // forward-honest backtests; the live table is also used as the
    // current-state hindsight reference. Non-fatal: an FG hiccup must
    // not abort the morning chain.
    try { await _snapshotStep('team-baserunning', runBaserunningJob); }
    catch(e) { console.error('[cron-baserunning] failed:', e && e.message); }
    try { await _snapshotStep('player-baserunning', runPlayerBaserunningJob); }
    catch(e) { console.error('[cron-player-baserunning] failed:', e && e.message); }
    try { await _snapshotStep('player-baserunning-trailing', runPlayerBaserunningTrailingJob); }
    catch(e) { console.error('[cron-player-baserunning-trailing] failed:', e && e.message); }
  }, { timezone: 'America/Los_Angeles' });

  // --- 7AM PT morning refresh: odds -> weather -> lineups -> rerun all games ---
  // Sequential so we don't thrash SQLite or hit rate limits. Catches each step
  // individually so a single failure doesn't abort the rest of the chain.
  cron.schedule('0 7 * * *', async () => {
    const d = todayStr();
    console.log('[cron] 7AM PT morning refresh for ' + d);
    // ORDER: lineups -> weather -> odds. (2026-09-21)
    //
    // This chain used to run odds -> weather -> lineups, which fetched
    // weather and then re-pulled lineups on top of it. Before #426 that
    // discarded the weather outright (the lineup job deleted and
    // re-inserted the row); it no longer does, but the order is still
    // wrong for a reason that survives that fix:
    //
    //   runWeatherJob iterates q.getGamesByDate.all(date) -- it can
    //   only fetch for rows that already exist. The lineup job is what
    //   CREATES the slate, via its statsapi bootstrap. Running weather
    //   first therefore fetches for whatever slate was already there
    //   and silently misses every game this pass is about to add -- on
    //   a fresh date, all of them. That is the load-bearing half.
    //
    //   Odds last is weaker and is consistency, not a proven data
    //   dependency: runOddsJob does NOT iterate the slate. It walks the
    //   odds feed ("oddsRaw is authoritative for which games exist")
    //   and resolves each game with q.getGameById, so it attaches to
    //   rows rather than enumerating them. Placing it after the slate
    //   is settled still avoids a lookup miss on a game the bootstrap
    //   is about to add.
    //
    // This is the same order runMorningCaptureJob uses (~line 6464) and
    // the one its own comment documents. Pinned by
    // scripts/test-cron-chain-order.js so the next chain cannot be
    // pasted in the old order.
    try { await runLineupJob(d); }
    catch(e) { console.error('[cron-refresh] lineups failed:', e && e.message); }
    try { await runWeatherJob(d); }
    catch(e) { console.error('[cron-refresh] weather failed:', e && e.message); }
    try { await runOddsJob(d); }
    catch(e) { console.error('[cron-refresh] odds failed:', e && e.message); }
    // Final rerun of every game on the slate (mirrors POST /games/:date/rerun).
    try {
      const games = q.getGamesByDate.all(d);
      const wobaIdx = getWobaIndex();
      const settings = getSettings();
      let n = 0;
      for (const g of games) {
        try { processGameSignals(g, wobaIdx, settings); n++; }
        catch(e) { console.error('[cron-refresh] rerun skip '+g.game_id+':', e && e.message); }
      }
      console.log('[cron-refresh] complete — reran ' + n + ' of ' + games.length + ' games');
    } catch(e) { console.error('[cron-refresh] rerun loop failed:', e && e.message); }
  }, { timezone: 'America/Los_Angeles' });

  // --- 7:30AM PT morning empirical-spread capture for D+1 ---
  // Fresh projected-lineup capture, parallel ROI track to the existing
  // gametime track. User bets D+1 games 7-10am PT, game-by-game as
  // lines firm; this captures the FIRST-eligible empirical signal per
  // game so the realized CLV vs gametime can be measured later.
  //
  // The chain inside runMorningCaptureJob is lineups → weather → odds
  // → morning-capture, all targeting tomorrowStr(). Each step is
  // non-fatal individually; the morning capture proper still runs even
  // if (e.g.) weather hiccups. Idempotent: re-invoking the same day
  // leaves morning_capture_state.opened_at unchanged and the existing
  // locked rows untouched.
  cron.schedule('30 7 * * *', async () => {
    const d = tomorrowStr();
    console.log('[cron] 7:30AM PT morning empirical-spread capture for ' + d);
    try { await runMorningCaptureJob(d); }
    catch (e) { console.error('[cron-morning-capture] failed:', e && e.message); }
  }, { timezone: 'America/Los_Angeles' });

  // --- 8PM PT tomorrow-slate prefetch ---
  // Pulls odds, weather, and lineups (if available) for tomorrow's date so the
  // UI has fresh data the moment the user switches to tomorrow. Tomorrow's
  // confirmed lineups usually aren't published yet at this hour, but the
  // statsapi schedule bootstrap inside runLineupJob captures schedule + SPs.
  // Open-Meteo serves forecasts 7+ days out. Most books post next-day odds
  // around 6-8PM ET (3-5PM PT), so 8PM PT typically sees full coverage.
  cron.schedule('0 20 * * *', async () => {
    const d = tomorrowStr();
    console.log('[cron] 8PM PT tomorrow-slate prefetch for ' + d);
    // Run sequentially, not in parallel — keeps logs readable and avoids
    // rate-limit collisions across odds/weather/lineup providers.
    try {
      // skipChainedMorningCapture: this block ALREADY runs weather and
      // lineups for the same date, and the 7:30AM PT cron calls
      // runMorningCaptureJob(tomorrow) directly. Letting runOddsJob chain
      // it here made the slot run odds x2, weather x2 and lineups x2 in one
      // tick -- the second odds pass is what carried the peak from ~400MB
      // to 485MB. The capture itself is not skipped, only its duplicate
      // invocation from this context.
      // ORDER: lineups -> weather -> odds, same reasoning as the 7AM
      // chain above -- runWeatherJob iterates q.getGamesByDate.all(date)
      // and the lineup job is what creates that row set. For a TOMORROW
      // slate this is the sharper case:
      // on the 8PM pass the date is frequently not bootstrapped at all
      // yet, so the old order ran weather and odds against an empty
      // slate and only the next pass picked the games up.
      const lineupR  = await runLineupJob(d);
      const weatherR = await runWeatherJob(d);
      const oddsR    = await runOddsJob(d, { skipChainedMorningCapture: true });
      console.log('[cron-prefetch] ' + d
        + ': odds updated ' + ((oddsR && oddsR.updated) || 0)
        + ', weather updated ' + ((weatherR && weatherR.updated) || 0)
        + ', lineups ' + ((lineupR && lineupR.gamesUpdated) || 0));
    } catch (e) {
      console.error('[cron-prefetch] failed:', e && e.message);
    }
  }, { timezone: 'America/Los_Angeles' });

  // --- 11PM PT tomorrow-slate refresh ---
  // Second pass to catch books that posted lines after the 8PM run. Skips
  // the lineup pull — RotoWire rarely has new info between 8PM and 11PM PT
  // and the statsapi schedule was already bootstrapped at 8PM.
  cron.schedule('0 23 * * *', async () => {
    const d = tomorrowStr();
    console.log('[cron] 11PM PT tomorrow-slate refresh for ' + d);
    try {
      // skipChainedMorningCapture: same reasoning as the 8PM block above.
      // This slot also collides with the 11PM PT lineup pull, which fires
      // from its own cron at the same minute, so it is the worst place to
      // be running a second odds pass.
      //
      // ORDER: weather -> odds. This block deliberately runs NO lineup
      // pull (see the comment above the cron: RotoWire rarely has new
      // info between 8PM and 11PM and the 8PM pass already bootstrapped
      // the schedule), so the lineups-first defect does not apply here.
      // The two are reordered only to keep the relative order the same
      // as every other chain -- neither reads the other's output, so
      // this is consistency, not a behaviour change. The 11PM lineup
      // pull that collides here is runLineupJob(todayStr()), a
      // DIFFERENT date from this block's tomorrowStr(), so it cannot
      // touch these rows.
      const weatherR = await runWeatherJob(d);
      const oddsR    = await runOddsJob(d, { skipChainedMorningCapture: true });
      console.log('[cron-prefetch-refresh] ' + d
        + ': odds updated ' + ((oddsR && oddsR.updated) || 0)
        + ', weather updated ' + ((weatherR && weatherR.updated) || 0));
    } catch (e) {
      console.error('[cron-prefetch-refresh] failed:', e && e.message);
    }
  }, { timezone: 'America/Los_Angeles' });

  // --- Weekly shadow-audit sweep (fix/woba-ingest-dedup, 2026-07-24) ---
  // Runs tmp/audit-mesa-class-shadows.js against the live woba_data to
  // surface new shadow candidates — same-normalized-name pairs where
  // one entry has a real-player sample (>=20 PA) and the other is a
  // low-sample no-suffix bare row that would preempt at fuzzyLookup
  // Stage 2. Since routes/api.js ingestWobaCSV now drops bare rows for
  // team-tagged players, most shadows are prevented at ingest; this
  // audit catches the residual class of cross-Steamer-row collisions
  // (like Victor Mesa VVM MIA vs Victor Mesa Jr. TB) that dedup can't
  // resolve on its own.
  //
  // Fires 9AM PT Mondays — after the 6AM roster refresh, so the audit
  // reads current active-roster context. Writes findings to console
  // (visible in cron_log). Any flagged candidate needs manual review
  // and, if confirmed, an entry added to SHADOW_EXCLUSIONS in
  // routes/api.js.
  //
  // Fire-and-forget spawn — a script hiccup must not interfere with
  // the pricing crons.
  // --- Park factors: 5AM PT on the 1st of the month ---
  // MONTHLY, deliberately. Savant's index_runs is a regressed three-season
  // aggregate; it barely moves. The previous table went 127 days without a
  // refresh and nobody could tell, which is the problem this schedule and
  // the park_factors freshness entry (warn 35d) solve together -- the cron
  // does the work, the check notices when the cron does not.
  //
  // ON THE SERVER, not a laptop: Savant and FanGraphs are both behind a
  // Cloudflare interactive challenge from some networks (cf-mitigated:
  // challenge on this repo's dev machine) while Render is not.
  // --- 3AM PT: finish the first-pitch backfill, a batch at a time ---
  // Self-terminating: the job selects only rows still missing an anchor,
  // so once prod is caught up this is a COUNT and a log line. It stays
  // scheduled rather than being deleted because rows keep arriving, and a
  // job that quietly does nothing is cheaper than remembering to re-run
  // one by hand.
  cron.schedule('0 3 * * *', async () => {
    try { await runFirstPitchBackfillJob({ limit: 600 }); }
    catch (e) { console.error('[cron-first-pitch-backfill] failed:', e && e.message); }
  }, { timezone: 'America/Los_Angeles' });

  cron.schedule('0 5 1 * *', async () => {
    console.log('[cron] monthly park-factor refresh');
    try { await runParkFactorsJob(); }
    catch (e) { console.error('[cron-park-factors] failed:', e && e.message); }
  }, { timezone: 'America/Los_Angeles' });

  cron.schedule('0 9 * * 1', () => {
    console.log('[cron] Mon 9AM PT shadow-audit sweep');
    try {
      const { spawn } = require('child_process');
      const path = require('path');
      const proc = spawn(process.execPath, [path.join(__dirname, '..', 'tmp', 'audit-mesa-class-shadows.js')], {
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let out = '', err = '';
      proc.stdout.on('data', d => out += d);
      proc.stderr.on('data', d => err += d);
      proc.on('close', code => {
        console.log('[shadow-audit] exit=' + code);
        // Print the audit output line-by-line so it flows through the
        // normal console log stream (cron_log picks it up).
        for (const line of out.split(/\r?\n/)) if (line) console.log('[shadow-audit] ' + line);
        if (err) for (const line of err.split(/\r?\n/)) if (line) console.warn('[shadow-audit-stderr] ' + line);
      });
      proc.on('error', e => console.error('[shadow-audit] spawn failed:', e && e.message));
    } catch (e) {
      console.error('[shadow-audit] scheduling failed:', e && e.message);
    }
  }, { timezone: 'America/Los_Angeles' });

  console.log('[cron] Scheduled in America/Los_Angeles: lineups 8A + hourly 12-6P + 11P, odds 8A/11A/3P/5P, scores 4A, roster 6A, morning refresh 7A, morning empirical-spread capture 7:30A, tomorrow-slate prefetch 8P + refresh 11P, weekly shadow-audit Mon 9A');
}

function gameHasStarted(gameRow, gameDate) {
  // PRECEDENCE ADDED 2026-08-22. Prefer the real first-pitch timestamp;
  // fall back to the legacy display-string parse only when it is absent.
  //
  // The fallback below parses game_log.game_time ("2:10 PM ET"), which is
  // a DISPLAY STRING carrying the SCHEDULED time. It does not move when a
  // game is delayed, so a rain-delayed game reads as "started" while the
  // market is legitimately still pre-game, and a game that starts early
  // reads as "not started" while the market is already live. The latter
  // is the direction that costs money: 279 signals over 28 dates were
  // priced against live in-game markets, 100% of them after real first
  // pitch (docs/corrupt-line-source-trace-2026-08-22.md).
  //
  // first_pitch_utc / game_status / scheduled_start_utc come from statsapi
  // via services/first-pitch.js. hasStarted() returns null when it cannot
  // tell, and null is NOT treated as "not started" -- an unknown start is
  // exactly when a price is most suspect, so we fall through to the
  // legacy parse rather than returning false outright.
  try {
    const { hasStarted } = require('./first-pitch');
    const authoritative = hasStarted(gameRow, new Date().toISOString(), 0);
    if (authoritative !== null) return authoritative;
  } catch (e) { /* fall through to the legacy parse */ }

  // Returns true if game start time has passed (game is live or finished).
  // Only games on TODAY's date (Pacific) can have started. game_time is
  // stored in ET (scraper.fmtET, RotoWire's .lineup__time text); subtract
  // 3 hours before comparing against PT wall-clock.
  const today = new Date().toLocaleDateString('en-CA',{timeZone:'America/Los_Angeles'});
  if (!gameRow || !gameRow.game_time) return false;
  if (gameDate && gameDate !== today) return false; // future/past dates never "in progress"
  const tm = gameRow.game_time.match(/(\d+):(\d+)\s*(AM|PM)/i);
  if (!tm) return false;
  let h=parseInt(tm[1]),mn=parseInt(tm[2]),ap=tm[3].toUpperCase();
  if(ap==='PM'&&h!==12)h+=12; if(ap==='AM'&&h===12)h=0;
  let gameMinsPT = h*60+mn - 3*60;
  if (gameMinsPT < 0) gameMinsPT += 24*60;
  const nowPT=new Date(new Date().toLocaleString('en-US',{timeZone:'America/Los_Angeles'}));
  const minsToGame=gameMinsPT-(nowPT.getHours()*60+nowPT.getMinutes());
  return minsToGame < -5; // started more than 5 min ago
}

// Plausibility band for market_total. Source-agnostic gate applied
// inside processOddsArray before haveTot is computed — a feed-emitted
// total outside this band is treated as missing rather than written
// straight to game_log. Mirrors what checkOddsSanity (line ~232) does
// for the ML side: refuse to display / bet against a value the data
// itself says is wrong.
//
// Real MLB totals run ~6.5–12.5 (Kalshi's strike ladder is 2.5–12.5
// but the traded band is tighter). 6.0/14.5 is intentionally
// conservative — rejects clear garbage (4.5, 2.5, 20) without ever
// rejecting a legitimate line. The 2026-05-26 MIA@TOR incident
// (market_total=4.5 with -563/+457 prices from the Unabated/OddsAPI
// feed) motivated this; the gate would have nulled the bad row and
// the existing "no sane totals" flag string would have surfaced it.
const TOTAL_MIN_PLAUSIBLE = 6.0;
const TOTAL_MAX_PLAUSIBLE = 14.5;

// Pure post-fetch processing: dedup -> per-game flag build + UPDATE +
// processGameSignals. Extracted from runOddsJob so the snapshot-replay
// endpoint (POST /api/replay/odds) can re-run the same logic against a
// captured upstream payload without hitting Unabated.
function processOddsArray(dateStr, oddsRaw, settings, opts) {
  if (!Array.isArray(oddsRaw)) oddsRaw = [];
  // DH-flag map from runOddsJob's write-blocks. Keyed by game_id →
  // reason string(s) stamped when a source's ticker start-time didn't
  // match statsapi's game_time. Stapled into odds_flag_reason below so
  // signalsForGame's suppression regex catches DH-crossed games.
  const dhFlagByGid = (opts && opts.dhFlagByGid) || {};
  // Deduplicate by game_id — keep first occurrence (Kalshi lines take priority)
  const seen = new Set();
  const odds = oddsRaw.filter(o => { if(seen.has(o.game_id)) return false; seen.add(o.game_id); return true; });
  if(oddsRaw.length !== odds.length) console.log('[odds] Deduped '+oddsRaw.length+' -> '+odds.length+' results');
  const wobaIdx = getWobaIndex();
  let updated = 0;
  // Label-only UPDATE for locked games. COALESCE preserves source
  // labels when the current pass's oddsRaw doesn't carry them, which
  // is the common case on a locked row: Kalshi and Poly overrides
  // both short-circuit on `existing.odds_locked_at`, so o.ml_source /
  // o.total_source stay NULL. Pre-fix (2026-07-22) this used direct
  // writes, wiping the previously-good 'kalshi'/'polymarket' labels
  // and leaving locked rows with valid frozen prices but NULL sources
  // (bal-bos-g2, min-cle 2026-07-22 UI regression). odds_flagged /
  // odds_flag_reason stay direct-write — they're recomputed every
  // pass and are meant to reflect this pass's state.
  // xcheck_ml_source / xcheck_total_source are no longer written by anything
  // (the Unabated merge was their only writer, removed 2026-09-17). The
  // columns stay, holding what was captured before that date.
  const refreshLockedLabels = db.prepare(`UPDATE game_log SET
    ml_source=COALESCE(?, ml_source),
    total_source=COALESCE(?, total_source),
    odds_flagged=?, odds_flag_reason=?,
    updated_at=datetime('now')
    WHERE game_date=? AND game_id=?`);

  for (const o of odds) {
    console.log('[odds-xcheck] ' + o.game_id + ': primary=' + o.market_away_ml + '/' + o.market_home_ml + '(' + o.ml_source + ')' + ' poly=' + (o.poly_away_ml == null ? '-' : o.poly_away_ml + '/' + o.poly_home_ml));
    const existing = q.getGameById.get(dateStr, o.game_id);

    // Effective values: fall back to existing DB values when this pass
    // has NULL. Symmetric with the COALESCE preservation in the UPDATEs
    // below — without this fallback, haveMarket / haveTot would flag
    // "no sane odds" or "no primary totals" on a game where the DB has
    // valid stale-but-usable data and this pass had no fresh coverage
    // (bal-bos-g2 / min-cle 2026-07-22 UI regression, where refreshLocked
    // Labels ALSO wiped ml_source, compounding the misdisplay).
    const _effAwayMl = o.market_away_ml != null ? o.market_away_ml : (existing && existing.market_away_ml);
    const _effHomeMl = o.market_home_ml != null ? o.market_home_ml : (existing && existing.market_home_ml);
    const _effTotal  = o.market_total  != null ? o.market_total  : (existing && existing.market_total);
    const _effOverP  = o.over_price    != null ? o.over_price    : (existing && existing.over_price);
    const _effUnderP = o.under_price   != null ? o.under_price   : (existing && existing.under_price);

    const haveMarket = _effAwayMl != null && _effHomeMl != null;
    // CROSS-CHECK BOOK: the direct Polymarket quote. (2026-09-17)
    //
    // This keyed off xcheck_ml_source, which only the Unabated merge wrote.
    // With that fetch gone the label is null on every row, so keying on it
    // would mark EVERY game single-source and skip checkBookDivergence
    // entirely -- the guard would go dark without a line of it changing.
    // Poly was already the xcheck book on 322 of 332 Kalshi-primary rows
    // (97.0%, 30 days to 2026-09-06). A Poly-primary row has no second
    // book, which is what single-source means.
    const _xSrc = o.poly_away_ml != null && o.poly_home_ml != null ? 'polymarket' : null;
    const singleSource = haveMarket && (!_xSrc || _xSrc === o.ml_source);
    // A CROSS-CHECK NEEDS TWO DISTINCT VENUES. (2026-10-02, #484)
    //
    // singleSource above compares the second venue with THIS PASS's
    // ml_source, which is null whenever no override priced the row this
    // pass -- and 'polymarket' !== null then reads as two venues. That is
    // how 114 locked Polymarket-priced games (2026-08-04..09-16) were stored
    // as cross-checked against Polymarket. _mlXc is the corrected answer
    // (utils/price-source.js): distinct, known venues, both priced this pass.
    //
    // singleSource STILL decides whether the comparison below runs, unchanged:
    // its "disagree on favorite" result suppresses ML signals (processGame
    // Signals), so narrowing it could unsuppress one. _mlXc only adds the
    // single-source text where the comparison was not a real two-venue one,
    // and is stored for display. Neither blocks anything.
    const _mlXc = mlCrossCheck({
      haveMarket,
      primarySource: o.ml_source || (existing && existing.ml_source) || null,
      primaryAway: o.market_away_ml, primaryHome: o.market_home_ml,
      xcheckSource: _xSrc, xcheckAway: o.poly_away_ml, xcheckHome: o.poly_home_ml,
    });
    const reasons = [];
    // DH-crossed writes rejected upstream get stamped FIRST so they
    // surface even when the row also has other reasons (or when the
    // fresh pass had no market at all because both sources were
    // rejected). This is the marker signalsForGame's suppression
    // regex matches on.
    if (dhFlagByGid[o.game_id]) {
      reasons.push(dhFlagByGid[o.game_id]);
    }
    if (!haveMarket) {
      reasons.push('no sane odds');
    } else if (singleSource) {
      reasons.push('single-source, no cross-check available');
    } else {
      const sanityReason = checkOddsSanity(o.market_away_ml, o.market_home_ml);
      // Second opinion is the direct Poly quote only. The xcheck fallback
      // (2026-09-06) was for passes where the Poly fetch failed while
      // Unabated still ran; with the fetch deleted it could never be
      // non-null, so a row Poly did not quote is single-source above and
      // never reaches here.
      const divergenceReason = checkBookDivergence(
        o.market_away_ml, o.market_home_ml,
        o.poly_away_ml, o.poly_home_ml, _xSrc
      );
      if (_mlXc.status !== 'cross-checked') reasons.push('single-source, no cross-check available');
      if (sanityReason) reasons.push(sanityReason);
      if (divergenceReason) reasons.push(divergenceReason);
    }

    // Totals plausibility gate. Refuse to surface an implausible
    // market_total (and the prices reported alongside it) — null both
    // sides so the existing "no sane totals" flag fires through the
    // unchanged haveTot path below.
    // Source-agnostic: this catches a bad value regardless of which
    // book the feed sourced it from.
    if (o.market_total != null
        && (o.market_total < TOTAL_MIN_PLAUSIBLE || o.market_total > TOTAL_MAX_PLAUSIBLE)) {
      console.warn('[odds] rejecting implausible total for ' + o.game_id
        + ': ' + o.market_total + ' (outside ['
        + TOTAL_MIN_PLAUSIBLE + ', ' + TOTAL_MAX_PLAUSIBLE + ']) — treating as missing');
      o.market_total = null;
      o.over_price = null;
      o.under_price = null;
    }

    // Same effective-value logic as haveMarket above — check the fresh
    // pass first, fall back to the preserved DB value when this pass is
    // NULL. Note: plausibility guard above already nulled o.market_total
    // if it fell outside plausible bounds, so those get recomputed
    // strictly against fresh (a preserved-but-implausible value is not
    // possible since a prior successful pass would have gated the same).
    const _effTotalPost  = o.market_total  != null ? o.market_total  : (existing && existing.market_total);
    const _effOverPost   = o.over_price    != null ? o.over_price    : (existing && existing.over_price);
    const _effUnderPost  = o.under_price   != null ? o.under_price   : (existing && existing.under_price);
    const haveTot = _effTotalPost != null && _effOverPost != null && _effUnderPost != null;
    // TOTALS CROSS-CHECK BOOK: the direct Polymarket total. (2026-09-17)
    //
    // Was xcheck_total, a SPORTSBOOK (fanduel / betmgm) that only the
    // Unabated merge delivered. With the fetch deleted it is null on every
    // row, which would have marked every priced total single-source and
    // skipped the comparison below entirely. Poly is a prediction market,
    // not the same book, so the comparison it feeds stays OBSERVATION ONLY
    // (arm=poly, NOFLAG) exactly as #367 shipped it. The flagging arm
    // (arm=xcheck) had no book left and is gone. Promoting the Poly arm to
    // a flag would be a new rule on a different book, and is not done here.
    // A Poly-priced total has no second book.
    const havePolyTot = o.poly_total != null && o.poly_over_price != null && o.poly_under_price != null
      && o.total_source !== 'polymarket';
    if (!haveTot) {
      reasons.push('no sane totals: no source provided matching-line O/U');
    } else if (!havePolyTot) {
      reasons.push('single-source total, no cross-check available');
    } else {
      // NULL-ARITHMETIC BUG, FIXED 2026-09-06.
      //
      // haveTot is computed from _effTotalPost, which falls back to the
      // PRESERVED DB value when this pass returned no primary total. The
      // Δp arithmetic and the flag text then used o.market_total /
      // o.over_price / o.under_price -- THIS pass's values, which are null
      // in exactly that case.
      //
      // impP(null) is not NaN. JavaScript coerces null to 0, so
      // 100/(null+100) === 1. Δp was therefore computed against a
      // probability of 1.0, always exceeded the 0.08 bar, and always
      // flagged. Every stored Δp clustered at 1.372-1.487 for this reason.
      //
      // Measured over the 30 days to 2026-09-06: 305 stored "totals
      // divergence" flags, 305 of them of the form primary=null@null/null,
      // 0 genuine. Replaying the rule on final stored values across 422
      // rows that hold BOTH a primary and an xcheck total: 0 fires. The
      // flag was ~100% noise.
      //
      // The fix is to use the same effective values the gate used. Genuine
      // fires DO exist -- one was observed on the SF@NYM card on 2026-09-04
      // (kalshi=7.5@-132/-489 vs fanduel=8@-106/-114, Δp=0.358) -- but the
      // stored column is last-write-wins, so a later spurious pass
      // overwrote it. That is why the rate is logged (2) rather than read
      // back off the column.
      const RUNS_TO_PROB = 0.12;
      const impP = x => x < 0 ? Math.abs(x)/(Math.abs(x)+100) : 100/(x+100);
      const _passIso = nowPtIso();

      // One rule function. It had two callers while the xcheck arm existed;
      // it keeps its shape so the effective-value fix above stays asserted.
      const divergence = (pTot, pOver, pUnder, bTot, bOver, bUnder) => {
        if (pTot == null || pOver == null || pUnder == null) return null;
        if (bTot == null || bOver == null || bUnder == null) return null;
        const ld = pTot - bTot;
        const dO = Math.abs(impP(pOver)  - (impP(bOver)  - ld * RUNS_TO_PROB));
        const dU = Math.abs(impP(pUnder) - (impP(bUnder) + ld * RUNS_TO_PROB));
        return { d: Math.max(dO, dU), sameLine: pTot === bTot };
      };

      // Observation only, no flag written. Primary total vs the direct
      // Polymarket total on the EFFECTIVE values. The flagging arm against
      // the xcheck sportsbook was removed with the Unabated fetch
      // (2026-09-17) -- there is no sportsbook left to compare against.
      // THE LOG KEEPS THE RATE; nothing is stored.
      const b = divergence(_effTotalPost, _effOverPost, _effUnderPost,
                           o.poly_total, o.poly_over_price, o.poly_under_price);
      if (b && b.d > 0.08) {
        console.log('[tot-divergence] arm=poly    ' + dateStr + '/' + o.game_id
          + '  pass=' + _passIso
          + '  primary=' + (o.total_source || 'primary') + ':'
          + _effTotalPost + '@' + _effOverPost + '/' + _effUnderPost
          + '  book=polymarket:' + o.poly_total + '@' + o.poly_over_price + '/' + o.poly_under_price
          + '  dp=' + b.d.toFixed(3)
          + '  kind=' + (b.sameLine ? 'juice' : 'line')
          + '  NOFLAG');
      }
    }
    const oddsReason = reasons.length ? reasons.join(' | ') : null;
    const oddsFlagged = oddsReason ? 1 : 0;
    if (oddsReason) console.warn('[odds-sanity] ' + dateStr + '/' + o.game_id + ': ' + oddsReason);

    if (existing && existing.odds_locked_at) {
      refreshLockedLabels.run(
        o.ml_source || null,
        o.total_source || null,
        oddsFlagged, oddsReason,
        dateStr, o.game_id
      );
      console.log('[odds] Locked '+o.game_id+': refreshed source labels (prices frozen)');
      continue;
    }
    if (existing && gameHasStarted(existing, dateStr)) {
      // Second lock site — the catch-up path for a game that started
      // without the T-10 lock firing. Freezes the spread-cell axis in
      // the same UPDATE for the same reason as the T-10 site above; a
      // lock that skipped the stamp would leave the cell live after
      // first pitch, which is the defect in the other direction.
      //
      // THE STORED ROW, NOT THIS PASS'S ODDS (lock-correctness, 2026-10-26,
      // #525). This site used to write closes from `o`, the odds just
      // fetched, which for a game already under way are in-game prices:
      // 21 graded regular-season logged bets, e.g. 8/26 tb-det ML closed at
      // +268 against a stored pre-start -122. It now locks through
      // lockGameOdds like the other two sites. The stored row has been
      // frozen since its last odds write, because the price UPDATE below never
      // runs on a started game. If that write (odds_quality_at) came after
      // first pitch, the row may hold an in-game price too, so the lock
      // writes no closing line, only a withheld_closing_line audit.
      // First pitch is first_pitch_utc when known, else the later of
      // scheduled_start_utc and game_time (never the earlier of two
      // disagreeing times; see the per-game lock pass).
      const _vs = _oddsWriteVsStart(dateStr, existing);
      const _fpMs = _vs.startMs;
      const _writtenAfterStart = _vs.afterStart;
      lockGameOdds(dateStr, o.game_id, 'started-game catch-up', 'odds-job started-game lock (stored row)',
        _writtenAfterStart ? { withholdCloses: 'the stored row\'s last odds write (' + existing.odds_quality_at
          + ' UTC) came after first pitch (' + new Date(_fpMs).toISOString() + '); no closing line set' } : null);
      console.log('[odds] Skipping started game: '+o.game_id+' (locked from the stored row'
        + (_writtenAfterStart ? ', closes withheld: last odds write after first pitch' : '') + ')');
      refreshLockedLabels.run(
        o.ml_source || null,
        o.total_source || null,
        oddsFlagged, oddsReason,
        dateStr, o.game_id
      );
      continue;
    }
    // Runline ingest: write market_*_spread, *_spread_price,
    // *_spread_quality, market_spread_src in the same odds-write
    // transaction. Quality flips to 'fresh' on a non-null write and falls
    // back to null otherwise, so a miss is visible. The 0→null cleanup
    // mirrors the lineup-job pattern for ML — an American-odds value of 0
    // doesn't exist; treat as null.
    //
    // THE VALUES ARE NOW COALESCE'D (2026-09-17), like market_*_ml. The
    // source moved from the Unabated merge to Kalshi's spread ladder, and
    // getKalshiMlbSpreads drops a game 15 minutes before first pitch
    // (GAME_START_BUFFER_MIN) while the odds lock fires at T-10. A pass in
    // that 5-minute window would otherwise NULL a good runline right
    // before processGameSignals snapshots it as the companion spread --
    // the pit-nyy-g2 shape, on a different column. Quality still drops to
    // null on such a pass, so the staleness stays visible.
    const _awaySpread       = o.market_away_spread != null ? o.market_away_spread : null;
    const _homeSpread       = o.market_home_spread != null ? o.market_home_spread : null;
    const _awaySpreadPrice  = (o.market_away_spread_price != null && o.market_away_spread_price !== 0) ? o.market_away_spread_price : null;
    const _homeSpreadPrice  = (o.market_home_spread_price != null && o.market_home_spread_price !== 0) ? o.market_home_spread_price : null;
    const _awaySpreadQual   = (_awaySpread != null && _awaySpreadPrice != null) ? 'fresh' : null;
    const _homeSpreadQual   = (_homeSpread != null && _homeSpreadPrice != null) ? 'fresh' : null;
    // Main UPDATE for unlocked rows. COALESCE the betting-path
    // market fields (market_*_ml, market_total, over_price, under_price)
    // and total_source so an intermittent-coverage cron doesn't wipe
    // a previously-valid value.
    //
    // Post-demote-completion (PR #185, 2026-07-22), oddsRaw is seeded
    // from the schedule with market_*_ml = NULL, then Kalshi and Poly
    // overrides fill in what they cover. If a game had Kalshi coverage
    // at 4 PM (writing 153/-182) but not at 5 PM, the pre-fix direct
    // write here wiped 153/-182 to NULL — and if the lock fired next,
    // the NULL got frozen in (pit-nyy-g2 2026-07-22 case).
    //
    // COALESCE(?, market_away_ml) keeps the last-good value when the
    // current pass has no coverage. Downstream odds_quality still
    // tracks freshness independently (currently always 'fresh' on any
    // UPDATE — worth revisiting to age-out stale values, but that's
    // a separate PR — see docs/stale-market-freshness.md).
    //
    // ml_source is already COALESCE'd. total_source moved from direct
    // write to COALESCE for symmetry with the label preservation on
    // refreshLockedLabels above.
    //
    // odds_flagged / odds_flag_reason stay direct-write — they're
    // recomputed every pass.
    db.prepare(`UPDATE game_log SET
      market_away_ml=COALESCE(?, market_away_ml),
      market_home_ml=COALESCE(?, market_home_ml),
      market_total=COALESCE(?, market_total),
      over_price=COALESCE(?, over_price),
      under_price=COALESCE(?, under_price),
      total_source=COALESCE(?, total_source),
      kalshi_implied_total=COALESCE(?, kalshi_implied_total),
      kalshi_anchor_total=COALESCE(?, kalshi_anchor_total),
      ml_source=COALESCE(?, ml_source),
      market_away_spread=COALESCE(?, market_away_spread),
      market_home_spread=COALESCE(?, market_home_spread),
      market_away_spread_price=COALESCE(?, market_away_spread_price),
      market_home_spread_price=COALESCE(?, market_home_spread_price),
      market_away_spread_quality=?, market_home_spread_quality=?,
      market_spread_src=COALESCE(?, market_spread_src),
      odds_flagged=?, odds_flag_reason=?,
      odds_quality='fresh', odds_quality_at=datetime('now'),
      updated_at=datetime('now')
      WHERE game_date=? AND game_id=?`)
      .run(o.market_away_ml, o.market_home_ml,
           o.market_total, o.over_price, o.under_price, o.total_source || null,
           o.kalshi_implied_total != null ? o.kalshi_implied_total : null,
           o.kalshi_anchor_total != null ? o.kalshi_anchor_total : null,
           o.ml_source || null,
           _awaySpread, _homeSpread,
           _awaySpreadPrice, _homeSpreadPrice,
           _awaySpreadQual, _homeSpreadQual,
           o.market_spread_src || null,
           oddsFlagged, oddsReason,
           dateStr, o.game_id);
    // This pass's cross-check, for the signals created from this price.
    // Unlocked passes only: a locked row keeps the status it was priced
    // under (locked passes read no second venue at all).
    q.setMlCrossCheck.run(_mlXc.status, _mlXc.xcheck_source, dateStr, o.game_id);
    const gameRow = q.getGameById.get(dateStr, o.game_id);
    if (gameRow) { processGameSignals(gameRow, wobaIdx, settings); updated++; }
  }
  return { updated, source: odds.length ? (odds[0].source || 'odds') : 'no source' };
}

// opts.skipChainedMorningCapture (default false): when set, runOddsJob
// does NOT chain a runMorningCaptureJob call onto its completion. Set
// to true by runMorningCaptureJob's own internal chain so the
// odds-job-finishes → morning-capture path doesn't recurse forever.
// All other callers (the 8/11/3/5 PT cron schedules, the 8PM/11PM
// tomorrow-slate prefetches, the morning refresh, and manual rerun
// endpoints) leave it false so a successful odds-job run triggers a
// morning-capture attempt against the same date. First-eligible lock
// inside generateMorningCapture means already-locked games skip;
// newly-eligible games lock at the first odds-job pass after Kalshi
// posts their D+1 spread markets (typically 14:30-21:30 UTC on D-1
// per the eligibility funnel finding, so the 3PM PT and 5PM PT odds
// passes are the practical lock points).
async function runOddsJob(dateStr, opts) {
  dateStr = dateStr || todayStr();
  opts = opts || {};
  try {
    const settings = getSettings();

    // DH-crossed rejection accumulator (2026-07-28 CLE-CIN incident).
    // Populated by the Kalshi + Poly write blocks when a source's
    // ticker/event start_time doesn't match statsapi for the game_id
    // being written. Consumed by the odds-flag block downstream to
    // stamp odds_flag_reason; signalsForGame's regex then suppresses
    // ML signals on the pattern. Per-cron only — rebuilt every pass.
    const _dhFlagByGid = {};

    // Bootstrap statsapi schedule first. statsapi is the sole source of
    // truth for which games exist on the slate — the "game universe" is
    // defined here, not by any book.
    const scheduleRows = await ensureScheduleBootstrap(dateStr);

    // Games between two teams today, for the DH-assignment guard below
    // (kalshi-start-time-source). game_log rows AND the schedule: the
    // schedule drops Final games, so on a doubleheader day it alone would
    // show one game once game 1 is over. The pair's game_log rows are
    // looked up by game_id (either home/away order, legs 1-3), not by
    // reading the slate: runOddsJob resolves rows by id and does not
    // enumerate the slate (scripts/test-cron-chain-order.js). Removed rows
    // are skipped, as getGamesByDate skips them.
    const _pairRows = new Map();
    const _gamesBetween = (teamA, teamB) => {
      if (!teamA || !teamB) return 0;
      const key = [String(teamA), String(teamB)].sort().join('|').toUpperCase();
      if (!_pairRows.has(key)) {
        const rows = [];
        for (const [x, y] of [[teamA, teamB], [teamB, teamA]]) {
          for (const n of [1, 2, 3]) {
            const r = q.getGameById.get(dateStr, gameIdFor(x, y, n));
            if (r && !r.is_removed) rows.push(r);
          }
        }
        _pairRows.set(key, rows);
      }
      return countGamesBetween(teamA, teamB, _pairRows.get(key), scheduleRows);
    };

    // ====================================================================
    // Complete the 2026-07-10 demote (fix/complete-demote-seed-oddsraw-
    // from-schedule, 2026-07-22).
    //
    // The original demote moved Unabated out of the BETTING PATH as a
    // PRICE source (market_*_ml / market_total / over_price / under_price
    // now had to come from Kalshi or Poly). But Unabated still defined
    // the SHAPE of oddsRaw — Kalshi-direct override below only writes
    // into a pre-existing oddsRaw entry, so any game Unabated didn't
    // return silently escaped every override. Diagnosis on the
    // 2026-07-22 BAL@BOS and PIT@NYY doubleheaders confirmed the case:
    // Poly priced both nightcaps, Kalshi had partial coverage, but
    // Unabated hadn't returned the -g2 entries, so market_*_ml stayed
    // NULL on both game_log rows. Separately, Poly had NO write path
    // to game_log.market_*_ml at all — it fed processGameSignals'
    // in-memory venue baseline but never round-tripped to the row.
    //
    // Sequencing:
    //   1. SEED oddsRaw from scheduleRows — statsapi defines the universe.
    //   2. Kalshi-direct override (below) writes market_*_ml from Kalshi.
    //   3. Poly-direct override (below) writes market_*_ml from Poly for
    //      any row Kalshi didn't cover.
    //   4. Kalshi spreads fill the runline columns (market_*_spread).
    //   5. Kalshi then Poly totals.
    //   6. Coverage instrumentation logs any scheduled game with NULL
    //      market_*_ml or market_total after all overrides.
    //
    // THE UNABATED FETCH IS GONE (2026-09-17). It used to sit between 1
    // and 2 and fill unabated_* / xcheck_* / the runline columns. Nothing
    // it supplied was a betting-path price after the 2026-07-10 demote;
    // what it still carried moved to surviving sources first:
    //   - ML cross-check book      -> direct Poly quote (#366)
    //   - Poly totals rung anchor  -> Kalshi line, pass or persisted (#365, #369)
    //   - runline columns          -> Kalshi's spread ladder (this change)
    //   - totals sportsbook arm    -> none; the Poly arm logs, NOFLAG (#367)
    // Removal gate met on the 2026-09-16 slate: phi-nym and det-cws
    // priced=yes agree=yes via liquidity_fallback; ath-tb and sd-col
    // kalshi_exact. The unabated_* / xcheck_* columns stay, holding what
    // was captured before this date; nothing writes them now.
    //
    // The old "demote loop" (NULL market_*_ml on Unabated rows) and the
    // "statsapi-authoritative gate" (drop Unabated rows not in schedule)
    // are both replaced by construction — oddsRaw is seeded with NULL
    // market_*_ml and only contains schedule game_ids to begin with.
    // ====================================================================
    let oddsRaw = scheduleRows.map(g => ({
      game_id:               g.game_id,
      awayTeam:              g.away_team,
      homeTeam:              g.home_team,
      // Price fields all start NULL. Kalshi/Poly overrides fill them.
      market_away_ml:        null,
      market_home_ml:        null,
      market_total:          null,
      over_price:            null,
      under_price:           null,
      ml_source:             null,
      total_source:          null,
      // Runline — filled from Kalshi's spread ladder below.
      market_away_spread:    null,
      market_home_spread:    null,
      market_away_spread_price: null,
      market_home_spread_price: null,
      market_spread_src:     null,
    }));
    console.log('[odds] seeded oddsRaw from ' + scheduleRows.length + ' scheduled games');

    // Kalshi-direct ML override (gated). When kalshi_direct_primary_enabled
    // is on, fetch pre-game MLB moneylines directly from Kalshi and
    // fill the ML fields of any oddsRaw row Kalshi covers. Games Kalshi
    // doesn't cover keep NULL ML here; the Poly-direct block below is the
    // only other writer.
    //
    // Guardrails:
    //   - Locked rows (odds_locked_at set) are skipped — locked line wins.
    //   - Kalshi game_ids not in oddsRaw are LOGGED and SKIPPED, not
    //     injected (statsapi/oddsRaw is authoritative for which games
    //     exist; mirrors the phantom gate above).
    //   - LOUD ON EMPTY: Kalshi returned data but matched zero oddsRaw
    //     rows → WARN (likely a game_id mapping break), then proceed
    //     unmodified.
    //   - Whole block try/catch'd: any failure logs and falls through.
    //     Kalshi-direct must never break the odds job.
    if (settings.KALSHI_DIRECT_PRIMARY_ENABLED) {
      try {
        const kalshiRows = await getKalshiMlbLines(dateStr);
        if (!kalshiRows.length) {
          console.log('[odds] Kalshi-direct: no pre-game markets returned for ' + dateStr);
        } else {
          // Fee-adjust Kalshi's raw ask to the all-in price the bettor
          // actually pays: convert American → implied prob C, add Kalshi's
          // per-contract taker fee rate (0.068 * C * (1 - C), single-sourced
          // from kalshi.js's KALSHI_FEE_COEF), convert back to American.
          // Verified against three live slates (DET@BAL 117/-117 → 109/-125,
          // CWS@SF -104/-100 → -111/-107, PIT@TOR 138/-144 → 129/-154).
          //
          // ---- CLV IMPACT — KNOWN, ACCEPTED ----
          // market_*_ml here is the FEE-ADJUSTED Kalshi price (per
          // kalshi_direct_primary), NOT the raw market. The CLV / closing-
          // line computation in this same file (see the closing-lock branch
          // around line ~1151, calcCLV call) reads market_*_ml as the
          // closing line, so CLV is therefore computed against a fee-loaded
          // number rather than the true market close — systematically
          // inflating CLV by roughly the fee. This change does NOT fix
          // CLV; it just documents that the inflation is a deliberate
          // consequence of storing the all-in line everywhere. See
          // feat/kalshi-fee-adjusted-lines.
          function feeAdjustAmerican(ml) {
            if (typeof ml !== 'number' || !Number.isFinite(ml)) return ml;
            const C = ml > 0 ? 100 / (ml + 100) : -ml / (-ml + 100);
            // Skip on degenerate inputs: C*(1-C) → 0 at the extremes so
            // the adjustment is tiny anyway, and the inversion back through
            // probToAmerican is float-fragile near the boundaries.
            if (!(C > 0.001 && C < 0.999)) return ml;
            const adj = C + kalshiTakerFeeRate(C);
            if (!(adj > 0.001 && adj < 0.999)) return ml;
            // Compute American odds at 2-decimal precision before final
            // rounding, then subtract 0.5 toward the bettor-unfavorable
            // direction so the stored value never overstates the price
            // available on Kalshi. Pre-change this rounded the raw float
            // directly, which could land up to 0.5 cents in the bettor's
            // favor; the half-cent subtraction guarantees the integer
            // sits at or below what Kalshi would actually transact.
            if (adj >= 0.5) {
              const americanFloat = -(100 * adj / (1 - adj));
              const twoDecimal = Math.round(americanFloat * 100) / 100;
              return Math.round(twoDecimal - 1.0);
            } else {
              const americanFloat = 100 * (1 - adj) / adj;
              const twoDecimal = Math.round(americanFloat * 100) / 100;
              return Math.round(twoDecimal - 1.0);
            }
          }
          const oddsById = new Map();
          for (const o of oddsRaw) oddsById.set(o.game_id, o);
          let overridden = 0, skippedLocked = 0, missingFromOdds = 0;
          // Snapshot rows accumulated regardless of override/lock fate
          // — observation of Kalshi's ML market for the CLV close
          // fallback in services/empirical-spread-roi.js. Mirrors the
          // spreads snapshot's "capture everything Kalshi shows"
          // convention. Fee-adjusted values stored, same shift as
          // game_log.
          const mlSnapshotRows = [];
          for (const k of kalshiRows) {
            // Prefer the game_id the Kalshi client emits — it includes the
            // doubleheader nightcap suffix (e.g. "stl-cin-g2") that the
            // rest of the system uses in game_log. makeGameId(team, team)
            // produces only the unsuffixed form, which would map a G2
            // event onto game 1's row. Fall back to makeGameId for the
            // single-game case if k.game_id is ever absent — defensive
            // against an older Kalshi-client build that doesn't emit it.
            const gameId = k.game_id || makeGameId(k.away_team, k.home_team);
            const awayFeeMl = feeAdjustAmerican(k.away.ask_ml);
            const homeFeeMl = feeAdjustAmerican(k.home.ask_ml);
            // Snapshot every Kalshi row, locked or not, in-oddsRaw or
            // not. The snapshot is independent observation; the lock
            // only blocks the game_log override below.
            mlSnapshotRows.push({
              game_date: dateStr, game_id: gameId,
              away_ask_dollars: k.away.ask_dollars,
              home_ask_dollars: k.home.ask_dollars,
              away_ask_ml: awayFeeMl,
              home_ask_ml: homeFeeMl,
              volume_24h_away: k.volume_24h_away,
              volume_24h_home: k.volume_24h_home,
            });
            const o = oddsById.get(gameId);
            if (!o) {
              console.warn('[odds] Kalshi-direct: ' + gameId
                + ' not in oddsRaw — skipping (oddsRaw is authoritative for which games exist)');
              missingFromOdds++;
              continue;
            }
            const existing = q.getGameById.get(dateStr, gameId);
            if (existing && existing.odds_locked_at) {
              skippedLocked++;
              continue;
            }
            // DH-assignment guard (2026-07-28 CLE-CIN). Kalshi's ticker
            // for a DH nightcap sometimes omits the "G2" suffix, so
            // parseEventTicker assigns it game_number=1 and this write
            // would overwrite the AFTERNOON row with the evening line.
            // Verify the ticker's embedded HHMM matches statsapi's
            // game_time within ±30 min. On mismatch: reject the write,
            // stamp odds_flag_reason downstream, let processGameSignals'
            // suppression gate catch it.
            //
            // The ticker HHMM is the ORIGINAL scheduled time and never
            // changes; Kalshi publishes no real start time (its
            // occurrence_datetime is that time + 3h). So a mismatch only
            // rejects on a doubleheader day; with one game between the
            // teams today the market is matched by teams and date
            // (kalshi-start-time-source, 2026-10-08 CLE-CWS).
            const _kalStartMin = parseKalshiHhmmMin(k.start_et);
            const _schedStartMin = parseEtWallClockStringMin(existing && existing.game_time);
            const _dhCheck = checkSourceAssignment(
              _kalStartMin, _schedStartMin, 'kalshi', gameId, _gamesBetween(o.awayTeam, o.homeTeam));
            if (_dhCheck.note) console.log('[dh-guard] ' + _dhCheck.note);
            const _dhMismatch = _dhCheck.rejected;
            if (_dhMismatch) {
              console.warn('[dh-guard] ' + _dhMismatch);
              _dhFlagByGid[gameId] = (_dhFlagByGid[gameId] ? _dhFlagByGid[gameId] + ' | ' : '') + _dhMismatch;
              continue;  // do not write Kalshi's price to this game_id
            }
            // ML fields only. Totals and spreads have their own blocks below.
            // ML values are FEE-ADJUSTED (see CLV note above the helper).
            o.market_away_ml = awayFeeMl;
            o.market_home_ml = homeFeeMl;
            o.ml_source = 'kalshi';
            overridden++;
          }
          const backupCount = oddsRaw.length - overridden;
          console.log('[odds] Kalshi-direct: ' + overridden + ' game(s) overridden, '
            + backupCount + ' not covered by Kalshi'
            + (skippedLocked ? ', ' + skippedLocked + ' locked (skipped)' : '')
            + (missingFromOdds ? ', ' + missingFromOdds + ' kalshi-only (skipped, not in oddsRaw)' : ''));
          if (overridden === 0 && missingFromOdds > 0) {
            console.warn('[odds] Kalshi-direct: ' + kalshiRows.length
              + ' Kalshi game(s) returned but ZERO matched oddsRaw game_ids — mapping likely broken'
              + ' (check abbr normalization in services/kalshi.js). Proceeding with unmodified oddsRaw.');
          }

          // PT-anchored ML snapshot — matches the spreads snapshot tz
          // convention. Non-fatal: snapshot failure must not block the
          // ML override above. CLV-only consumer.
          try {
            const snapDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
            q.snapshotKalshiMlMarkets(snapDate, nowPtIso(), mlSnapshotRows);
            console.log('[odds-snapshot] Kalshi ML: captured ' + mlSnapshotRows.length
              + ' rows for ' + snapDate);
          } catch (e) {
            console.warn('[odds-snapshot] Kalshi ML snapshot failed (non-fatal): ' + e.message);
          }
        }
      } catch (e) {
        console.warn('[odds] Kalshi-direct override failed (non-fatal, falling through): ' + e.message);
      }
    }

    // ====================================================================
    // Poly-direct fetch (shared by the ML block below AND the totals block
    // that runs after the Kalshi totals override, ~120 lines down). One
    // network fetch, two writes — Poly's clob books are already attached
    // per side by getPolymarketMlbLines, so both blocks consume the same
    // in-memory rows.
    //
    // Non-fatal on failure: both Poly writes skip, no throw propagates.
    // ====================================================================
    let polyRows = [];
    try {
      polyRows = await getPolymarketMlbLines(dateStr);
      console.log('[odds] Poly fetched ' + polyRows.length + ' event(s) for ' + dateStr);
    } catch (e) {
      console.warn('[odds] Poly fetch failed (non-fatal, ML+totals both skipped): ' + e.message);
      polyRows = [];
    }

    // Fee-adjust a Poly top-of-book raw price (0-1 dollar) to an integer
    // American matching Kalshi's stored convention. Shared by ML and
    // totals write paths — both go through the same taker-fee shape and
    // same bettor-unfavorable 1.0-cent shift on final rounding, so
    // downstream CLV computation stays consistent across sources.
    //
    // CLV inflation caveat matches the Kalshi helper (feat/kalshi-fee-
    // adjusted-lines): stored price is fee-loaded, so CLV against that
    // baseline runs systematically higher than the raw-market close.
    // Known + accepted; same trade Kalshi has always had.
    function polyFeeAdjustAmerican(topAskPrice) {
      const C = Number(topAskPrice);
      if (!Number.isFinite(C) || !(C > 0.001 && C < 0.999)) return null;
      const adj = C + polyTakerFeeRate(C);
      if (!(adj > 0.001 && adj < 0.999)) return null;
      if (adj >= 0.5) {
        const americanFloat = -(100 * adj / (1 - adj));
        const twoDecimal    = Math.round(americanFloat * 100) / 100;
        return Math.round(twoDecimal - 1.0);
      } else {
        const americanFloat = 100 * (1 - adj) / adj;
        const twoDecimal    = Math.round(americanFloat * 100) / 100;
        return Math.round(twoDecimal - 1.0);
      }
    }

    // ====================================================================
    // Poly-direct ML override (fix/complete-demote-seed-oddsraw-from-
    // schedule, 2026-07-22). Completes the 2026-07-10 demote by giving
    // Poly a WRITE PATH to game_log.market_*_ml. Kalshi ran first above;
    // Poly fills any oddsRaw row Kalshi left NULL. Ranking: Kalshi wins
    // when both have coverage (matches the pre-existing venue-aware
    // baseline preference for Kalshi's on-shore market when available).
    //
    // Poly is DH-aware since fix/dh-odds-poly-and-oddsapi (PR #183) —
    // getPolymarketMlbLines returns distinct rows per DH leg with
    // -g{N}-suffixed game_ids that match statsapi/game_log.
    //
    // Guardrails: match the Kalshi-direct block.
    //   - Locked games (odds_locked_at set) skipped.
    //   - Poly game_ids not in oddsRaw (i.e. not in statsapi schedule)
    //     LOGGED and SKIPPED — statsapi is authoritative.
    //   - Whole block try/catch'd: any failure logs and falls through.
    // ====================================================================
    if (polyRows.length) {
      try {
        const oddsById = new Map();
        for (const o of oddsRaw) oddsById.set(o.game_id, o);
        let wrote = 0, skippedLocked = 0, skippedHaveKalshi = 0, missingFromSchedule = 0;
        for (const p of polyRows) {
          if (!p.game_id) continue;
          const o = oddsById.get(p.game_id);
          if (!o) {
            console.warn('[odds] Poly-direct: ' + p.game_id
              + ' not in statsapi schedule — skipping');
            missingFromSchedule++;
            continue;
          }
          const existing = q.getGameById.get(dateStr, p.game_id);
          if (existing && existing.odds_locked_at) {
            skippedLocked++;
            continue;
          }
          // POLY'S PRICE IS RECORDED EVEN WHEN KALSHI WINS THE SLOT.
          // (2026-09-06)
          //
          // checkBookDivergence needs a second opinion on rows where
          // Kalshi IS primary -- which is exactly the rows this block used
          // to skip before computing anything. Its second opinion was
          // xcheck_*_ml from the Unabated feed, which was 'polymarket' on
          // 322 of 332 Kalshi-primary rows (97.0%, 30 days to 2026-09-06),
          // so this is the same book by a source that survives. Since the
          // fetch was removed (2026-09-17) it is the ONLY second opinion.
          //
          // Computed BEFORE the skip and stored on the row as poly_*_ml.
          // These are in-memory only; nothing persists them.
          const awayTopPrice = p.away && p.away.top_ask && p.away.top_ask.price;
          const homeTopPrice = p.home && p.home.top_ask && p.home.top_ask.price;
          const awayMl = polyFeeAdjustAmerican(awayTopPrice);
          const homeMl = polyFeeAdjustAmerican(homeTopPrice);
          if (awayMl != null && homeMl != null) {
            o.poly_away_ml = awayMl;
            o.poly_home_ml = homeMl;
          }

          // Kalshi wrote first — only fill when it left the field NULL.
          if (o.market_away_ml != null || o.market_home_ml != null) {
            skippedHaveKalshi++;
            continue;
          }
          if (awayMl == null || homeMl == null) {
            console.warn('[odds] Poly-direct: ' + p.game_id
              + ' top-of-book incomplete (away=' + awayTopPrice
              + ' home=' + homeTopPrice + ') — skipping');
            continue;
          }
          // DH-assignment guard (2026-07-28). Symmetric with the Kalshi
          // block above — Poly's clustering assigns game_number by
          // start-time ordering, but if a cluster collapses (both events
          // land within 90 min of each other) the loser is silently
          // dropped and the winner may get labeled with the wrong
          // game_number. Verify Poly's game_start_time_iso matches
          // statsapi within ±30 min. Same rule as Kalshi: a mismatch only
          // rejects on a doubleheader day (gameStartTime also misses
          // MLB's time moves on single games).
          const _polyStartMin = parseIsoToEtMin(p.game_start_time_iso);
          const _schedStartMinP = parseEtWallClockStringMin(existing && existing.game_time);
          const _polyDhCheck = checkSourceAssignment(
            _polyStartMin, _schedStartMinP, 'polymarket', p.game_id, _gamesBetween(o.awayTeam, o.homeTeam));
          if (_polyDhCheck.note) console.log('[dh-guard] ' + _polyDhCheck.note);
          const _polyDhMismatch = _polyDhCheck.rejected;
          if (_polyDhMismatch) {
            console.warn('[dh-guard] ' + _polyDhMismatch);
            _dhFlagByGid[p.game_id] = (_dhFlagByGid[p.game_id] ? _dhFlagByGid[p.game_id] + ' | ' : '') + _polyDhMismatch;
            continue;  // do not write Poly's price to this game_id
          }
          o.market_away_ml = awayMl;
          o.market_home_ml = homeMl;
          o.ml_source = 'polymarket';
          wrote++;
        }
        console.log('[odds] Poly-direct ML: ' + wrote + ' game(s) written'
          + (skippedLocked ? ', ' + skippedLocked + ' locked (skipped)' : '')
          + (skippedHaveKalshi ? ', ' + skippedHaveKalshi + ' had Kalshi (skipped)' : '')
          + (missingFromSchedule ? ', ' + missingFromSchedule + ' not in statsapi (skipped)' : ''));
      } catch (e) {
        console.warn('[odds] Poly-direct ML override failed (non-fatal, falling through): ' + e.message);
      }
    }

    // (Coverage instrumentation moved below — runs after ALL overrides,
    // including the Kalshi/Poly totals blocks further down. See the
    // block just before processOddsArray.)

    // Kalshi-direct SPREADS ingest. Independent of the ML / Totals
    // overrides above — runs every odds-job regardless of the
    // KALSHI_DIRECT_PRIMARY_ENABLED / KALSHI_DIRECT_TOTALS_ENABLED
    // flags. The full ladder lands in kalshi_spread_markets and a
    // PT-anchored snapshot mirror (~10-12 markets per event). Since
    // 2026-09-17 the +/-1.5 pair from that ladder ALSO fills the game_log
    // runline columns (market_*_spread), which the Unabated merge used to
    // supply -- see utils/kalshi-runline.js for the rule and its
    // measurement. Non-fatal: a Kalshi hiccup must not abort runOddsJob.
    try {
      const kalshiSpreads = await getKalshiMlbSpreads(dateStr);
      if (!kalshiSpreads.length) {
        console.log('[odds] Kalshi spreads: no pre-game markets returned for ' + dateStr);
      } else {
        // Fee + shift adjustment for Kalshi spread asks. Identical
        // math to the ML override's feeAdjustAmerican (~line 2669):
        // convert American → implied prob, add Kalshi's per-contract
        // taker fee, convert back to American at 2-decimal precision,
        // subtract 1.0 (bettor-unfavorable shift to match screen),
        // round to integer. Duplicated rather than shared so the
        // spread block stays self-contained.
        function feeAdjustAmericanSpread(ml) {
          if (typeof ml !== 'number' || !Number.isFinite(ml)) return ml;
          const C = ml > 0 ? 100 / (ml + 100) : -ml / (-ml + 100);
          if (!(C > 0.001 && C < 0.999)) return ml;
          const adj = C + kalshiTakerFeeRate(C);
          if (!(adj > 0.001 && adj < 0.999)) return ml;
          if (adj >= 0.5) {
            const americanFloat = -(100 * adj / (1 - adj));
            const twoDecimal = Math.round(americanFloat * 100) / 100;
            return Math.round(twoDecimal - 1.0);
          } else {
            const americanFloat = 100 * (1 - adj) / adj;
            const twoDecimal = Math.round(americanFloat * 100) / 100;
            return Math.round(twoDecimal - 1.0);
          }
        }
        const upsertSpread = db.prepare(
          "INSERT OR REPLACE INTO kalshi_spread_markets "
          + "(game_date, game_id, spread_team, spread_line, "
          + " yes_ask_dollars, yes_bid_dollars, no_ask_dollars, no_bid_dollars, "
          + " yes_ask_ml, no_ask_ml, volume_24h, event_ticker, ticker, updated_at) "
          + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,datetime('now'))"
        );
        // Project each spread market through fee+shift on the
        // American asks. The snapshot mirror uses the same projection
        // (so snapshot rows match live rows column-for-column).
        const projectedRows = kalshiSpreads.map(s => Object.assign({}, s, {
          yes_ask_ml: feeAdjustAmericanSpread(s.yes_ask_ml),
          no_ask_ml:  s.no_ask_ml == null ? null : feeAdjustAmericanSpread(s.no_ask_ml),
        }));
        let spreadsInserted = 0;
        const insertTx = db.transaction((rows) => {
          for (const s of rows) {
            upsertSpread.run(
              s.game_date, s.game_id, s.spread_team, Number(s.spread_line),
              s.yes_ask_dollars, s.yes_bid_dollars, s.no_ask_dollars, s.no_bid_dollars,
              s.yes_ask_ml, s.no_ask_ml, s.volume_24h, s.event_ticker, s.ticker
            );
            spreadsInserted++;
          }
        });
        insertTx(projectedRows);
        console.log('[odds] Kalshi-direct spreads: ' + spreadsInserted
          + ' market(s) upserted across ' + new Set(projectedRows.map(s => s.game_id)).size + ' game(s)');

        // Runline columns from the fee-adjusted ladder. In-memory on
        // oddsRaw; processOddsArray writes them (COALESCE'd) with the rest
        // of the row. Locked rows are skipped there, as for every price.
        const { pickKalshiRunline } = require('../utils/kalshi-runline');
        const spreadRowsByGid = new Map();
        for (const s of projectedRows) {
          if (!spreadRowsByGid.has(s.game_id)) spreadRowsByGid.set(s.game_id, []);
          spreadRowsByGid.get(s.game_id).push(s);
        }
        let runlineWritten = 0;
        const runlineRefused = [];
        for (const o of oddsRaw) {
          const rows = spreadRowsByGid.get(o.game_id);
          if (!rows) continue;
          const rl = pickKalshiRunline(rows, o.awayTeam, o.homeTeam);
          if (rl.refused) { runlineRefused.push(o.game_id + ' (' + rl.refused + ')'); continue; }
          o.market_away_spread       = rl.away_spread;
          o.market_home_spread       = rl.home_spread;
          o.market_away_spread_price = rl.away_price;
          o.market_home_spread_price = rl.home_price;
          o.market_spread_src        = rl.src;
          runlineWritten++;
        }
        console.log('[odds] Kalshi runline: ' + runlineWritten + '/' + oddsRaw.length
          + ' scheduled game(s) got a +/-1.5 pair'
          + (runlineRefused.length ? '; refused: ' + runlineRefused.join(', ') : ''));

        // PT-anchored snapshot — matches the wOBA / framing / FRV
        // snapshot timezone convention (America/Los_Angeles since
        // commit 5452e09). Non-fatal: snapshot failure must not
        // block the live spread upsert above.
        try {
          const snapDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
          q.snapshotKalshiSpreads(snapDate, nowPtIso(), projectedRows);
          console.log('[odds-snapshot] Kalshi spreads: captured ' + projectedRows.length
            + ' rows for ' + snapDate);
        } catch (e) {
          console.warn('[odds-snapshot] Kalshi spreads snapshot failed (non-fatal): ' + e.message);
        }
      }
    } catch (e) {
      console.warn('[odds] Kalshi spreads ingest failed (non-fatal): ' + e.message);
    }

    // Empirical-spread signal generation. Runs immediately after the
    // Kalshi spread ingest so the cell-distribution lookup sees the
    // freshest spread prices. INGEST ONLY — writes to
    // empirical_spread_signals (one row per game per job pass) and
    // empirical_spread_outcomes (one row per prediction per job pass;
    // graded later by processGameSignals when scores arrive). Always
    // writes capture_track='gametime' — the morning track is handled
    // by runMorningCaptureJob() further down. Does NOT touch
    // bet_signals, model output, or any production signal table.
    // Non-fatal: a failure here logs a warning and continues.
    try {
      const empOut = empiricalSpreadEdge.generateEmpiricalSpreadSignals(db, dateStr);
      const empSignals = empOut.signals || [];
      if (!empSignals.length) {
        console.log('[empirical-spreads] no games with spread coverage for ' + dateStr);
      } else {
        // Per-pass timestamp. Stored once so all rows in this pass
        // share the same generated_at and group cleanly in the PK.
        // PT-anchored via nowPtIso() — matches the snapshot tables'
        // PT convention. [tz cutover: 2026-06-08]
        const generatedAt = nowPtIso();
        const persisted = empiricalSpreadEdge.persistEmpiricalSpreadSignals(
          db, q, empSignals, 'gametime', generatedAt
        );
        console.log('[empirical-spreads] gametime: ' + persisted.written
          + ' signal(s) at ' + generatedAt
          + ' (cell sample base: ' + empOut.cellIndex.totalGraded + ' graded games)');
      }
    } catch (e) {
      console.warn('[empirical-spreads] generation failed (non-fatal): ' + e.message);
    }

    // CANDIDATE runline predictions — margin_model_B. (2026-09-12)
    //
    // Deliberately a SEPARATE try block from the empirical-spread block
    // above, not folded into it. These are different things: that one
    // feeds a display path (currently gated off), this one feeds nothing
    // and exists only so a candidate can be judged at season end against
    // predictions that were recorded before the games happened. Sharing
    // a try would let a failure in either silently take out the other,
    // and the forward record is the one thing here that cannot be
    // reconstructed after the fact.
    //
    // Writes spread_candidate_predictions ONLY. Touches no signal table,
    // no model output, and nothing the card reads. Coefficients are
    // frozen at the pre-2026-08-01 fit inside the module and must not be
    // refitted -- see the header there for why.
    try {
      const candidateModel = require('./spread-candidate-margin-model');
      const cand = candidateModel.generateCandidatePredictions(db, dateStr);
      if (cand.rows.length) {
        const generatedAt = nowPtIso();
        const w = candidateModel.persistCandidatePredictions(db, cand.rows, generatedAt);
        console.log('[spread-candidate] ' + cand.candidate + ': ' + w.written
          + ' prediction(s) at ' + generatedAt
          + (cand.skippedNoEta ? '  (' + cand.skippedNoEta
              + ' game(s) skipped: no market ML pair or total)' : ''));
      } else {
        console.log('[spread-candidate] ' + cand.candidate
          + ': no priced runlines for ' + dateStr
          + (cand.skippedNoEta ? ' (' + cand.skippedNoEta + ' game(s) lacked inputs)' : ''));
      }
    } catch (e) {
      console.warn('[spread-candidate] generation failed (non-fatal): ' + e.message);
    }

    // ML + totals gametime market capture (feat/morning-capture-ml-totals).
    // Parallel to the spread gametime generation above. Each odds-job
    // pass writes a fresh per-market snapshot using INSERT OR REPLACE
    // so the LATEST generated_at per (game, market_type, 'gametime')
    // is the close-at-first-pitch the CLV readout's gametime-sibling
    // lookup will use. Non-fatal — a failure here must not break the
    // odds job's success state.
    try {
      const empiricalMarketCapture = require('./empirical-market-capture');
      const generatedAt = nowPtIso();
      const mc = empiricalMarketCapture.generateMarketCapture(
        db, q, dateStr, 'gametime', generatedAt);
      if (mc.written > 0) {
        console.log('[empirical-market] gametime: wrote ' + mc.written
          + ' row(s) (by_type=' + JSON.stringify(mc.byType) + ') at ' + generatedAt);
      }
    } catch (e) {
      console.warn('[empirical-market] gametime generation failed (non-fatal): ' + e.message);
    }

    // Kalshi-direct TOTALS override (gated). Mirrors the ML override above:
    // when kalshi_direct_totals_enabled is on, fetch pre-game MLB totals
    // from Kalshi and write market_total + fee-adjusted over/under prices
    // for every oddsRaw row Kalshi covers. Kalshi is the first totals
    // source; Poly fills what it leaves NULL.
    //
    // Line matching: the rung the persisted Kalshi line points at (exact,
    // else nearest within 0.5), else Kalshi's auto rung. See RUNG
    // SELECTION below for the measurement behind it.
    //
    // Observation field: kalshi_implied_total holds Kalshi's auto-pick
    // (the rung whose over_ask is closest to $0.50). Always populated when
    // Kalshi covers the game, even when the price override is skipped.
    // Surfaces a divergence signal without driving anything.
    //
    // ---- CLV CAVEAT — INHERITED FROM ML PATH ----
    // over_price / under_price written here are FEE-ADJUSTED Kalshi asks
    // (per-side, independent fee load — see feeAdjustAmericanFromC below),
    // NOT raw market prices. The totals P&L computation later in this
    // file (the per-side _price lookup ~ search "Total: bet_line is the
    // O/U number") reads gameRow.over_price / under_price, so any CLV-
    // adjacent metric derived from those values will be fee-skewed —
    // systematically inflated by roughly the per-contract fee — just like
    // ML. Known, accepted consequence; see feat/kalshi-fee-adjusted-lines.
    //
    // Guardrails: same as ML override.
    //   - Pre-game gated by getKalshiMlbTotals.
    //   - Locked games (odds_locked_at set) skipped.
    //   - game_id match: prefer k.game_id (doubleheader-aware), fall back
    //     to makeGameId(team, team) for older Kalshi-client builds.
    //   - LOUD ON EMPTY: Kalshi returned data but matched zero oddsRaw
    //     game_ids → WARN.
    //   - Whole block try/catch'd: failure must never break the odds job.
    // KALSHI LINE, CARRIED FORWARD FOR THE POLY RUNG ANCHOR. (2026-09-06)
    //
    // The Poly totals block ~200 lines down anchors its rung pick on a
    // reference line. It was unabated_total until #365 moved it to Kalshi's
    // own line: over the 30 days to 2026-09-06 market_total equalled
    // unabated_total on 422 of 422 rows, so anchoring to Kalshi reaches the
    // same line by a source that survives the Unabated removal.
    //
    // Declared out here because kalshiTotals is scoped inside the
    // KALSHI_DIRECT_TOTALS_ENABLED try block and the Poly block is a
    // sibling. Populated even for games Kalshi does not end up PRICING --
    // the Poly path only runs where Kalshi left market_total NULL, so a
    // line without a priced total is exactly the case that needs it.
    const kalshiLineByGid = new Map();
    // Per-pass counts for the [odds] pass summary and the cron_log message,
    // which is the only place they persist. (2026-09-17)
    //   kalshiRung   Kalshi-priced totals: rung held from a persisted Kalshi
    //                line vs Kalshi's auto rung
    //   polyAnchor   Poly-priced totals, by anchor source: this pass's Kalshi
    //                line, the persisted one, or no Kalshi line at all
    //                (liquidity_fallback -- the NO KALSHI ANCHOR case)
    const passStats = {
      kalshiRung: { persisted: 0, auto: 0 },
      polyAnchor: { pass: 0, persisted: 0, liquidity_fallback: 0 },
    };
    if (settings.KALSHI_DIRECT_TOTALS_ENABLED) {
      try {
        const kalshiTotals = await getKalshiMlbTotals(dateStr);
        if (!kalshiTotals.length) {
          console.log('[odds] Kalshi-direct totals: no pre-game markets returned for ' + dateStr);
        } else {
          // Per-side, C-input fee adjustment. Same shape as the ML
          // helper (feeAdjustAmerican at ~line 2845) and the spreads
          // helper (feeAdjustAmericanSpread at ~line 2940) — starts
          // from a contract dollar price (the ladder rung's raw
          // over_ask / under_ask) instead of American odds, applies
          // Kalshi's per-contract taker fee, converts to American at
          // 2-decimal precision, then subtracts 1.0 toward the
          // bettor-unfavorable direction so the stored value never
          // overstates the price available on Kalshi.
          //
          // Pre-fix this rounded the raw float directly, landing 1
          // cent in the bettor's favor every time — symmetric ML
          // bug that was fixed for ML/spreads but missed on totals.
          // Single-helper edit; o.over_price / o.under_price write
          // sites below already consume its return.
          function feeAdjustAmericanFromC(C) {
            if (!Number.isFinite(C) || !(C > 0.001 && C < 0.999)) return null;
            const adj = C + kalshiTakerFeeRate(C);
            if (!(adj > 0.001 && adj < 0.999)) return null;
            if (adj >= 0.5) {
              const americanFloat = -(100 * adj / (1 - adj));
              const twoDecimal    = Math.round(americanFloat * 100) / 100;
              return Math.round(twoDecimal - 1.0);
            } else {
              const americanFloat = 100 * (1 - adj) / adj;
              const twoDecimal    = Math.round(americanFloat * 100) / 100;
              return Math.round(twoDecimal - 1.0);
            }
          }
          const oddsById = new Map();
          for (const o of oddsRaw) oddsById.set(o.game_id, o);
          let overridden = 0, skippedLocked = 0, missingFromOdds = 0;
          let skippedNoExistingTotal = 0, skippedLineGap = 0, skippedFeeFail = 0;
          // Snapshot rows accumulated for EVERY kalshi event,
          // regardless of override skip path. CLV close-price fallback
          // in services/empirical-spread-roi.js consumes this. Mirrors
          // the spreads snapshot convention.
          const totalsSnapshotRows = [];
          for (const k of kalshiTotals) {
            const gameId = k.game_id || makeGameId(k.away_team, k.home_team);
            const o = oddsById.get(gameId);

            // Carry Kalshi's line to the Poly rung anchor. Recorded here,
            // before any override/skip decision, so a game Kalshi declines
            // to PRICE still contributes its LINE -- which is the only case
            // the Poly block ever sees.
            if (k.line != null) kalshiLineByGid.set(gameId, k.line);

            // === RUNG SELECTION: sticky on the persisted Kalshi line ===
            // (2026-09-17, owner ruling)
            //
            // This anchored on o.unabated_total -- the rung matching the
            // Unabated consensus line, else Kalshi's auto rung (over ask
            // nearest $0.50). That column has no writer now. Measured before
            // choosing a replacement:
            //   live 2026-09-17 slate    auto rung == unabated_total on 7/7
            //   30-day estimate (nearest half-run to kalshi_implied_total,
            //   2026-08-15..09-14)        differs by one run on 82/416 (70 of
            //                            them Kalshi-priced), and ONLY where
            //                            the fair total sits between rungs:
            //                            44/80 within 0.1 of a whole run,
            //                            28/104 at 0.1-0.2, 10/84 at 0.2-0.3,
            //                            0/148 at 0.3+.
            // Auto-only would let a between-rungs game flip 7.5 <-> 8.5 across
            // passes, moving the priced line and the spread-cell total axis
            // (8.25 / 8.75). So the anchor is now the line an EARLIER KALSHI
            // PASS persisted for this game today -- the same pass->persisted
            // idea as the Poly anchor (#369) -- else the auto rung. The first
            // pass of the day takes the auto rung; later passes hold it while
            // it is still on the ladder within 0.5.
            //
            // The snapshot uses the same pick, so it lines up with what was
            // priced. ALWAYS produces a rung so snapshot coverage is
            // independent of override fate.
            //
            // THE ANCHOR IS kalshi_anchor_total, NOT total_source. (2026-09-17)
            // This read was `total_source === 'kalshi' AND market_total`, and a
            // Poly-priced pass writes total_source='polymarket' -- erasing the
            // anchor for every later pass. kalshi_anchor_total is written
            // whenever Kalshi prices and is never cleared by another source, so
            // a Poly pass in between cannot lose it.
            const existing = q.getGameById.get(dateStr, gameId);
            const persistedKalshiLine = (existing && existing.kalshi_anchor_total != null)
              ? existing.kalshi_anchor_total : null;
            let candidateRung = null;
            if (persistedKalshiLine != null) {
              candidateRung = k.ladder.find(r => r.strike === persistedKalshiLine) || null;
              if (!candidateRung) {
                let nearestRung = null, nearestDist = Infinity;
                for (const r of k.ladder) {
                  const d = Math.abs(r.strike - persistedKalshiLine);
                  if (d < nearestDist) { nearestRung = r; nearestDist = d; }
                }
                if (nearestRung && nearestDist <= 0.5) candidateRung = nearestRung;
              }
            }
            const snapRung = candidateRung
              || { strike: k.line, over_ask: k.over.ask_dollars, under_ask: k.under.ask_dollars };
            totalsSnapshotRows.push({
              game_date: dateStr, game_id: gameId,
              market_line: snapRung.strike,
              over_ask_dollars: snapRung.over_ask,
              under_ask_dollars: snapRung.under_ask,
              over_price_ml: feeAdjustAmericanFromC(snapRung.over_ask),
              under_price_ml: feeAdjustAmericanFromC(snapRung.under_ask),
            });

            // === WRITE (Kalshi is the SOLE source post-#230) ===
            if (!o) {
              console.warn('[odds] Kalshi-direct totals: ' + gameId
                + ' not in oddsRaw — skipping');
              missingFromOdds++;
              continue;
            }
            if (existing && existing.odds_locked_at) {
              skippedLocked++;
              continue;
            }
            // Observation-only: record Kalshi's implied fair total.
            // Prefer the continuous interpolated value (from de-vigged
            // ladder, see kalshi.js computeImpliedTotal) so divergence
            // vs bettable line isn't quantized to .5 steps. Falls back
            // to the snapped bettable rung when the ladder doesn't
            // bracket pOver=0.50 (k.implied_total null in that case).
            o.kalshi_implied_total = (k.implied_total != null) ? k.implied_total : k.line;
            // Pick the rung to write:
            //   - candidateRung set → the line an earlier Kalshi pass
            //     persisted today is still on the ladder (exact or within
            //     0.5); hold it
            //   - Otherwise Kalshi's own auto-picked rung (k.line +
            //     over/under). Kalshi and Poly are the only totals sources,
            //     so Kalshi's preferred line IS the answer when nothing is
            //     persisted.
            const chosenLine = candidateRung
              ? candidateRung.strike
              : k.line;
            const chosenOverAsk  = candidateRung ? candidateRung.over_ask  : k.over.ask_dollars;
            const chosenUnderAsk = candidateRung ? candidateRung.under_ask : k.under.ask_dollars;
            const chosenRung = { strike: chosenLine, over_ask: chosenOverAsk, under_ask: chosenUnderAsk };
            if (chosenRung.over_ask == null || chosenRung.under_ask == null) {
              skippedLineGap++;
              continue;
            }
            const overFeeMl = feeAdjustAmericanFromC(chosenRung.over_ask);
            const underFeeMl = feeAdjustAmericanFromC(chosenRung.under_ask);
            if (overFeeMl == null || underFeeMl == null) {
              skippedFeeFail++;
              continue;
            }
            // Post-#230: Kalshi is the SOLE totals source, so write
            // market_total from Kalshi's rung too (was: left from Unabated).
            o.market_total = chosenRung.strike;
            o.over_price = overFeeMl;
            o.under_price = underFeeMl;
            o.total_source = 'kalshi';
            // The anchor for every later pass, this game only. Written on
            // every Kalshi-priced pass; COALESCE'd in the UPDATE, so a
            // Poly-priced pass afterwards preserves it.
            o.kalshi_anchor_total = chosenRung.strike;
            passStats.kalshiRung[candidateRung ? 'persisted' : 'auto']++;
            overridden++;
          }
          const backupCount = oddsRaw.length - overridden;
          console.log('[odds] Kalshi-direct totals: ' + overridden + ' overridden'
            + ' [rung: persisted=' + passStats.kalshiRung.persisted + ', auto=' + passStats.kalshiRung.auto + '], '
            + backupCount + ' not priced by Kalshi'
            + (skippedLocked ? ', ' + skippedLocked + ' locked (skipped)' : '')
            + (skippedLineGap ? ', ' + skippedLineGap + ' line-gap >0.5 (skipped)' : '')
            + (skippedNoExistingTotal ? ', ' + skippedNoExistingTotal + ' no existing total' : '')
            + (skippedFeeFail ? ', ' + skippedFeeFail + ' fee-adj degenerate' : '')
            + (missingFromOdds ? ', ' + missingFromOdds + ' kalshi-only (skipped)' : ''));
          if (overridden === 0 && missingFromOdds > 0) {
            console.warn('[odds] Kalshi-direct totals: ' + kalshiTotals.length
              + ' Kalshi total event(s) returned but ZERO matched oddsRaw game_ids — mapping likely broken'
              + ' (check abbr normalization / doubleheader suffix). Proceeding with unmodified oddsRaw.');
          }

          // PT-anchored totals snapshot — matches the spreads/ML
          // snapshot tz convention. Non-fatal: snapshot failure must
          // not block the totals override above. CLV-only consumer.
          try {
            const snapDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
            q.snapshotKalshiTotalsMarkets(snapDate, nowPtIso(), totalsSnapshotRows);
            console.log('[odds-snapshot] Kalshi totals: captured ' + totalsSnapshotRows.length
              + ' rows for ' + snapDate);
          } catch (e) {
            console.warn('[odds-snapshot] Kalshi totals snapshot failed (non-fatal): ' + e.message);
          }
        }
      } catch (e) {
        console.warn('[odds] Kalshi-direct totals override failed (non-fatal, falling through): ' + e.message);
      }
    }

    // ====================================================================
    // Poly-direct TOTALS override (fix/poly-totals-write-path, 2026-07-22).
    // Closes the last coverage gap left by the demote-completion PR: Poly
    // ML was writing but totals were still NULL when Kalshi didn't cover.
    // Mirrors the ML block shape (shared polyRows fetch + shared fee
    // helper hoisted above). Ranks BELOW Kalshi totals — Kalshi wrote
    // first at the block ~120 lines up, Poly fills any oddsRaw row Kalshi
    // left market_total NULL.
    //
    // RUNG-PICK RULE (explicit — Mike's request; anchor moved #365/#369):
    //   1. Anchor to Kalshi's line for the same game -- this pass's, else
    //      the one persisted by an earlier Kalshi pass. Exact strike →
    //      use that rung.
    //   2. Nearest within 0.5 of that line → use that rung.
    //   3. Otherwise Poly's highest-liquidity rung (market_liquidity_clob)
    //      — no reference exists, so trader activity is the best proxy.
    //      Warns as NO KALSHI ANCHOR and is counted per pass.
    //
    // The 0.5-cutoff matches Kalshi's totals path: if the two disagree on
    // the LINE itself, write the most-traded rung rather than paper over the
    // disagreement with a mismatched strike. The anchor tier is logged per
    // game so "liquidity_fallback" picks can be audited.
    //
    // PER-SIDE FEE ADJUSTMENT: over_price and under_price are
    // independent — each side's raw ladder ask (0-1 dollar) goes through
    // polyFeeAdjustAmerican separately. Same helper the ML path uses;
    // same bettor-unfavorable shift + CLV inflation caveat.
    //
    // Guardrails: match the Poly-direct ML block above.
    // ====================================================================
    if (polyRows.length) {
      try {
        const oddsById = new Map();
        for (const o of oddsRaw) oddsById.set(o.game_id, o);
        let wrote = 0, skippedLocked = 0, skippedHaveKalshi = 0, skippedNoLadder = 0, skippedFeeFail = 0;
        const anchorCounts = { kalshi_exact: 0, kalshi_nearest: 0, liquidity_fallback: 0 };
        let rowLines = 0, noAnchorPriced = 0, noTotalAnySource = 0;
        for (const p of polyRows) {
          if (!p.game_id) continue;
          const o = oddsById.get(p.game_id);
          if (!o) continue;  // ML block already warned; totals doesn't double-log
          const existing = q.getGameById.get(dateStr, p.game_id);
          if (existing && existing.odds_locked_at) {
            skippedLocked++;
            continue;
          }
          // POLY'S TOTAL IS RECORDED EVEN WHEN KALSHI WINS THE SLOT.
          // (2026-09-06)
          //
          // The totals comparison in processOddsArray needs a second opinion
          // on rows where Kalshi IS primary -- which is exactly the rows this
          // block skipped before computing anything. Since the Unabated
          // fetch was removed (2026-09-17) Poly is the only second opinion;
          // the sportsbook one (xcheck_total) went with it.
          //
          // Poly is a prediction market, not the sportsbook that arm
          // replaced, so the comparison is LOGGED (arm=poly, NOFLAG) and
          // writes no flag.
          //
          // The ladder and the rung cascade move ABOVE the Kalshi skip so
          // poly_total is populated on every quoted game. In-memory only;
          // nothing persists poly_*.
          const ladder = Array.isArray(p.totals_ladder) ? p.totals_ladder : [];
          if (ladder.length === 0) {
            skippedNoLadder++;
            continue;
          }
          // RUNG-PICK CASCADE, ANCHOR ON KALSHI. (2026-09-06)
          //
          // Was: anchor on o.unabated_total. Moved to Kalshi's own line for
          // the same game, the same line by a source that survives: over the
          // 30 days to 2026-09-06 market_total == unabated_total on 422 of
          // 422 rows. Both anchors ran side by side ([poly-anchor-ab]) until
          // the removal gate was met on the 2026-09-16 slate -- phi-nym and
          // det-cws priced=yes agree=yes via liquidity_fallback, ath-tb and
          // sd-col kalshi_exact. The old arm was deleted with the fetch
          // (2026-09-17).
          const pickFrom = (anchorLine, exactTier, nearTier) => {
            if (anchorLine == null) return { rung: null, tier: null };
            const exact = ladder.find(r => Math.abs(r.strike - anchorLine) < 0.001);
            if (exact) return { rung: exact, tier: exactTier };
            let best = null, bestDist = Infinity;
            for (const r of ladder) {
              const d = Math.abs(r.strike - anchorLine);
              if (d < bestDist) { best = r; bestDist = d; }
            }
            if (best && bestDist <= 0.5) return { rung: best, tier: nearTier };
            return { rung: null, tier: null };
          };

          // ANCHOR SOURCE CASCADE. (2026-09-08)
          //
          // #365 read the Kalshi line ONLY from this pass's fetch. On the
          // 2026-09-08 3PM PT pass getKalshiMlbTotals returned zero rows,
          // so kalshiLineByGid was never populated -- the map is filled
          // inside the `else` branch of `if (!kalshiTotals.length)` -- and
          // every row logged kalshi_line=- and fell to liquidity_fallback.
          // Two of fifteen then disagreed with the old unabated anchor
          // (cle-bal and tex-sea, 7.5 vs 8.5).
          //
          // That is a real defect, not a data quirk: an anchor that exists
          // only when the same pass's Kalshi fetch succeeds is not a
          // replacement for unabated_total, which was never NULL in 30
          // days. PR 3 would have shipped a regression on any pass where
          // Kalshi came back empty.
          //
          // So the anchor falls back to the PERSISTED Kalshi line for the same
          // game. Same book, same slate, same line; only the pass differs. It
          // also covers the case where KALSHI_DIRECT_TOTALS_ENABLED is off
          // entirely, which the same-pass map cannot.
          //
          // THE PERSISTED READ IS kalshi_anchor_total, NOT total_source.
          // (2026-09-17) It was `total_source === 'kalshi' AND market_total`,
          // and THIS BLOCK is what erased it: pricing a game from the
          // persisted line writes total_source='polymarket', so the NEXT
          // Kalshi-silent pass found no anchor and fell to the most-liquid
          // rung -- moving a priced line with no market reason. The test's
          // sea-ath case went 9.5 -> 8.5 on exactly that path.
          // kalshi_anchor_total is written only by a Kalshi-priced pass and
          // never cleared by another source, so a Poly pass cannot lose it.
          let kalshiLine = kalshiLineByGid.has(p.game_id)
            ? kalshiLineByGid.get(p.game_id) : null;
          let kalshiLineSrc = kalshiLine != null ? 'pass' : null;
          if (kalshiLine == null && existing && existing.kalshi_anchor_total != null) {
            kalshiLine = existing.kalshi_anchor_total;
            kalshiLineSrc = 'persisted';
          }
          const nw = pickFrom(kalshiLine, 'kalshi_exact', 'kalshi_nearest');

          let picked = nw.rung, anchorTier = nw.tier;
          if (!picked) {
            let best = null, bestLiq = -1;
            for (const r of ladder) {
              const liq = r.market_liquidity_clob != null ? r.market_liquidity_clob : 0;
              if (liq > bestLiq) { best = r; bestLiq = liq; }
            }
            picked = best;
            anchorTier = 'liquidity_fallback';
          }
          if (!picked) {
            skippedNoLadder++;
            continue;
          }

          // ONE LINE PER QUOTED GAME, greppable as [poly-anchor-row]. It
          // replaces the [poly-anchor-ab] OLD-vs-NEW line, whose OLD arm
          // (unabated_total) went with the fetch. priced= says whether Poly
          // owns the total: #367 moved the Kalshi-primary skip BELOW this
          // point so poly_total is recorded on every quoted game, so this
          // line also runs on rows Poly does not price. Only priced=yes
          // rows can mis-price.
          const willPrice = o.market_total == null;
          rowLines++;
          console.log('[poly-anchor-row] ' + p.game_id
            + '  anchor=' + anchorTier + ':' + picked.strike
            + '  kalshi_line=' + (kalshiLine == null ? '-' : kalshiLine)
            + '(' + (kalshiLineSrc || 'none') + ')'
            + '  priced=' + (willPrice ? 'yes' : 'no'));

          // NO ANCHOR ON A ROW WE ARE ABOUT TO PRICE is the condition that
          // made 2026-09-08 look fine in aggregate while two rows moved.
          // It must not be silent: liquidity is a last resort, not a
          // reference, and with Unabated gone there is no other reference.
          if (willPrice && anchorTier === 'liquidity_fallback') {
            noAnchorPriced++;
            console.warn('[poly-anchor] NO KALSHI ANCHOR for ' + p.game_id
              + ' — pricing from the highest-liquidity rung (' + picked.strike + ').'
              + ' Kalshi returned no line this pass and none is persisted for the'
              + ' date. This is the case that silently moved cle-bal and tex-sea'
              + ' on 2026-09-08.');
          }

          const overAskC  = parseFloat(picked.over_price_str);
          const underAskC = parseFloat(picked.under_price_str);
          const overMl  = polyFeeAdjustAmerican(overAskC);
          const underMl = polyFeeAdjustAmerican(underAskC);
          if (overMl == null || underMl == null) {
            skippedFeeFail++;
            continue;
          }

          // Poly's view, recorded for the divergence comparison whether or
          // not Poly ends up owning market_total.
          o.poly_total       = picked.strike;
          o.poly_over_price  = overMl;
          o.poly_under_price = underMl;

          // Kalshi wrote first — only fill market_total when it left it NULL.
          if (o.market_total != null) {
            skippedHaveKalshi++;
            continue;
          }

          o.market_total = picked.strike;
          o.over_price   = overMl;
          o.under_price  = underMl;
          o.total_source = 'polymarket';
          anchorCounts[anchorTier] = (anchorCounts[anchorTier] || 0) + 1;
          passStats.polyAnchor[anchorTier === 'liquidity_fallback' ? 'liquidity_fallback' : kalshiLineSrc]++;
          wrote++;
          console.log('[odds] Poly-direct totals: ' + p.game_id
            + ' anchor=' + anchorTier
            + ' strike=' + picked.strike
            + ' over/under=' + overMl + '/' + underMl);
        }

        // FULL SLATE ACCOUNTING. (2026-09-09)
        //
        // The per-row line lives inside this loop, which iterates polyRows --
        // games POLY QUOTED. On the 2026-09-08 3PM slate that produced 10
        // lines against 13 games in oddsRaw, and the 3 missing ones were
        // read as "the rows where the anchor decides a price". They are
        // not: a game Poly never quoted is a game Poly never prices.
        //
        // But that had to be INFERRED from two log lines that do not
        // mention each other, which is the actual defect. Every game in
        // oddsRaw now appears exactly once, either as a [poly-anchor-row]
        // line above or as a [poly-anchor-none] line here with the reason
        // it produced none. 13 games in, 13 lines out.
        const quoted = new Set(polyRows.map(p => p.game_id).filter(Boolean));
        for (const o of oddsRaw) {
          if (quoted.has(o.game_id)) continue;
          const ex = q.getGameById.get(dateStr, o.game_id);
          const why = (ex && ex.odds_locked_at) ? 'locked'
            : (o.market_total != null ? 'kalshi priced it; Poly did not quote'
                                      : 'NO TOTAL FROM ANY SOURCE');
          console.log('[poly-anchor-none] ' + o.game_id
            + '  no Poly quote  priced=' + (o.market_total != null ? 'yes' : 'no')
            + '  total_source=' + (o.total_source || '-')
            + '  market_total=' + (o.market_total == null ? '-' : o.market_total)
            + '  reason=' + why);
          if (o.market_total == null) noTotalAnySource++;
        }
        if (noTotalAnySource) {
          console.warn('[poly-anchor] ' + noTotalAnySource + ' game(s) on ' + dateStr
            + ' have NO total from Kalshi or Poly. Totals signals are suppressed'
            + ' for them regardless of the anchor -- total_source has only ever'
            + ' been kalshi or polymarket.');
        }

        console.log('[odds] Poly-direct totals: ' + wrote + ' game(s) written'
          + ' [anchors: kalshi_exact=' + (anchorCounts.kalshi_exact || 0)
          + ', kalshi_nearest=' + (anchorCounts.kalshi_nearest || 0)
          + ', liquidity_fallback=' + (anchorCounts.liquidity_fallback || 0) + ']'
          + (noAnchorPriced ? ' *** ' + noAnchorPriced + ' PRICED WITH NO KALSHI ANCHOR ***' : '')
          + ' [slate: ' + oddsRaw.length + ' games, ' + rowLines + ' row lines, ' + noTotalAnySource + ' with no total]'
          + (skippedLocked ? ', ' + skippedLocked + ' locked (skipped)' : '')
          + (skippedHaveKalshi ? ', ' + skippedHaveKalshi + ' had Kalshi (skipped)' : '')
          + (skippedNoLadder ? ', ' + skippedNoLadder + ' no ladder/rung (skipped)' : '')
          + (skippedFeeFail ? ', ' + skippedFeeFail + ' fee-adj degenerate (skipped)' : ''));
      } catch (e) {
        console.warn('[odds] Poly-direct totals override failed (non-fatal, falling through): ' + e.message);
      }
    }

    // ====================================================================
    // Coverage instrumentation. Permanent visibility into which scheduled
    // games are still missing market_*_ml OR market_total after every
    // override (Kalshi ML, Poly ML, Kalshi totals, Poly totals) has run.
    // Complements the per-block WARN lines with a single slate-level
    // summary that's grep-friendly. Any [odds-coverage] MISS line is a
    // scheduled game the model can't emit that signal on.
    //
    // Two dimensions tracked independently: a game can have ML but no
    // total, or vice versa (rare but possible when only one source
    // covers).
    // ====================================================================
    {
      const mlMisses     = oddsRaw.filter(o => o.market_away_ml == null || o.market_home_ml == null);
      const totalsMisses = oddsRaw.filter(o => o.market_total == null);
      console.log('[odds-coverage] ' + dateStr + ': ML '
        + (oddsRaw.length - mlMisses.length) + '/' + oddsRaw.length
        + ', totals ' + (oddsRaw.length - totalsMisses.length) + '/' + oddsRaw.length
        + ' scheduled games have populated fields');
      for (const o of mlMisses) {
        console.warn('[odds-coverage] ML MISS ' + dateStr + '/' + o.game_id
          + ' — market_away_ml=' + o.market_away_ml
          + ' market_home_ml=' + o.market_home_ml);
      }
      for (const o of totalsMisses) {
        console.warn('[odds-coverage] TOTALS MISS ' + dateStr + '/' + o.game_id
          + ' — market_total=' + o.market_total);
      }
    }

    const result = processOddsArray(dateStr, oddsRaw, settings, { dhFlagByGid: _dhFlagByGid });
    const updated = result.updated;
    const sourceLabel = result.source;
    // PER-PASS ANCHOR SUMMARY. (2026-09-17) With Unabated gone there is no
    // reference line besides Kalshi's, so how often a total was priced
    // WITHOUT one is the number to watch. It goes into the cron_log
    // message as well as the log, because cron_log is the only place a
    // per-pass count survives -- Render logs roll, and nothing else
    // persists which anchor path priced a row.
    const _pa = passStats.polyAnchor, _kr = passStats.kalshiRung;
    const _anchorTxt = 'poly totals by anchor: kalshi pass=' + _pa.pass + ' persisted=' + _pa.persisted
      + ' liquidity_fallback=' + _pa.liquidity_fallback
      + '; kalshi totals rung: persisted=' + _kr.persisted + ' auto=' + _kr.auto;
    console.log('[odds] pass summary ' + dateStr + ': updated ' + updated + '; ' + _anchorTxt
      + (_pa.liquidity_fallback ? '   *** ' + _pa.liquidity_fallback + ' PRICED WITH NO KALSHI ANCHOR ***' : ''));
    q.logCron.run('odds', dateStr, 'success', 'Updated ' + updated + ' game(s) from ' + sourceLabel
      + ' [' + _anchorTxt + ']', updated);

    // Tail refresh (feat/upsert-signal-refresh, 2026-07-08). After the
    // odds cron persists fresh market_*_ml into game_log, re-anchor
    // bet_signals.market_line/edge_pct for every active unlocked ML row
    // on this dateStr against the venue winner net. Staleness guard +
    // T-10 freeze + per-bet freeze all enforced inside
    // refreshSignalBaselines. Non-fatal on failure — odds cron already
    // succeeded before this ran.
    try {
      const stats = await refreshSignalBaselines(dateStr, settings);
      console.log('[odds-tail-refresh] ' + dateStr + ' → ' + JSON.stringify(stats));
    } catch (e) {
      console.warn('[odds-tail-refresh] ' + dateStr + ' failed (non-fatal): ' + e.message);
    }

    // Chained morning-capture attempt. Kalshi posts D+1 spread
    // markets mid-afternoon on D-1 (~14:30-21:30 UTC, observed),
    // so the 7:30AM PT D+1 cron is structurally too early — it
    // ALWAYS finds zero spread-eligible games. Hooking morning
    // capture onto every successful odds-job pass makes it
    // first-eligible-lock at the first odds run AFTER Kalshi
    // posts a given game's market. The 7:30AM cron stays as-is
    // (it opens the lock window and is a harmless extra attempt).
    //
    // Idempotent: generateMorningCapture's existsMorningSignalForGame
    // check skips already-locked games. Recursion-safe: this only
    // fires when opts.skipChainedMorningCapture is falsy, and the
    // runMorningCaptureJob's own internal runOddsJob call sets it
    // true (see further down this file). Try/catch'd so a capture
    // failure can never undo a successful odds-job run.
    if (!opts.skipChainedMorningCapture) {
      try {
        const cap = await runMorningCaptureJob(dateStr);
        const locked = (cap && cap.morning && cap.morning.written) || 0;
        console.log('[morning-capture] chained: ' + locked + ' locked'
          + ' for ' + dateStr + ' (' + sourceLabel + ' odds-job)');
      } catch (e) {
        console.warn('[morning-capture] chained call failed for ' + dateStr
          + ' (non-fatal): ' + (e && e.message));
      }
    }

    return { success: true, updated, date: dateStr };
  } catch(err) {
    console.error('[odds-job]', err.message);
    q.logCron.run('odds', dateStr, 'error', err.message, 0);
    return { success: false, error: err.message };
  }
}

// Morning empirical-spread capture for D+1.
//
// Sequence for a target date D+1 (= the slate being captured):
//   1. ensure the morning_capture_state lock-window row exists
//      (records opened_at; INSERT OR IGNORE so re-invocations don't
//      shift the window).
//   2. runLineupJob(D+1) -> runWeatherJob(D+1) -> runOddsJob(D+1).
//      This sequence mirrors the 8PM tomorrow-slate prefetch and
//      is what makes the morning capture FRESH (against current
//      projected lineups + current odds) rather than against the
//      stale 11pm prior-evening snapshot. runOddsJob also writes
//      capture_track='gametime' as a side effect (its existing
//      block); that's harmless — gametime is supposed to update
//      every refresh, and we want the morning lock to capture the
//      EXACT same prices runOddsJob just observed.
//   3. generateMorningCapture — engine returns only games NOT
//      already morning-locked; persists them with
//      capture_track='morning'. First-eligible wins; subsequent
//      calls leave already-locked games untouched.
//
// Non-fatal at each step. Returns a status object so the manual
// endpoint can surface what happened.
async function runMorningCaptureJob(dateStr) {
  if (!dateStr) dateStr = tomorrowStr();
  const summary = {
    success: false,
    date: dateStr,
    opened_at: null,
    refresh: { lineups: null, weather: null, odds: null },
    morning: { written: 0, outcomeRows: 0, skipped: 0 },
  };
  try {
    // (1) Lock-window state. Set opened_at to the current
    // PT-anchored timestamp. INSERT OR IGNORE so a second invocation
    // on the same date leaves the original opened_at intact.
    // [tz cutover: 2026-06-08] — opened_at was UTC before this fix.
    const openedAt = nowPtIso();
    q.upsertMorningCaptureState.run(dateStr, openedAt);
    const state = q.getMorningCaptureState.get(dateStr);
    summary.opened_at = state ? state.opened_at : openedAt;

    // (2) Sequential refresh chain. Each step is independently
    // try/caught — a Kalshi hiccup must not stop the lineup pull
    // from running, etc.
    try {
      const r = await runLineupJob(dateStr);
      summary.refresh.lineups = r && r.gamesUpdated != null ? r.gamesUpdated : (r || null);
    } catch (e) { console.error('[morning-capture] lineups failed:', e && e.message); }
    try {
      const r = await runWeatherJob(dateStr);
      summary.refresh.weather = r && r.updated != null ? r.updated : (r || null);
    } catch (e) { console.error('[morning-capture] weather failed:', e && e.message); }
    try {
      // skipChainedMorningCapture: prevent recursion. runOddsJob
      // chains a runMorningCaptureJob call onto its tail on every
      // other invocation; we're already INSIDE runMorningCaptureJob
      // here, so suppress the chain or runMorningCaptureJob would
      // re-enter via runOddsJob's tail and loop indefinitely.
      const r = await runOddsJob(dateStr, { skipChainedMorningCapture: true });
      summary.refresh.odds = r && r.updated != null ? r.updated : (r || null);
    } catch (e) { console.error('[morning-capture] odds failed:', e && e.message); }

    // (2b) Explicit model-line rescore for every D+1 game.
    //
    // runOddsJob normally invokes processGameSignals per game (which
    // writes model_home_ml / model_away_ml / model_total onto
    // game_log) inside processOddsArray — but only for games whose
    // oddsRaw rows came back from Unabated/OddsAPI. At 7:30AM PT on
    // day D for D+1, those upstreams typically don't have D+1 markets
    // posted yet (Kalshi posts D+1 spreads around 14:48 PT on D), so
    // oddsRaw is empty, processGameSignals never fires per game, and
    // model_* on game_log stay NULL. generateMorningCapture's
    // eligibility query (empirical-spread-edge.js:339-348) then drops
    // every D+1 game because model_home_ml IS NULL — empty capture,
    // not the bug the rest of the chain looked like it should have
    // fixed.
    //
    // Force model lines onto every D+1 game in game_log regardless
    // of upstream odds coverage. processGameSignals is the same
    // function the rest of the codebase uses for this purpose; we
    // simply call it directly here per game so the morning capture
    // never depends on an Unabated/OddsAPI hit. No new ingest path —
    // we reuse the existing one, satisfying the "do not write a
    // parallel ingest" constraint.
    let rescored = 0;
    try {
      const games = q.getGamesByDate.all(dateStr);
      const wobaIdx = getWobaIndex();
      const settings = getSettings();
      for (const g of games) {
        try {
          processGameSignals(g, wobaIdx, settings);
          rescored++;
        } catch (e) {
          console.warn('[morning-capture] model rescore failed for ' + g.game_id
            + ' (non-fatal): ' + (e && e.message));
        }
      }
      console.log('[morning-capture] model rescored ' + rescored + '/' + games.length
        + ' D+1 game(s) for ' + dateStr);
    } catch (e) {
      console.error('[morning-capture] model rescore loop failed:', e && e.message);
    }
    summary.refresh.model_rescored = rescored;

    // (3) Morning capture proper. Engine drops games already
    // locked; what remains lands with capture_track='morning' and
    // the per-pass generatedAt timestamp. PT-anchored.
    // [tz cutover: 2026-06-08]
    const generatedAt = nowPtIso();
    const result = empiricalSpreadEdge.generateMorningCapture(db, q, dateStr, generatedAt);
    summary.morning.written     = result.persisted.written;
    summary.morning.outcomeRows = result.persisted.outcomeRows;
    summary.morning.skipped     = result.skipped.length;
    console.log('[morning-capture] ' + dateStr + ': ' + summary.morning.written
      + ' newly-locked game(s), ' + summary.morning.skipped + ' already-locked, '
      + summary.morning.outcomeRows + ' outcome rows at ' + generatedAt);

    // (3b) Market capture (ML + totals) — feat/morning-capture-ml-totals.
    // Parallel to the spread capture above. Eligibility is per-
    // market_type (ML can lock at 7:35am while totals wait for weather-
    // dependent posting at 3pm — the brief's partial-posting reality).
    // existsMorningMarketCapture inside the engine first-eligible-locks
    // each game/market_type independently; re-invocations are no-ops
    // for already-locked entries. Same shared generatedAt as the
    // spread capture above so grouping by batch is consistent.
    try {
      const empiricalMarketCapture = require('./empirical-market-capture');
      const mc = empiricalMarketCapture.generateMarketCapture(
        db, q, dateStr, 'morning', generatedAt);
      summary.morning.market_written = mc.written;
      summary.morning.market_by_type = mc.byType;
      console.log('[morning-capture] market: wrote ' + mc.written
        + ' row(s) (by_type=' + JSON.stringify(mc.byType) + ') for ' + dateStr);
    } catch (e) {
      console.warn('[morning-capture] market capture failed for ' + dateStr
        + ' (non-fatal): ' + (e && e.message));
    }
    q.logCron.run('morning-capture', dateStr, 'success',
      summary.morning.written + ' locked, ' + summary.morning.skipped + ' skipped',
      summary.morning.written);
    summary.success = true;
    return summary;
  } catch (err) {
    console.error('[morning-capture]', err.message);
    try { q.logCron.run('morning-capture', dateStr, 'error', err.message, 0); } catch (_) {}
    summary.error = err.message;
    return summary;
  }
}


// Identify the most likely bulk-guy on `team` for an opener-led game on
// `date`. Replaced the freshest-last-appearance heuristic (which picked
// Martinez over Scholtens for TB on 2026-05-02 because Martinez happened
// to start more recently — exactly backwards) with the scored ranking
// approved alongside PR A's data capture.
//
// Per-candidate score:
//   +5  ≥1 outing in last 30d with was_starter=0 AND innings_pitched ≥ 3
//       (long-relief pattern — the bulk-guy signature)
//   +3  most recent appearance was was_starter=0 (last role was relief)
//   +2  avg innings_pitched over last 5 outings ∈ [3.5, 5.5] (bulk-guy IP range)
//   +1  days-rested ∈ [4, 6] (rotation-style rest)
//   -2  most recent was was_starter=1 AND avg IP last-5 > 5.5
//       (regular-starter signature — actively penalize so true SPs don't
//       sneak in via a single misclassified relief outing)
//
// Threshold: top score must reach 5 to be picked; below that, return
// null (spec's "do not guess; UI shows BULK GUY UNKNOWN with manual
// override"). Tiebreak on most recent long-relief outing date —
// freshest swingman wins.
//
// Note on date windows: long_relief detection uses last 30d (recent
// pattern matters); last_was_relief / sp_signature / days_rested use
// the absolute most recent appearance regardless of date; avg IP uses
// the last 5 outings regardless of date. This way a candidate with
// only old data still gets meaningful signals where applicable.
function identifyBulkGuy(team, date, openerName) {
  const fgSPs = db.prepare(
    "SELECT mlb_id, player_name FROM pitcher_fg_role WHERE team=? AND role='SP'"
  ).all(team);
  if (!fgSPs.length) return null;

  // Filter: not the opener, not scheduled to start in the next 2 days.
  const nextDate = (d, plus) => {
    const t = new Date(d + 'T00:00:00Z');
    t.setUTCDate(t.getUTCDate() + plus);
    return t.toISOString().slice(0, 10);
  };
  const tomorrow = nextDate(date, 1);
  const dayAfter = nextDate(date, 2);
  const scheduled = new Set();
  for (const r of db.prepare(
    "SELECT away_sp, home_sp FROM game_log WHERE game_date IN (?, ?) AND COALESCE(is_removed, 0) = 0"
  ).all(tomorrow, dayAfter)) {
    if (r.away_sp) scheduled.add(r.away_sp);
    if (r.home_sp) scheduled.add(r.home_sp);
  }
  const candidates = fgSPs.filter(p =>
    p.player_name !== openerName && !scheduled.has(p.player_name)
  );
  if (!candidates.length) return null;

  const dateMs = Date.parse(date + 'T00:00:00Z');
  const thirtyDaysAgo = new Date(dateMs - 30 * 86400000).toISOString().slice(0, 10);
  const recent30Stmt = db.prepare(
    "SELECT game_date, was_starter, innings_pitched FROM pitcher_game_log " +
    "WHERE pitcher_mlb_id = ? AND game_date >= ? AND game_date < ? " +
    "ORDER BY game_date DESC"
  );
  const mostRecentStmt = db.prepare(
    "SELECT game_date, was_starter, innings_pitched FROM pitcher_game_log " +
    "WHERE pitcher_mlb_id = ? AND game_date < ? " +
    "ORDER BY game_date DESC LIMIT 1"
  );
  const last5Stmt = db.prepare(
    "SELECT game_date, was_starter, innings_pitched FROM pitcher_game_log " +
    "WHERE pitcher_mlb_id = ? AND game_date < ? " +
    "ORDER BY game_date DESC LIMIT 5"
  );

  for (const c of candidates) {
    if (c.mlb_id == null) {
      c.score = 0; c.signals = ['no_mlb_id']; c._tieKey = ''; continue;
    }
    const recent30   = recent30Stmt.all(c.mlb_id, thirtyDaysAgo, date);
    const mostRecent = mostRecentStmt.get(c.mlb_id, date);
    const last5      = last5Stmt.all(c.mlb_id, date);

    let score = 0;
    const signals = [];

    if (recent30.some(o => o.was_starter === 0 && (o.innings_pitched || 0) >= 3)) {
      score += 5; signals.push('+5 long_relief_pattern');
    }
    if (mostRecent && mostRecent.was_starter === 0) {
      score += 3; signals.push('+3 last_was_relief');
    }
    let avgIp = null;
    if (last5.length > 0) {
      avgIp = last5.reduce((s, o) => s + (o.innings_pitched || 0), 0) / last5.length;
      if (avgIp >= 3.5 && avgIp <= 5.5) {
        score += 2; signals.push('+2 avg_ip_' + avgIp.toFixed(2));
      }
      if (mostRecent && mostRecent.was_starter === 1 && avgIp > 5.5) {
        score -= 2; signals.push('-2 sp_signature_avgip_' + avgIp.toFixed(2));
      }
    }
    let daysRested = null;
    if (mostRecent && mostRecent.game_date) {
      daysRested = Math.floor((dateMs - Date.parse(mostRecent.game_date + 'T00:00:00Z')) / 86400000);
      if (daysRested >= 4 && daysRested <= 6) {
        score += 1; signals.push('+1 days_rest_' + daysRested);
      }
    }
    // Tiebreak key: most recent long-relief outing date in the 30d window
    // (empty string sorts last so candidates with no long-relief lose ties).
    const lastLongRelief = recent30.find(o => o.was_starter === 0 && (o.innings_pitched || 0) >= 3);
    c._tieKey = lastLongRelief ? lastLongRelief.game_date : '';
    c.score = score;
    c.signals = signals;
    console.log('[bulk-guy-score] ' + team + ' ' + c.player_name
      + ': score=' + score + ' [' + signals.join(', ') + ']'
      + ' avg_ip_last5=' + (avgIp != null ? avgIp.toFixed(2) : 'n/a')
      + ' last_app=' + (mostRecent ? mostRecent.game_date : 'n/a')
      + ' rest=' + (daysRested != null ? daysRested + 'd' : 'n/a'));
  }

  candidates.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    return (b._tieKey || '').localeCompare(a._tieKey || '');
  });
  const top = candidates[0];
  if (!top || top.score < 5) {
    console.log('[bulk-guy-score] ' + team + ': top='
      + (top ? top.player_name + ' (' + top.score + ')' : 'none')
      + ' below threshold 5 → leaving bulk_guy NULL');
    return null;
  }
  console.log('[bulk-guy-score] ' + team + ': picked ' + top.player_name + ' (score=' + top.score + ')');
  return top.player_name;
}

// Per-game opener detection. Writes is_opener_game_{side},
// bulk_guy_{side}, opener_planned_batters_{side}, opener_detected_at on
// each game_log row for `date`. Detection per side:
//
//   Primary signal — the probable SP is classified RP or CL by FG.
//   Confirming   — recent pitcher_game_log shows avg pitches < 30
//                  over the last 10 outings (proxy for "<2 IP",
//                  since pitches is what we record).
//
// When both signals fire, mark is_opener_game_{side}=1 and try to
// identify the bulk-guy. If we can't pick one confidently, leave
// bulk_guy_{side} NULL so the UI can show "BULK GUY UNKNOWN" with a
// manual-override button rather than guessing.
//
// opener_override rows always win — when one exists for (date, game_id,
// side), its values are written verbatim and detection skips.
//
// This function is purely additive in Phase 1: no signal-generation
// path reads is_opener_game_* yet, so the v3 cohort is not tainted.
async function detectOpeners(dateStr) {
  const games = q.getGamesByDate.all(dateStr);
  if (!games.length) {
    console.log('[opener-detect] no games for ' + dateStr);
    return { date: dateStr, detected: 0, unknown_bulk: 0 };
  }
  // Build the F4 index once for this date (used for opener+bulk role
  // forecasts after detection settles which pitcher is which).
  const settings = getSettings();
  let spStartIndex = null;
  try {
    spStartIndex = buildSpStartIndex(db, settings);
  } catch (e) {
    console.warn('[opener-detect] F4 index build failed (forecasts skipped): ' + e.message);
  }
  const rosterLookup = db.prepare("SELECT mlb_id FROM team_rosters WHERE team=? AND player_name=?");
  // Fallback resolver: pitcher_game_log keeps a (team, pitcher_name,
  // pitcher_mlb_id) row for every pitching appearance. A pitcher called
  // up after the most recent runRosterJob hasn't landed in team_rosters
  // yet, but the moment they appear in a box score they're in this
  // table. Pull the team's distinct (id, name) pairs and let the JS
  // resolver below do the normalized-name match.
  // pitcher_game_log uses statsapi-style team abbrs for two clubs
  // (WSH for the Nationals, AZ for the Diamondbacks), while game_log /
  // team_rosters use the post-normalization app convention (WAS, ARI).
  // Verified by distinct-team scan against the local DB. Without this
  // map the fallback would query `team='WAS'` and miss every Poulin /
  // WAS-bullpen row that exists under 'WSH'. The IN (?, ?) below always
  // gets two values — when no alias applies, both slots receive the
  // same value (harmless dedup at the SQL level).
  //
  // Other potentially-divergent abbrs:
  //  - OAK / ATH: pitcher_game_log uses ATH only (no OAK rows observed
  //    in current data — verified). game_log uses ATH. No alias needed.
  //  - Other 28 teams: identical between the tables.
  const TEAM_ALIAS_PGL = { WAS: 'WSH', ARI: 'AZ' };
  const gameLogLookup = db.prepare(
    "SELECT DISTINCT pitcher_mlb_id, pitcher_name FROM pitcher_game_log "
    + "WHERE team IN (?, ?) AND pitcher_mlb_id IS NOT NULL"
  );

  // Resolve a pitcher's mlb_id by team + name. Two-tier:
  //   1. team_rosters exact match (existing behavior, fastest path).
  //   2. pitcher_game_log normalized-name match within the team —
  //      catches recently-called-up pitchers who aren't in team_rosters
  //      yet (e.g. PJ Poulin called up 5/24, not in team_rosters but
  //      mlb_id 676571 reachable via pitcher_game_log entries).
  //
  // Name normalization mirrors _spNamesMatch (~line 1493 in this file
  // used by the sp_source_conflict detector): stripSfx(normName(...))
  // for full-string equality first, then a last-name + first-initial
  // fallback so "P.J. Poulin" matches "PJ Poulin" and "Acuna Jr." would
  // match "Acuna".
  //
  // Constrained to the requested team so a same-named pitcher on a
  // different team can't poison the resolution. Multiple matches on
  // the same team → return null (prefer no resolution to a wrong one);
  // a warn line surfaces the ambiguity in logs.
  const resolveMlbId = (team, pitcherName) => {
    if (!team || !pitcherName) return null;
    const r = rosterLookup.get(team, pitcherName);
    if (r) return r.mlb_id;
    // Roster missed — try pitcher_game_log by normalized name. Query
    // both team spellings (app convention + statsapi alias, e.g.
    // 'WAS' + 'WSH') so the lookup is robust to which convention the
    // log rows happen to use.
    const targetNorm = stripSfx(normName(pitcherName));
    if (!targetNorm) return null;
    const altTeam = TEAM_ALIAS_PGL[team] || team;
    const candidates = gameLogLookup.all(team, altTeam);
    if (!candidates.length) return null;
    const matchedIds = new Set();
    let matchKind = null;
    let firstMatchName = null;
    // Pass 1: full-string normalized equality.
    for (const c of candidates) {
      if (!c.pitcher_name) continue;
      if (stripSfx(normName(c.pitcher_name)) === targetNorm) {
        matchedIds.add(c.pitcher_mlb_id);
        if (!firstMatchName) firstMatchName = c.pitcher_name;
        matchKind = 'exact-norm';
      }
    }
    // Pass 2: last-name + first-initial (only if pass 1 produced nothing).
    if (matchedIds.size === 0) {
      const ta = targetNorm.split(' ');
      if (ta.length >= 2) {
        const tLast = ta[ta.length - 1];
        const tInit = ta[0][0];
        for (const c of candidates) {
          if (!c.pitcher_name) continue;
          const ca = stripSfx(normName(c.pitcher_name)).split(' ');
          if (ca.length < 2) continue;
          if (ca[ca.length - 1] === tLast && ca[0][0] === tInit) {
            matchedIds.add(c.pitcher_mlb_id);
            if (!firstMatchName) firstMatchName = c.pitcher_name;
            matchKind = 'last+initial';
          }
        }
      }
    }
    if (matchedIds.size === 1) {
      const mlbId = [...matchedIds][0];
      console.log('[forecast-fallback] ' + team + '/' + pitcherName
        + ' not in team_rosters → resolved via pitcher_game_log: '
        + firstMatchName + ' (mlb_id=' + mlbId + ', match=' + matchKind + ')');
      return mlbId;
    }
    if (matchedIds.size > 1) {
      console.warn('[forecast-fallback] ' + team + '/' + pitcherName
        + ' ambiguous in pitcher_game_log (' + matchedIds.size
        + ' candidates) — returning null to avoid wrong-pitcher match');
    }
    return null;
  };

  const forecastForName = (pitcherName, team, role) => {
    if (!pitcherName || !team || !spStartIndex) return null;
    const mlbId = resolveMlbId(team, pitcherName);
    const out = forecastSpIP({
      index: spStartIndex,
      pitcherMlbId: mlbId,
      gameDate: dateStr,
      settings,
      role: role || 'start',
    });
    if (out.source === 'fallback') return null;
    return out.forecast;
  };
  // Team for a (date, gameId, side), used to resolve a bulk pitcher's id
  // on the auto-detection path where the caller has no team in hand.
  const _teamFor = (date, gameId, side) => {
    const r = q.getGameById ? q.getGameById.get(date, gameId) : null;
    return r ? (side === 'away' ? r.away_team : r.home_team) : null;
  };
  const writeDetection = (date, gameId, side, isOpener, bulkGuy, plannedBatters, tandemSubtype, bulkId, bulkHand) => {
    // side comes from a closed { 'away', 'home' } enum below — safe to
    // splice into the column name. NEVER widen this to user input.
    //
    // game_type derives from (isOpener, bulkGuy) — single source of
    // truth so the auto-detection path and the manual-override path
    // (which both flow through here) keep the column current with no
    // separate code branch:
    //   isOpener && bulkGuy   → 'opener'        (3-way model split)
    //   isOpener && !bulkGuy  → 'bullpen_game'  (0.15 opener + 0.85 BP)
    //   !isOpener             → 'standard'      (existing path)
    //
    // tandemSubtype (feat/sp-sp-tandem-forecast-split, 2026-07-04) is
    // an OPTIONAL further refinement written alongside game_type:
    //   'sp_sp' → both opener AND bulk are RR-fresh rotation SPs.
    //             model.js buildOpenerOpts uses the forecast-driven
    //             split formula instead of opener-class anchors.
    //   null    → classic opener / bullpen_game / standard.
    //             model.js falls through to the existing anchor path.
    const gameType = isOpener
      ? (bulkGuy ? 'opener' : 'bullpen_game')
      : 'standard';
    const subtypeCol = 'tandem_subtype_' + side;
    // bulk_guy_{side}_id / _hand travel with the name.
    // (feat/roster-pitcher-picker, 2026-09-19)
    //
    // bulkId/bulkHand are the picker's values when a manual override
    // supplied them; on the auto-detection path they are undefined and
    // we resolve the id through the SAME resolveMlbId the forecast
    // already uses, so the stored id and the forecast's id can never
    // disagree. Hand is left NULL on the auto path -- resolveMlbId gives
    // an id, not a handedness, and inventing one would be worse than the
    // null (services/model.js still defaults the bulk hand to 'R'; that
    // is the next PR, measured on its own).
    //
    // Written unconditionally so a cleared bulk clears its id and hand
    // too. An id that outlives its name is the defect the game_log SP
    // columns already guard against (db/schema.js ~2470).
    const _bulkId = (bulkId !== undefined)
      ? bulkId
      : (bulkGuy ? resolveMlbId(side === 'away' ? _teamFor(date, gameId, 'away')
                                                : _teamFor(date, gameId, 'home'), bulkGuy) : null);
    const _bulkHand = (bulkHand !== undefined) ? bulkHand : null;
    const sql = "UPDATE game_log SET "
      + "is_opener_game_" + side + " = ?, "
      + "bulk_guy_" + side + " = ?, "
      + "bulk_guy_" + side + "_id = ?, "
      + "bulk_guy_" + side + "_hand = ?, "
      + "opener_planned_batters_" + side + " = ?, "
      + "game_type_" + side + " = ?, "
      + subtypeCol + " = ?, "
      + "opener_detected_at = datetime('now') "
      + "WHERE game_date = ? AND game_id = ?";
    db.prepare(sql).run(isOpener ? 1 : 0, bulkGuy,
      bulkGuy ? (_bulkId != null ? _bulkId : null) : null,
      bulkGuy ? (_bulkHand || null) : null,
      plannedBatters, gameType,
      tandemSubtype != null ? tandemSubtype : null, date, gameId);

    // After writing detection state, refresh the role-specific forecast
    // columns. The lineup-job's earlier upsertGame gated bulk_forecast_ip
    // on RotoWire-announced bulk only, which misses cases where opener
    // detection infers a bulk without RotoWire confirmation (e.g.
    // TOR-DET 5/16: bulk_guy_away='Eric Lauer' inferred but
    // bulk_guy_away_announced=null). Re-compute both forecast columns
    // here once bulk_guy is settled.
    //
    // Look up the row to get the SP name for the opener-role forecast
    // (the named SP IS the opener on opener-mode games).
    const row = q.getGameById ? q.getGameById.get(date, gameId) : null;
    if (!row) return;
    const team = side === 'away' ? row.away_team : row.home_team;
    const sp   = side === 'away' ? row.away_sp   : row.home_sp;
    const openerFc = isOpener ? forecastForName(sp, team, 'opener') : null;
    const bulkFc   = (isOpener && bulkGuy) ? forecastForName(bulkGuy, team, 'bulk') : null;
    try {
      const fcSql = "UPDATE game_log SET "
        + (side === 'away' ? "away_opener_forecast_ip = ?, away_bulk_forecast_ip = ? "
                           : "home_opener_forecast_ip = ?, home_bulk_forecast_ip = ? ")
        + "WHERE game_date = ? AND game_id = ?";
      db.prepare(fcSql).run(openerFc, bulkFc, date, gameId);
    } catch (e) {
      console.warn('[opener-detect] forecast persist failed: ' + e.message);
    }
  };

  let detectedCount = 0, unknownBulkCount = 0;
  for (const g of games) {
    for (const side of ['away', 'home']) {
      const team = side === 'away' ? g.away_team : g.home_team;
      const sp   = side === 'away' ? g.away_sp   : g.home_sp;

      // Manual override always wins. Detection logic skips entirely.
      const ov = q.getOpenerOverride.get(dateStr, g.game_id, side);
      if (ov) {
        // Piece 3 of feat/opener-name-override: when ov.opener_name is
        // set, pin it into away_sp/home_sp for this side BEFORE
        // writeDetection. writeDetection's tail (~line 2890) reads the
        // row back to compute the opener IP forecast, so updating the
        // SP first means the forecast resolves against the pinned name
        // (e.g. PJ Poulin's real ~1.1 IP from the pitcher_game_log
        // fallback) rather than whatever the lineup-job last wrote
        // (e.g. RotoWire's stale bulk-as-SP value).
        //
        // KNOWN LIMITATION (this commit only): a subsequent runLineupJob
        // SP-precedence merge (~line 1255) can overwrite away_sp back
        // to RotoWire's value. Piece 4 of this branch adds the
        // durability guard. Until that lands, the override only sticks
        // until the next lineup-job pass touches this row.
        if (ov.opener_name && typeof ov.opener_name === 'string') {
          // THE ID AND HAND GO WITH IT. (feat/roster-pitcher-picker,
          // 2026-09-19)
          //
          // This UPDATE used to write the name alone, so a pinned
          // pitcher inherited whatever away_sp_id the feed had left for
          // the pitcher he replaced -- the same defect the upsert's
          // away_sp_id CASE exists to prevent (db/schema.js ~2470),
          // reached by a path that never touches the upsert.
          //
          // opener_name_id is non-null whenever the operator picked from
          // the roster dropdown, and NULL on the free-text escape hatch
          // (off_roster=1) -- in which case the id is CLEARED, not
          // inherited, and the #406 name resolver takes over. Hand comes
          // from team_rosters.hand, which is why the R/L selector is
          // gone from the card.
          const _pinId = ov.opener_name_id != null ? ov.opener_name_id : null;
          const _pinHand = (ov.opener_name_hand === 'L' || ov.opener_name_hand === 'R'
                            || ov.opener_name_hand === 'S') ? ov.opener_name_hand : null;
          db.prepare(
            "UPDATE game_log SET "
              + (side === 'away' ? 'away_sp' : 'home_sp') + " = ?, "
              + (side === 'away' ? 'away_sp_id' : 'home_sp_id') + " = ?, "
              + (side === 'away' ? 'away_sp_hand' : 'home_sp_hand') + " = COALESCE(?, "
              + (side === 'away' ? 'away_sp_hand' : 'home_sp_hand') + ") "
            + "WHERE game_date=? AND game_id=?"
          ).run(ov.opener_name, _pinId, _pinHand, dateStr, g.game_id);
          console.log('[opener-detect] ' + g.game_id + '/' + side
            + ': override pinned opener_name=\'' + ov.opener_name + '\''
            + ' id=' + (_pinId != null ? _pinId : 'null')
            + (ov.off_roster ? ' OFF-ROSTER' : '')
            + ' (replaced ' + (sp || 'null') + ')');
        }
        writeDetection(
          dateStr, g.game_id, side,
          !!ov.is_opener,
          ov.bulk_guy || null,
          ov.planned_batters != null ? ov.planned_batters : null,
          undefined,
          // undefined, NOT null, when a pre-picker override carries a
          // bulk name with no id: undefined means "resolve it by name
          // like the auto path does", null means "there deliberately is
          // no id". Only off_roster=1 asserts the latter. The 3 legacy
          // rows written by the old prompt() have no id and are not
          // off-roster, so passing null here would have made an override
          // strictly worse than no override at all.
          ov.bulk_guy_id != null ? ov.bulk_guy_id : (ov.off_roster ? null : undefined),
          (ov.bulk_guy_hand === 'L' || ov.bulk_guy_hand === 'R' || ov.bulk_guy_hand === 'S')
            ? ov.bulk_guy_hand : null
        );
        if (ov.is_opener) {
          detectedCount++;
          if (!ov.bulk_guy) unknownBulkCount++;
          console.log('[opener-detect] ' + g.game_id + '/' + side + ': override applied — opener='
            + (ov.opener_name || sp || 'unknown') + ' → bulk-guy ' + (ov.bulk_guy || 'UNKNOWN'));
        }
        continue;
      }

      if (!team) {
        writeDetection(dateStr, g.game_id, side, false, null, null);
        continue;
      }

      // SP-null + RotoWire PRIM-tagged bulk: this is RotoWire telling us
      // it's a bullpen game even though statsapi hasn't named a probable
      // yet (TB-style early announcement). Classify as opener mode with
      // the PRIM-tagged name as bulk. Model.js sources the opener slot
      // from the bullpen pool when SP is null, so the day-before estimate
      // uses bullpen wOBA for the opener slot + Scholtens-style bulk
      // wOBA for the bulk slot. When statsapi later populates the SP,
      // this re-runs and the opener slot upgrades to the announced
      // pitcher's actual splits.
      if (!sp) {
        const announcedBulkPrim = side === 'away'
          ? g.bulk_guy_away_announced
          : g.bulk_guy_home_announced;
        if (announcedBulkPrim) {
          writeDetection(dateStr, g.game_id, side, true, announcedBulkPrim, 4);
          detectedCount++;
          console.log('[opener-detect] ' + g.game_id + '/' + side
            + ': SP-null + PRIM bulk → opener mode, bulk=' + announcedBulkPrim
            + ' (opener slot will use bullpen wOBA until SP announced)');
          continue;
        }
        // Otherwise nothing to detect off; clear flags so a previous
        // run's value doesn't linger if the SP was removed.
        writeDetection(dateStr, g.game_id, side, false, null, null);
        continue;
      }

      // Map SP name → mlb_id via team_rosters (the same lookup the
      // FG-roles overlay uses). If we can't resolve mlb_id we can't
      // check FG role and bail to "not opener".
      const spRow = db.prepare(
        "SELECT mlb_id FROM team_rosters WHERE team=? AND player_name=?"
      ).get(team, sp);
      let isOpener = false, bulkGuy = null, plannedBatters = null;

      // SP disambiguator helper (fix/opener-rr-gate-precedence, 2026-07-04).
      // Answers "is this SP a fresh RR-classified rotation starter
      // (role 'SP' + role_detail SP1..SP5, role_at within 7 days)?"
      //
      // Used by the FG-role-reliever pattern-match branch below as the
      // narrow guard: an inferred (unannounced) opener classification
      // is blocked when RR lists the pitcher as a rotation slot.
      //
      // SUPERSEDES PR #148 SCOPE. PR #148 placed this gate above BOTH
      // branches, which erased known-good information: on TOR@SEA
      // 2026-07-04 Gilbert (SEA SP1 on an IL-ramp pitch limit) genuinely
      // opens with Hancock (SEA SP5) the announced bulk — a real
      // piggyback tandem. The over-broad gate flipped the game to
      // 'standard' with bulk_guy=null, discarding Hancock and pricing
      // the game as ~5.7 IP Gilbert + anonymous bullpen (worse than the
      // original bug it tried to fix).
      //
      // Precedence rules (revised):
      //   1. pitcher_role_override — ALWAYS wins (handled above at
      //      ~line 4030; this gate never sees an override case).
      //   2. RotoWire announced-bulk (PRIM) branch — WINS over RR-gate.
      //      An announced tandem is known information (two named
      //      pitchers, curated by RotoWire); RR-rotation status of the
      //      named SP does NOT flip the game back to standard. This is
      //      the crucial change from PR #148.
      //   3. RR SP + SP1..SP5 (this gate) — blocks only the FG-role-
      //      reliever pattern-match branch below (inferred openers
      //      with no announced bulk).
      //   4. FG-role-reliever + short-outings branch — retained,
      //      guarded by (3).
      //
      // Freshness: role_at must be within 7 days. Stale RR falls back
      // to pre-fix behavior (no gate) rather than trusting stale data.
      //
      // FOLLOW-UP (out of scope, noted per brief): when the opener is
      // a fresh RR rotation SP AND the announced-bulk branch fires
      // (Gilbert-type — ramping starter opening a tandem), the current
      // opener-share compute already reads the forecast IP through
      // computeOpenerPitWeightFromForecast (see model.js:1155). For
      // Gilbert on 2026-07-04 that produced O:0.29 (from a 3.38 IP
      // opener forecast, clamped at the max weight), which the owner
      // said was "approximately right." No parameter change needed
      // here; a subtype-aware anchor for ramping-SP-openers is a
      // separate refinement PR if the population turns out non-trivial.
      const isFreshRotationSp = (mlbId) => {
        if (!mlbId) return false;
        const fg = q.getFgRoleByMlbId.get(mlbId);
        if (!fg || fg.role !== 'SP') return false;
        const detail = String(fg.role_detail || '').trim().toUpperCase();
        if (!/^SP[1-5]$/.test(detail)) return false;
        if (!fg.role_at) return false;
        const roleT = Date.parse(String(fg.role_at).replace(' ', 'T') + 'Z');
        if (isNaN(roleT)) return false;
        const ageDays = (Date.now() - roleT) / 86400000;
        return ageDays <= 7;
      };

      // Highest-confidence signal: RotoWire has PRIM-tagged a bulk
      // pitcher behind a named SP. RotoWire's announcement is curated
      // and trumps FG role heuristics — a "regular SP" being used as
      // an opener won't have RP classification in FG, but RotoWire's
      // announcement directly states this is opener mode. Without
      // this branch, BOS-KC 5/19 (Bailey Falter SP, Luinder Avila
      // announced bulk) was classified as standard because Falter's
      // FG role is SP, ignoring the announced bulk entirely.
      //
      // This branch WINS over the RR-rotation-slot gate (fix/opener-
      // rr-gate-precedence — supersedes PR #148). An announced tandem
      // is known information — RR-rotation status of the named SP
      // does not overrule it. Ramping-starter opener cases (Gilbert-
      // type) are handled naturally: the announced-bulk branch keeps
      // both pitchers routed as a piggyback, and the opener share
      // reflects the SP's forecast IP via computeOpenerPitWeightFrom-
      // Forecast — for Gilbert that produced O:0.29 which the owner
      // said was "approximately right."
      const announcedBulk = side === 'away'
        ? g.bulk_guy_away_announced
        : g.bulk_guy_home_announced;
      if (announcedBulk) {
        // Self-bulk case: RotoWire's lineup feed sometimes places the
        // bulk pitcher in the SP slot when the opener hasn't been
        // announced yet (was-cle 2026-05-25: away_sp='Zack Littell'
        // AND bulk_guy_away_announced='Zack Littell'; ground truth
        // per RotoWire news was Poulin opens, Littell bulks — the
        // lineup feed put the bulk in the SP slot and had no opener
        // name).
        //
        // When announcedBulk name-normalizes-equal to sp, this is
        // "known bulk, unknown opener". Mechanism: NULL out the SP on
        // the row so model.js's buildOpenerOpts (services/model.js
        // ~line 470 "if (!sideSp)") sees sideSp=null and sources the
        // opener slot from the bullpen pool — exactly the path the
        // existing SP-null + PRIM-bulk branch above (~line 2941)
        // already uses. The named pitcher becomes the bulk; bulk
        // forecast computes from the announced name; opener forecast
        // naturally becomes null because forecastForName(null, ...)
        // short-circuits in writeDetection's forecast block.
        //
        // The SP-null update happens BEFORE writeDetection so the
        // forecast read inside writeDetection sees the nulled SP and
        // skips the opener forecast computation cleanly.
        //
        // Steady state: on the next detectOpeners run, the row's sp
        // is already null and the existing SP-null + PRIM-bulk branch
        // above handles it identically. If a later RotoWire scrape
        // repopulates sp with the bulk's name again, the next
        // detectOpeners-after-lineup-job pass re-nulls it.
        //
        // statsapi_*_sp / rotowire_*_sp source columns are NOT
        // nulled — they exist for divergence observation and don't
        // affect model behavior. sp_source_conflict will likely fire
        // here too (statsapi probable vs RotoWire's bulk-as-SP), which
        // is informative.
        const _spNorm   = sp ? stripSfx(normName(sp)) : null;
        const _bulkNorm = stripSfx(normName(announcedBulk));
        if (_spNorm && _bulkNorm && _spNorm === _bulkNorm) {
          // away_sp_id nulled with the name (2026-09-19). The name and
          // hand were already cleared here; the id was not, so the row
          // ended up with no starter and a live join key pointing at the
          // pitcher who had just been reclassified as the bulk.
          db.prepare(
            "UPDATE game_log SET "
              + (side === 'away' ? 'away_sp' : 'home_sp') + " = NULL, "
              + (side === 'away' ? 'away_sp_id' : 'home_sp_id') + " = NULL, "
              + (side === 'away' ? 'away_sp_hand' : 'home_sp_hand') + " = NULL "
            + "WHERE game_date=? AND game_id=?"
          ).run(dateStr, g.game_id);
          console.log('[opener-detect] ' + g.game_id + '/' + side
            + ': announced bulk == named SP (' + announcedBulk + ')'
            + ' → treating ' + announcedBulk + ' as BULK, opener UNKNOWN'
            + ' (bullpen wOBA for opener slot)');
        } else {
          console.log('[opener-detect] ' + g.game_id + '/' + side
            + ': RotoWire announced bulk ' + announcedBulk
            + ' behind ' + sp + ' → opener mode (FG role disregarded)');
        }
        isOpener = true;
        bulkGuy = announcedBulk;
        plannedBatters = 4;
      } else if (spRow && spRow.mlb_id) {
        // RR-rotation-slot gate — narrow scope (fix/opener-rr-gate-
        // precedence, 2026-07-04). Only fires here, on the inferred /
        // pattern-match path. The announced-bulk branch above already
        // fires unconditionally on PRIM-tagged tandems, so a rotation
        // SP with an announced bulk keeps the piggyback routing.
        //
        // Here, no bulk was announced. If RR lists this SP as a fresh
        // rotation slot, the "avg pitches < 30" pattern below would
        // be picking up injury-ramp / short-leash rather than opener
        // usage — that's what the SP-weight n_priors haircut is for.
        // Block classification and let the SP path score.
        if (isFreshRotationSp(spRow.mlb_id)) {
          const fg = q.getFgRoleByMlbId.get(spRow.mlb_id);
          console.log('[opener-detect] ' + g.game_id + '/' + side
            + ': SP ' + sp + ' has fresh RR rotation slot '
            + fg.role_detail + ' (role_at=' + fg.role_at + ')'
            + ' AND no announced bulk — pattern-match opener'
            + ' classification BLOCKED; routed as normal SP (short'
            + ' outings, if any, treated by the SP-weight n_priors'
            + ' haircut). If a bulk gets announced later, the announced'
            + '-bulk branch above will pick up the tandem naturally.');
          // isOpener stays false; falls through to writeDetection below.
        } else {
          const fg = q.getFgRoleByMlbId.get(spRow.mlb_id);
          const fgSaysReliever = fg && (fg.role === 'RP' || fg.role === 'CL');
          if (fgSaysReliever) {
            // Confirming signal: pitches per appearance over last ~10 outings.
            // < 30 pitches/app is the proxy for "<2 IP". When we have no
            // data (recent callup), trust the FG signal alone.
            const outings = db.prepare(
              "SELECT pitches_thrown FROM pitcher_game_log WHERE pitcher_mlb_id=? ORDER BY game_date DESC LIMIT 10"
            ).all(spRow.mlb_id);
            const avgPitches = outings.length
              ? outings.reduce((s, o) => s + (o.pitches_thrown || 0), 0) / outings.length
              : null;
            if (avgPitches == null || avgPitches < 30) {
              isOpener = true;
              plannedBatters = 4; // spec default until per-pitcher tuning lands
              // No announced bulk reached this branch (the early
              // if-announcedBulk branch above handles those). Fall back
              // to identifyBulkGuy's historical-pattern scoring.
              bulkGuy = identifyBulkGuy(team, dateStr, sp);
            }
          }
        }
      }

      // Tandem subtype (feat/sp-sp-tandem-forecast-split, 2026-07-04).
      // If both the opener AND the bulk are RR-fresh rotation SPs, tag
      // this as an 'sp_sp' tandem so model.js uses the forecast-driven
      // split formula. Only fires on opener-mode games with a named
      // bulk (game_type='opener' with bulkGuy set). Anything else
      // stays null → classic path is byte-identical.
      let tandemSubtype = null;
      if (isOpener && bulkGuy && spRow && spRow.mlb_id) {
        const bulkMlbId = resolveMlbId(team, bulkGuy);
        if (bulkMlbId && isFreshRotationSp(spRow.mlb_id) && isFreshRotationSp(bulkMlbId)) {
          tandemSubtype = 'sp_sp';
          const spFg   = q.getFgRoleByMlbId.get(spRow.mlb_id);
          const bulkFg = q.getFgRoleByMlbId.get(bulkMlbId);
          console.log('[opener-detect] ' + g.game_id + '/' + side
            + ': tandem_subtype=sp_sp — opener ' + sp
            + ' (' + (spFg && spFg.role_detail) + ') + bulk ' + bulkGuy
            + ' (' + (bulkFg && bulkFg.role_detail) + ')'
            + ' — model.js will derive split from their own forecasts');
        }
      }

      writeDetection(dateStr, g.game_id, side, isOpener, bulkGuy, plannedBatters, tandemSubtype);
      if (isOpener) {
        detectedCount++;
        if (!bulkGuy) unknownBulkCount++;
        console.log('[opener-detect] ' + g.game_id + '/' + side + ': ' + team
          + ' using opener ' + sp + ' → bulk-guy ' + (bulkGuy || 'UNKNOWN')
          + (tandemSubtype ? ' [sp_sp]' : ''));
      }
    }
  }
  console.log('[opener-detect] ' + dateStr + ': ' + detectedCount
    + ' opener-led side(s), ' + unknownBulkCount + ' with unknown bulk-guy');

  // Re-score any opener-flagged games. Signal-processing inside the
  // lineup-job's per-game loop ran BEFORE detectOpeners, so games that
  // flip to opener-mode here never had opener-aware weights applied to
  // their model output. Re-running processGameSignals now picks up the
  // updated is_opener_game_* flags and forecast columns, persists
  // opener/bulk/bullpen weight breakdowns, and re-fires signals against
  // the corrected model_line / model_total.
  let rescored = 0;
  try {
    const openerGames = db.prepare(
      "SELECT * FROM game_log WHERE game_date=? AND (is_opener_game_away=1 OR is_opener_game_home=1)"
    ).all(dateStr);
    if (openerGames.length) {
      const wobaIdx = getWobaIndex();
      for (const row of openerGames) {
        try {
          processGameSignals(row, wobaIdx, settings);
          rescored++;
        } catch (e) {
          console.warn('[opener-detect] re-score failed for ' + row.game_id + ': ' + e.message);
        }
      }
      console.log('[opener-detect] re-scored ' + rescored + '/' + openerGames.length + ' opener game(s)');
    }
  } catch (e) {
    console.warn('[opener-detect] re-score pass failed (non-fatal): ' + e.message);
  }

  return { date: dateStr, detected: detectedCount, unknown_bulk: unknownBulkCount, rescored };
}

// Resolve an abbreviated lineup catcher name (e.g. "A. Martinez") to an
// mlb_id. Returns mlb_id or null. Null on ambiguity (two candidates,
// same last name + initial) — safer to skip than guess wrong.
//
// Two-pass resolution as of fix/catcher-resolution-framing-fallback:
//
//   PASS 1 — team_rosters POS players (original logic).
//     Matches on accent-folded last name + first initial. Misses
//     when the player isn't in team_rosters yet — e.g. recent
//     call-up before the next 6AM roster sync, or a roster-ingest
//     glitch. Two known cases that motivated this fix:
//       - PIT C "E. Rodriguez" (Endy Rodríguez) → missed when
//         called up the day of the slate.
//       - MIA C "Joe Mack" (rookie) → similar.
//
//   PASS 2 — catcher_framing table (new fallback). Format there is
//     "Lastname, Firstname" (Savant leaderboard convention). Parse
//     and apply the same last + first-initial match. catcher_framing
//     is keyed by mlb_id from Savant so an mlb_id resolved here is
//     authoritative for framing purposes — exactly what the caller
//     needs. If still ambiguous (two catchers with same last name +
//     initial), keep the miss. catcher_framing_historical is the
//     last resort for catchers with no current-season sample.
//
// Logs a structured warn line on every miss (after both passes) with
// the lineup name + team so prod misses can be diagnosed without
// re-tracing through the resolution path.
// Roster rows -> the keyMap utils/names.js fuzzyLookup reads:
// normName(full name) -> value. The value is the mlb_id, so a hit IS the
// answer.
//
// BARE KEYS, NO TEAM SUFFIX. Every index built here is already scoped to
// one team by the query that produced it, so fuzzyLookup's bare-name stage
// cannot reach another team's players -- which is the scoping the old
// hand-rolled match got from the same query. Adding "name TEAM" keys would
// only make stage 1 fire on a string this caller never holds.
//
// A duplicate normalised name is DROPPED rather than resolved by insertion
// order. Two same-named players on one roster is ambiguity the caller must
// not silently pick from, and removing the key is what makes fuzzyLookup's
// exactly-one gates see it that way.
function buildRosterNameIndex(rows) {
  const idx = {};
  const dupe = new Set();
  for (const r of (rows || [])) {
    if (!r || !r.player_name || r.mlb_id == null) continue;
    const k = normName(r.player_name);
    if (!k) continue;
    if (Object.prototype.hasOwnProperty.call(idx, k)) { dupe.add(k); continue; }
    idx[k] = r.mlb_id;
  }
  for (const k of dupe) delete idx[k];
  return idx;
}

function resolveCatcherMlbId(team, lineupName) {
  if (!team || !lineupName) return null;
  // CASE NORMALIZATION (fix/resolver-team-case-and-single-source).
  // Production callers in processGameSignals derive team from
  // game_id.split('-')[0] / [1], and makeGameId in services/scraper.js
  // lower-cases the abbreviations — so awayAbbr/homeAbbr arrive here
  // as e.g. 'pit', 'stl'. team_rosters.team is stored UPPERCASE by
  // the roster ingest (fetchActiveRosters iterates MLB_TEAM_IDS keys,
  // which are uppercase). SQLite TEXT '=' is case-sensitive, so the
  // PASS 1 q.getPositionPlayers.all('pit') returns ZERO rows — the
  // root cause of the four reported framing misses on PIT/SEA/BOS/
  // STL (none of which had a PASS 2 catcher_framing lifeline because
  // they're absent from that table). Upper-casing once here is the
  // single defensive boundary for every caller.
  team = String(team).toUpperCase();
  const norm = stripSfx(normName(lineupName));
  const parts = norm.split(' ');
  if (parts.length < 2) return null;
  const last = parts[parts.length - 1];
  const firstInit = parts[0][0];

  // PASS 1: team_rosters POS players. Two-tier match.
  //   1a strict: same last name AND same first_init.
  //   1b unique-last-name fallback: if 1a returned ZERO candidates AND
  //      exactly ONE roster row on this team has the matching last
  //      name (any first init), use it. Catches first-name encoding
  //      mismatches where one side has the full first ("Ronald") and
  //      the other has an oddly-normalized form, AND scenarios where
  //      a player's preferred name differs from statsapi's fullName.
  //      Scoped per-team so a "Smith" on one team won't false-match
  //      a "Smith" on another. Skipped when ≥2 last-name matches
  //      exist (genuine ambiguity — same null result as before).
  try {
    const players = q.getPositionPlayers.all(team);
    // THE SHARED RESOLVER, NOT A FOURTH COPY OF NAME MATCHING. (2026-09-23)
    //
    // 1a was a hand-rolled `last === last && first[0] === firstInit`. That
    // is a fork of utils/names.js fuzzyLookup, which is the repo's one name
    // matcher and carries eight stages this did not: suffix append, the
    // abbreviated-first-name pair in BOTH directions, the compound-surname
    // fallback, and the de-spaced first name from #448. Measured on the
    // 2026 lineup population, the fork missed 56 distinct (name, team)
    // pairs fuzzyLookup resolves.
    //
    // Exactly the drift fix/matchup-woba-use-shared-resolver deleted from
    // routes/api.js in July, where a ~40-line copy had silently lost
    // stages 4 and 6.
    const hit1 = fuzzyLookup(buildRosterNameIndex(players), lineupName, team);
    if (hit1 != null) return hit1;
    // 1b IS KEPT, and it is the one thing the fork could do that the shared
    // resolver cannot: unique last name, ANY first initial. fuzzyLookup has
    // no such stage, so dropping it would lose resolutions rather than gain
    // them -- which is why this is a replacement of 1a only.
    const candidatesByLast = [];
    for (const p of players) {
      const pp = stripSfx(normName(p.player_name)).split(' ');
      if (pp.length < 2) continue;
      if (pp[pp.length - 1] === last) candidatesByLast.push(p);
    }
    if (candidatesByLast.length === 1) {
      // 1b unique-last fallback. Log it so prod can audit any false
      // positives — if a wrong player resolves this way, the warn
      // line in render logs lets us spot it.
      console.warn('[resolver] PASS 1b unique-last fallback: team=' + team
        + ' lineup_name="' + lineupName + '" → resolved to "'
        + candidatesByLast[0].player_name + '" (mlb_id ' + candidatesByLast[0].mlb_id
        + ') — strict last+first_init had zero candidates, only one last-name match on roster');
      return candidatesByLast[0].mlb_id;
    }
    // 2+ strict candidates is ambiguous — fall through to PASS 2; if
    // PASS 2 also resolves uniquely (e.g. only one of them is a
    // catcher per Savant), we'll still get the right answer. Falling
    // through is safe because PASS 2 has its own uniqueness check.
  } catch (e) { /* table missing — keep going */ }

  // PASS 2: catcher_framing direct match. Names are
  // "Lastname, Firstname" — split on comma, normalize each piece,
  // and apply the same matching rule. Loop current-season first,
  // then historical.
  // Same treatment. Flipping "Lastname, Firstname" into "Firstname
  // Lastname" is the only catcher_framing-specific step that remains; the
  // matching is the shared resolver's.
  const matchCatcherFraming = (rows) => {
    if (!rows) return null;
    const flat = [];
    for (const r of rows) {
      if (!r.name) continue;
      const commaIdx = r.name.indexOf(',');
      if (commaIdx < 0) continue;                  // unrecognized format -> skip
      const rLast  = String(r.name.slice(0, commaIdx)).trim();
      const rFirst = String(r.name.slice(commaIdx + 1)).trim();
      if (!rLast || !rFirst) continue;
      flat.push({ player_name: rFirst + ' ' + rLast, mlb_id: r.mlb_id });
    }
    // No team hint: catcher_framing is not team-scoped and the fork was not
    // either. fuzzyLookup's exactly-one gates carry the fork's
    // `hits.length === 1` rule, so an ambiguous surname stays unresolved.
    return fuzzyLookup(buildRosterNameIndex(flat), lineupName, null);
  };
  try {
    if (q.getAllCatcherFramingNames) {
      const id = matchCatcherFraming(q.getAllCatcherFramingNames.all());
      if (id) return id;
    }
    if (q.getAllCatcherFramingHistNames) {
      const id = matchCatcherFraming(q.getAllCatcherFramingHistNames.all());
      if (id) return id;
    }
  } catch (e) { /* fall through to miss */ }

  // PASS 3: THE SEASON ROSTER, for a name the LIVE roster no longer has.
  // (2026-09-23)
  //
  // team_rosters is a 840-row snapshot refreshed daily and holding only
  // currently-active players. team_rosters_season is 1665 rows and
  // "deliberately keeps IL'd" players (db/schema.js:3416). Every historical
  // replay -- every backtest, every calibration A/B, every sweep -- resolves
  // a lineup from April against the roster as it stands today, so a player
  // who has since been optioned, traded or shut down does not exist to it.
  //
  // MEASURED on the FRV gate's own corpus (fielding_frv_snapshot era,
  // 2026-06-04 .. 2026-09-22, 1433 games, FRV read as-of each game date):
  //
  //   fielder slots            20062
  //   resolved, live only      15707  (78.29%)
  //   resolved, + season       18244  (90.94%)
  //   RECOVERED                 2537
  //
  // Shohei Ohtani, Rafael Devers, Jung Hoo Lee, Jazz Chisholm Jr. and
  // Byron Buxton are all absent from the live roster and present in the
  // season one. SF spent much of the season with ONE of seven fielding
  // slots resolving, and the FRV term scales the resolved slots' mean
  // across the full complement -- so one player's rate was standing in for
  // the whole defence, and the team value flipped sign when the rest
  // arrived (laa-sf 2026-07-24: +0.2943 at 1/7 -> -0.1016 at 7/7).
  //
  // LAST, SO NOTHING THAT ALREADY RESOLVED CAN CHANGE. This runs after
  // PASS 1 and PASS 2, which makes "zero changed" structural rather than
  // measured: every name those two answered still gets their answer, and
  // this only ever answers a question neither could. It also needs no date
  // threaded through the three call sites, because the live roster is
  // consulted first -- a currently-rostered player never reaches here.
  //
  // Placing it BEFORE pass 2 was the first attempt and was wrong: for a
  // name both could resolve it would have substituted the season-roster id
  // for the catcher_framing one, which is exactly the silent change this
  // ordering rules out. It resolved 7 slots more, and 7 unexplained
  // differences is not a better result than 7 fewer.
  //
  // Same last+first_init rule, same unique-last fallback, same per-team
  // scoping -- a "Smith" on another team still cannot false-match.
  try {
    if (q.getSeasonPositionPlayers) {
      const sp = q.getSeasonPositionPlayers.all(team);
      const hit3 = fuzzyLookup(buildRosterNameIndex(sp), lineupName, team);
      if (hit3 != null) return hit3;
      const sByLast = [];
      for (const p of sp) {
        const pp = stripSfx(normName(p.player_name)).split(' ');
        if (pp.length < 2) continue;
        if (pp[pp.length - 1] === last) sByLast.push(p);
      }
      if (sByLast.length === 1) {
        console.warn('[resolver] PASS 3 season-roster unique-last fallback: team=' + team
          + ' lineup_name="' + lineupName + '" -> resolved to "' + sByLast[0].player_name
          + '" (mlb_id ' + sByLast[0].mlb_id + ')');
        return sByLast[0].mlb_id;
      }
    }
  } catch (e) { /* table missing -- keep going */ }

  // Structured miss log for prod diagnosis. Includes the raw
  // lineupName so the operator can spot encoding artifacts or
  // unexpected formats without re-running the full pipeline.
  console.warn('[framing] catcher resolution miss: team=' + team
    + ' lineup_name="' + lineupName + '" '
    + '(normalized last="' + last + '" first_init="' + firstInit + '")');
  return null;
}

// Fetch the Savant catcher-framing leaderboard and upsert into
// catcher_framing (keyed by mlb_id). Non-fatal per-row; reports counts.
// Park factors: pull Baseball Savant index_runs into the park_factors
// table. (2026-08-25)
//
// MONTHLY, and on the server rather than a laptop. The underlying numbers
// are a regressed three-season aggregate that barely moves; what moved by
// a third of a run in six days back in April was two humans reading them.
// So the cadence is slow and the transcription is nobody's job.
//
// FanGraphs and Savant are both behind a Cloudflare interactive challenge
// from some networks (this repo's dev laptop included, cf-mitigated:
// challenge) while Render is not. That is a second reason the ingest lives
// here and not in a script someone runs locally.
async function runParkFactorsJob(opts) {
  const o = opts || {};
  const pf = require('./park-factors');
  console.log('[park-factors] pulling ' + pf.sourceUrl(o.params));
  try {
    const { rows, url, params } = await pf.fetchSavantParkFactors(o.params);
    const byTeam = {};
    for (const r of rows) {
      byTeam[r.team] = { factor: r.factor, woba_factor: r.woba_factor,
                         source: pf.SOURCE_NAME, url, params,
                         year_range: r.year_range, venue_id: r.venue_id,
                         venue_name: r.venue_name, n_pa: r.n_pa,
                         manual_reason: null, woba_manual_reason: null };
    }
    // Manual entries LAST so they win, and each carries its reason into
    // the row. A manual factor whose reason is null is a regression.
    for (const t of Object.keys(pf.MANUAL)) {
      const m = pf.MANUAL[t];
      byTeam[t] = { factor: m.factor, woba_factor: m.woba_factor != null ? m.woba_factor : null, source: 'manual', url: null, params: null,
                    year_range: null, venue_id: null, venue_name: null, n_pa: null,
                    manual_reason: m.reason, woba_manual_reason: m.woba_reason || null };
    }

    // THE ASSERTION, before any write. A partial pull that overwrites a
    // good table with 25 of 30 teams is worse than not writing at all:
    // the five that vanish fall through to 1.0, which is indistinguishable
    // from a neutral park.
    const check = pf.assertAllTeamsResolve(byTeam);
    if (!check.ok) {
      const parts = [];
      if (check.missing.length) parts.push(check.missing.length + ' run factor(s): ' + check.missing.join(', '));
      if (check.missingWoba && check.missingWoba.length) parts.push(check.missingWoba.length + ' wOBA factor(s): ' + check.missingWoba.join(', '));
      const msg = 'park-factors REFUSING TO WRITE -- of ' + check.checked + ' teams, '
        + parts.join('; ') + ' did not resolve. A missing run factor silently becomes 1.0'
        + ' (a neutral park); a missing wOBA factor silently falls back to the hardcoded'
        + ' literal for that park only, which is a MIXED table and harder to spot.';
      return { success: false, error: msg, missing: check.missing };
    }
    if (check.suspicious.length) {
      console.warn('[park-factors] exactly-1.000 from a non-manual source: '
        + check.suspicious.join(', ') + ' -- legitimate for a neutral park, but it is'
        + ' also what the old `|| 1.0` fallback produced. Worth an eye.');
    }

    const tx = db.transaction((entries) => {
      for (const t of Object.keys(entries)) {
        const e = entries[t];
        q.upsertParkFactor.run(t, e.factor, e.woba_factor, e.source, e.url, e.params, e.year_range,
          e.venue_id, e.venue_name, e.n_pa, e.manual_reason, e.woba_manual_reason);
      }
    });
    tx(byTeam);

    const n = q.countParkFactors.get();
    const manual = Object.keys(pf.MANUAL).length;
    console.log('[park-factors] wrote ' + n + ' teams (' + (n - manual) + ' from '
      + pf.SOURCE_NAME + ', ' + manual + ' manual)  range=' + (rows[0] && rows[0].year_range));
    console.log('[park-factors] params: ' + params);
    return { success: true, teams: n, sourced: n - manual, manual, url, params };
  } catch (e) {
    console.error('[park-factors] job failed: ' + e.message);
    return { success: false, error: e.message };
  }
}

// Self-heal the park_factors table. (2026-08-25)
//
// WHY THIS WAS NEEDED IMMEDIATELY. The table shipped empty: schema creates
// it at boot, but the ingest was scheduled monthly, so production came up
// with ZERO rows and the freshness check correctly reported
// 'no rows at all'. With an empty table resolveParkFactor returns null,
// every newly-scraped game gets park_factor NULL, and the model's
// `game.park_factor || 1.0` prices it as a NEUTRAL PARK -- COL at 1.00
// instead of 1.25. A monthly cron with no bootstrap means the first month
// runs on neutral parks.
//
// So: on every boot, top up if the table is empty or older than
// maxAgeDays. Also covers a missed monthly run, which is the same hole
// one cycle later. Cheap -- one HTTP request against a table that changes
// monthly -- and skipped entirely when the data is current.
async function runParkFactorsJobIfStale(maxAgeDays = 30) {
  try {
    const n = q.countParkFactors ? q.countParkFactors.get() : 0;
    if (n > 0) {
      const row = db.prepare('SELECT MAX(pulled_at) AS last FROM park_factors').get();
      const last = row && row.last;
      if (last) {
        // SQLite datetime('now') is UTC 'YYYY-MM-DD HH:MM:SS'.
        const t = Date.parse(String(last).replace(' ', 'T') + 'Z');
        if (!isNaN(t)) {
          const ageDays = (Date.now() - t) / 86400000;
          if (ageDays < maxAgeDays) {
            console.log('[park-factors] skip: pulled ' + ageDays.toFixed(1)
              + 'd ago (< ' + maxAgeDays + 'd), ' + n + ' teams');
            return { success: true, skipped: true, ageDays: +ageDays.toFixed(2), teams: n };
          }
          console.log('[park-factors] top-up: last pull ' + ageDays.toFixed(1) + 'd ago');
        }
      }
    } else {
      console.log('[park-factors] table is EMPTY -- bootstrapping now rather than'
        + ' waiting for the monthly cron; an empty table prices every park as neutral');
    }
    return await runParkFactorsJob();
  } catch (e) {
    console.error('[park-factors] top-up failed: ' + (e && e.message));
    return { success: false, error: e && e.message };
  }
}

async function runCatcherFramingJob(year) {
  console.log('[framing] fetching Savant catcher-framing leaderboard...');
  try {
    const rows = await fetchCatcherFraming(year);
    let applied = 0;
    const tx = db.transaction((rs) => {
      for (const r of rs) {
        if (!r.mlb_id || !r.pitches || r.pitches <= 0) continue;
        q.upsertCatcherFraming.run(r.mlb_id, r.name || null, r.rv_tot, r.pitches);
        applied++;
      }
    });
    tx(rows);
    console.log('[framing] upserted ' + applied + '/' + rows.length + ' catchers');

    // RECORD THE OBSERVED CUT, every pull. (2026-08-24)
    //
    // Savant's "Qualified" default is a called-pitch threshold that RISES
    // through the season -- 913 on 2026-05-21, 1,217 on 06-03, 2,271 on
    // 08-24 -- i.e. a rate rule (share of team innings) expressed in raw
    // counts. It is not published in the CSV. Anyone reasoning about it
    // from a single observation will be wrong within weeks, which is
    // exactly how a 2,081-pitch starter looked like a contradiction.
    //
    // minPitches=100 bypasses it, so the cut should no longer matter. This
    // records the evidence that the bypass is still working: with it, the
    // smallest row sits near the 100 floor (335 on 2026-08-24). If Savant
    // ever stops honouring the parameter we fall back to their qualified
    // set, and the ONLY visible symptom is the minimum jumping into the
    // thousands while the row count drops. Silent otherwise.
    const pitchCounts = rows.map(r => Number(r.pitches)).filter(p => isFinite(p) && p > 0);
    const observedMin = pitchCounts.length ? Math.min.apply(null, pitchCounts) : null;
    const observedMax = pitchCounts.length ? Math.max.apply(null, pitchCounts) : null;
    console.log('[framing] pull observability: rows=' + rows.length
      + '  min_pitches=' + observedMin + '  max_pitches=' + observedMax
      + '  (minPitches=100 requested)');
    // The canary. With the bypass working the minimum has never exceeded a
    // few hundred; the LOWEST qualified cut ever observed was 913. A
    // minimum at or above that means we are looking at a qualified set.
    // Known blind spot, stated rather than hidden: very early in a season
    // the qualified cut itself is below 913, so this would not fire in
    // April. It is a regression detector for mid-season, not a proof.
    const BYPASS_CANARY_PITCHES = 900;
    if (observedMin != null && observedMin >= BYPASS_CANARY_PITCHES) {
      console.warn('[framing] *** minPitches BYPASS MAY HAVE STOPPED WORKING ***'
        + '  smallest row is ' + observedMin + ' pitches (>= ' + BYPASS_CANARY_PITCHES + ')'
        + ' and only ' + rows.length + ' rows came back. That is the shape of the'
        + ' QUALIFIED set, not the minPitches=100 set. Active starters below the'
        + ' qualifier are being dropped again -- check the URL in'
        + ' services/scraper.js fetchCatcherFraming.');
    }

    // PRUNE catchers no longer on the leaderboard. (2026-08-24)
    //
    // The guard and the delete live in utils/prune-missing.js. They were
    // inline first, and inline meant the refusal path could only be
    // exercised by triggering a real truncated fetch from Savant -- which
    // is to say never, on the one branch whose failure mode is emptying a
    // pricing-path table. scripts/test-prune-missing.js drives the SAME
    // function against synthetic fetches, including a scratch-DB run that
    // asserts a truncated response leaves the table intact.
    let pruned = 0, prunedNames = [];
    try {
      const { pruneMissing } = require('../utils/prune-missing');
      const res = pruneMissing(db, 'catcher_framing', 'mlb_id', rows.map(r => r.mlb_id));
      pruned = res.pruned;
      prunedNames = res.prunedRows.map(d => d.name || d.id);
      if (res.skipped) {
        console.warn('[framing] PRUNE SKIPPED -- ' + res.reason
          + '. Stale rows are left in place deliberately; refusing to prune is safe,'
          + ' pruning on a bad fetch is not.');
      } else if (pruned) {
        // Enumerated, not counted. A prune that silently removes a
        // starting catcher is exactly the event worth seeing by name.
        console.log('[framing] pruned ' + pruned + ' catcher(s) no longer on the leaderboard:');
        prunedNames.forEach(n => console.log('[framing]     ' + n
          + '  -> now falls through to the 2023-25 historical baseline (x0.80), or to no adjustment'));
      } else {
        console.log('[framing] prune: nothing to remove (' + res.reason + ')');
      }
    } catch (e) {
      console.warn('[framing] prune failed (non-fatal): ' + (e && e.message));
    }
    // Daily snapshot. Mirrors the wOBA snapshot pattern at the bottom
    // of routes/api.js ingestWobaCSV — fires right after the upsert so
    // the row set we just landed is the row set archived under today's
    // snapshot_date. Non-fatal: a snapshot failure must never block the
    // live framing load. Date in PT per feat/framing-frv-daily-snapshots
    // brief (note: woba_data_snapshot uses ET — the two are flagged as
    // diverging, awaiting Mike's call on whether to unify).
    try {
      const snapDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
      q.snapshotCatcherFraming(snapDate, rows);
      console.log('[framing-snapshot] captured ' + rows.length + ' rows for ' + snapDate);
    } catch (e) {
      console.warn('[framing-snapshot] capture failed (non-fatal): ' + e.message);
    }
    return { success: true, fetched: rows.length, applied, pruned, prunedNames };
  } catch (e) {
    console.error('[framing] job failed: ' + e.message);
    return { success: false, error: e.message };
  }
}

// Ingest the 2023-2025 historical framing baseline (fallback for catchers
// with little/no current-season sample). Aggregated by mlb_id with a
// min-pitches floor in fetchCatcherFramingHistorical.
async function runCatcherFramingHistJob(opts) {
  const o = opts || {};
  const startY = o.seasonStart || 2023, endY = o.seasonEnd || 2025;
  const minPitches = o.minPitches != null ? o.minPitches : 750;
  console.log('[framing-hist] fetching ' + startY + '-' + endY + ' baseline (min ' + minPitches + ' pitches)...');
  try {
    // Snapshot the existing mlb_id set BEFORE the ingest so the
    // response can report which catchers are newly cleared by the
    // (now lower-qualifier) Savant CSV + our 750-pitch aggregate
    // floor. Used by feat/catcher-framing-hist-lower-qualifier to
    // surface what changed when the Savant URL switched from default
    // (Savant-qualified-only) to min_pitches=1 (everything).
    const beforeRows = db.prepare(
      "SELECT mlb_id, name, pitches FROM catcher_framing_historical"
    ).all();
    const beforeIds = new Set(beforeRows.map((r) => r.mlb_id));

    const rows = await fetchCatcherFramingHistorical({ seasonStart: startY, seasonEnd: endY, minPitches });
    let applied = 0;
    const tx = db.transaction((rs) => {
      for (const r of rs) {
        if (!r.mlb_id || !r.pitches || r.pitches <= 0) continue;
        q.upsertCatcherFramingHist.run(r.mlb_id, r.name || null, r.rv_tot, r.pitches, startY, endY);
        applied++;
      }
    });
    tx(rows);

    // Diff: new catchers cleared the 750-pitch floor that previously
    // weren't in the table. Sorted ascending by pitches so the
    // marginal additions (catchers just above the floor) appear
    // first — those are the ones most likely to have been excluded
    // by Savant's prior default qualifier.
    const newEntries = rows
      .filter((r) => r.mlb_id && r.pitches >= minPitches && !beforeIds.has(r.mlb_id))
      .map((r) => ({ mlb_id: r.mlb_id, name: r.name, pitches: r.pitches, rv_tot: r.rv_tot }))
      .sort((a, b) => a.pitches - b.pitches);

    console.log('[framing-hist] upserted ' + applied + ' catchers'
      + ' (>= ' + minPitches + ' pitches, ' + startY + '-' + endY + ')'
      + ' — was ' + beforeRows.length + ', now ' + applied
      + ', +' + newEntries.length + ' new');

    return {
      success: true,
      applied,
      season_start: startY,
      season_end: endY,
      min_pitches: minPitches,
      before_count: beforeRows.length,
      after_count: applied,
      new_catchers_cleared: newEntries.length,
      new_catcher_details: newEntries,
    };
  } catch (e) {
    console.error('[framing-hist] job failed: ' + e.message);
    return { success: false, error: e.message };
  }
}

// Ingest Statcast Fielding Run Value for non-catcher position players
// (Build B). Defaults to the current season; body may override the range.
async function runFieldingFrvJob(opts) {
  const o = opts || {};
  // Default to the trailing 3-season window (currentYear-2 .. currentYear)
  // for stability against year-to-year defensive noise. Daily refresh blends
  // the current season in as it accumulates.
  const curY = new Date().getFullYear();
  const startY = o.seasonStart || (curY - 2);
  const endY = o.seasonEnd || curY;
  console.log('[defense] fetching FRV ' + startY + '-' + endY + ' (positions 3-9, min 200 inn)...');
  try {
    const rows = await fetchFieldingFrv({ seasonStart: startY, seasonEnd: endY });
    let applied = 0;
    const tx = db.transaction((rs) => {
      for (const r of rs) {
        if (!r.mlb_id) continue;
        q.upsertFieldingFrv.run(r.mlb_id, r.name || null, r.total_runs, r.outs_total || 0, r.position || null, startY, endY);
        applied++;
      }
    });
    tx(rows);
    console.log('[defense] upserted ' + applied + ' non-catcher fielders (' + startY + '-' + endY + ')');

    // THE INGEST MAINTAINS ITS OWN FLOOR. (2026-08-27)
    //
    // The fetch sends minInnings=200, so every row it produces clears
    // FRV_MIN_OUTS. Rows BELOW it can therefore only be leftovers from an
    // earlier generation that had no floor -- and 44 such rows survived
    // here from 2026-05-22, with outs_total from 6 to 546 and per-game
    // contributions up to 2.21 runs for a single fielder. An upsert never
    // removes them, because they simply stop being touched.
    //
    // Doing this in the JOB rather than only in a script is what reaches
    // production: a script opens data/mlb.db and is a laptop tool, the
    // same gap the first-pitch backfill had. Same shape as
    // utils/prune-missing.js in intent -- the ingest owning its table's
    // invariant -- but a CRITERION, not a fetch diff, so it cannot empty
    // the table when a fetch comes back short.
    //
    // Guarded by `applied > 0`: if this fetch returned nothing, deleting
    // on its authority would be exactly the truncated-fetch failure the
    // delete-missing guard exists to prevent.
    if (applied > 0) {
      try {
        const info = db.prepare('DELETE FROM fielding_frv WHERE outs_total < ?').run(FRV_MIN_OUTS);
        if (info.changes) {
          console.log('[defense] pruned ' + info.changes + ' row(s) below the ingest floor of '
            + FRV_MIN_OUTS + ' outs (pre-floor generation; the fetch cannot produce them)');
        }
      } catch (e) {
        console.warn('[defense] floor prune failed (non-fatal): ' + (e && e.message));
      }
    } else {
      console.warn('[defense] fetch produced 0 rows — skipping the floor prune so a '
        + 'short fetch can never empty the table');
    }
    // Daily snapshot — fires after upsert with the same source row
    // set. Each row carries season_start / season_end forward so the
    // archived snapshot retains its trailing-window provenance. PK
    // (snapshot_date, mlb_id, position) handles the multi-position
    // case naturally. Non-fatal: a snapshot failure must never block
    // the live FRV load. PT per the brief; flagged as diverging
    // from wOBA's ET convention pending Mike's call.
    try {
      const snapDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
      // Project the upsert row shape onto what snapshotFieldingFrv
      // expects (season_start / season_end overlaid from the job
      // window, since the source rows may not carry them inline).
      const snapRows = rows.map(r => ({
        mlb_id: r.mlb_id,
        name: r.name || null,
        total_runs: r.total_runs,
        outs_total: r.outs_total || 0,
        position: r.position || null,
        season_start: startY,
        season_end: endY,
      }));
      q.snapshotFieldingFrv(snapDate, snapRows);
      console.log('[frv-snapshot] captured ' + snapRows.length + ' rows for ' + snapDate);
    } catch (e) {
      console.warn('[frv-snapshot] capture failed (non-fatal): ' + e.message);
    }
    return { success: true, applied, season_start: startY, season_end: endY };
  } catch (e) {
    console.error('[defense] job failed: ' + e.message);
    return { success: false, error: e.message };
  }
}

// Team baserunning daily refresh + snapshot. Fetches FG team-
// aggregated BsR (and components) for the current season, upserts
// into team_baserunning, then mirrors to team_baserunning_snapshot
// at today's PT date. Same shape as runFieldingFrvJob; PT-anchored
// snapshot to match the framing/FRV convention. Non-fatal failure
// on either fetch or snapshot — never blocks the rest of the cron.
//
// AUTH: reuses the same fangraphs_session_cookie the projection
// scraper consumes. Initial implementation tried unauthenticated
// browser-mimic headers and got 403'd by Cloudflare — moved to the
// proven baseHeaders pattern. Cookie pasted by operator via the
// Model tab; if absent, the job logs the missing-cookie state and
// returns success=false (non-fatal — never blocks the cron chain).
async function runBaserunningJob(opts) {
  const o = opts || {};
  const season = o.season || new Date().getFullYear();
  const cookieRow = q.getSetting.get('fangraphs_session_cookie');
  const cookieValue = cookieRow && cookieRow.value ? String(cookieRow.value).trim() : '';
  if (!cookieValue) {
    console.warn('[baserunning] fangraphs_session_cookie not configured — skipping. Paste via Model tab and re-run /admin/refresh/baserunning.');
    return { success: false, error: 'fangraphs_session_cookie not configured. Paste from Model tab.' };
  }
  console.log('[baserunning] fetching FG team BsR for season ' + season + '...');
  try {
    const rows = await fetchTeamBaserunning(season, cookieValue);
    const refreshedAt = new Date().toISOString();
    // Stale-row cleanup. The pre-field-name-fix upsert wrote rows
    // with team = HTML anchor string (e.g. '<A HREF=...>LAD</A>').
    // The clean abbr 'LAD' didn't PK-conflict with the anchor row
    // so both stuck around — verified_count ballooned to 60 with
    // 30 garbage + 30 clean. Drop garbage rows for this season
    // before the upsert so the table converges to 30 clean rows.
    // Also clean the snapshot table cross-season (same root cause).
    let cleanedLive = 0, cleanedSnap = 0;
    try {
      cleanedLive = db.prepare(
        "DELETE FROM team_baserunning WHERE season=? "
        + "AND (team LIKE '%<%' OR length(team) > 4 OR bsr IS NULL)"
      ).run(Number(season)).changes;
      cleanedSnap = db.prepare(
        "DELETE FROM team_baserunning_snapshot "
        + "WHERE team LIKE '%<%' OR length(team) > 4 OR bsr IS NULL"
      ).run().changes;
      if (cleanedLive || cleanedSnap) {
        console.log('[baserunning] cleanup deleted ' + cleanedLive
          + ' stale live row(s), ' + cleanedSnap + ' stale snapshot row(s)');
      }
    } catch (e) {
      console.warn('[baserunning] cleanup failed (non-fatal): ' + e.message);
    }
    q.upsertTeamBaserunning(season, rows, refreshedAt);
    console.log('[baserunning] upserted ' + rows.length + ' team rows for ' + season);
    // Post-write verification — actual SELECT COUNT, not the
    // pre-write rows.length, so the operator can distinguish
    // "mapped 30" from "committed 30 visible to subsequent reads".
    // Also non_null_bsr_count to catch the case where 30 rows
    // commit but every bsr column is null (parser field-name miss).
    let verified_count = null, non_null_bsr_count = null, sample_db = [];
    try {
      const cRow = db.prepare(
        "SELECT COUNT(*) AS n FROM team_baserunning WHERE season=?"
      ).get(Number(season));
      verified_count = cRow ? cRow.n : null;
      const bRow = db.prepare(
        "SELECT COUNT(*) AS n FROM team_baserunning WHERE season=? AND bsr IS NOT NULL"
      ).get(Number(season));
      non_null_bsr_count = bRow ? bRow.n : null;
      sample_db = db.prepare(
        "SELECT season, team, bsr, ubr, wsb, wgdp, sb, cs, g "
        + "FROM team_baserunning WHERE season=? ORDER BY team LIMIT 3"
      ).all(Number(season));
    } catch (e) {
      console.warn('[baserunning] verify-count failed (non-fatal): ' + e.message);
    }
    // Sample parsed rows from the fetched array so the operator can
    // see what got mapped from FG's response — directly comparable
    // to sample_db. If sample_parsed has populated bsr but sample_db
    // doesn't, the write side dropped them.
    const sample_parsed = rows.slice(0, 3);
    try {
      const snapDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
      q.snapshotTeamBaserunning(snapDate, season, rows);
      console.log('[baserunning-snapshot] captured ' + rows.length + ' rows for ' + snapDate);
    } catch (e) {
      console.warn('[baserunning-snapshot] capture failed (non-fatal): ' + e.message);
    }
    return {
      success: true,
      applied: rows.length,
      verified_count,
      non_null_bsr_count,
      season,
      cleaned_stale_live_rows: cleanedLive,
      cleaned_stale_snapshot_rows: cleanedSnap,
      sample_parsed,
      sample_db,
    };
  } catch (e) {
    console.error('[baserunning] job failed: ' + e.message);
    return { success: false, error: e.message };
  }
}

// Player-level baserunning daily refresh + snapshot. Mirrors
// runBaserunningJob's shape but pulls ind=1 (individuals). Aggregation
// across mid-season trade splits happens inside fetchPlayerBaserunning;
// this job just persists the result. Same fangraphs_session_cookie
// dependency.
async function runPlayerBaserunningJob(opts) {
  const o = opts || {};
  const season = o.season || new Date().getFullYear();
  const cookieRow = q.getSetting.get('fangraphs_session_cookie');
  const cookieValue = cookieRow && cookieRow.value ? String(cookieRow.value).trim() : '';
  if (!cookieValue) {
    console.warn('[player-baserunning] fangraphs_session_cookie not configured — skipping. Paste via Model tab and re-run /admin/refresh/player-baserunning.');
    return { success: false, error: 'fangraphs_session_cookie not configured. Paste from Model tab.' };
  }
  console.log('[player-baserunning] fetching FG player BsR for season ' + season + '...');
  try {
    const rows = await fetchPlayerBaserunning(season, cookieValue);
    const refreshedAt = new Date().toISOString();
    q.upsertPlayerBaserunning(season, rows, refreshedAt);
    console.log('[player-baserunning] upserted ' + rows.length + ' player rows for ' + season);
    // Post-write verification
    let verified_count = null, non_null_bsr_count = null, sample_db = [];
    try {
      verified_count = db.prepare(
        "SELECT COUNT(*) AS n FROM player_baserunning WHERE season=?"
      ).get(Number(season)).n;
      non_null_bsr_count = db.prepare(
        "SELECT COUNT(*) AS n FROM player_baserunning WHERE season=? AND bsr IS NOT NULL"
      ).get(Number(season)).n;
      sample_db = db.prepare(
        "SELECT season, mlbam_id, name, bsr, ubr, wsb, wgdp, sb, cs, g "
        + "FROM player_baserunning WHERE season=? ORDER BY bsr DESC LIMIT 5"
      ).all(Number(season));
    } catch (e) {
      console.warn('[player-baserunning] verify-count failed (non-fatal): ' + e.message);
    }
    const sample_parsed = rows.slice(0, 3);
    try {
      const snapDate = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
      q.snapshotPlayerBaserunning(snapDate, season, rows);
      console.log('[player-baserunning-snapshot] captured ' + rows.length + ' rows for ' + snapDate);
    } catch (e) {
      console.warn('[player-baserunning-snapshot] capture failed (non-fatal): ' + e.message);
    }
    return {
      success: true,
      applied: rows.length,
      verified_count,
      non_null_bsr_count,
      season,
      sample_parsed,
      sample_db,
    };
  } catch (e) {
    console.error('[player-baserunning] job failed: ' + e.message);
    return { success: false, error: e.message };
  }
}

// Trailing-window (~365-day rolling) player baserunning. Same shape
// as runPlayerBaserunningJob but with explicit startdate/enddate that
// span across the season boundary. Default window: today minus 365
// days → today (PT). Caller can override via opts.startdate /
// opts.enddate (YYYY-MM-DD) for backfill or special-case runs.
//
// Single rolling window persisted at a time — clear+insert pattern.
// Each successful run also writes a daily snapshot row per player to
// player_baserunning_trailing_snapshot (PT-anchored snapshot_date),
// starting the forward-honest clock so the backtest can read each
// player's trailing-1yr BsR as-of a past game_date.
async function runPlayerBaserunningTrailingJob(opts) {
  const o = opts || {};
  const cookieRow = q.getSetting.get('fangraphs_session_cookie');
  const cookieValue = cookieRow && cookieRow.value ? String(cookieRow.value).trim() : '';
  if (!cookieValue) {
    console.warn('[player-baserunning-trailing] fangraphs_session_cookie not configured — skipping. Paste via Model tab and re-run /admin/refresh/player-baserunning-trailing.');
    return { success: false, error: 'fangraphs_session_cookie not configured. Paste from Model tab.' };
  }
  // Default to PT today − 365 days through PT today. PT for
  // consistency with the framing/FRV/baserunning snapshot tz.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const oneYearAgo = (() => {
    const d = new Date(today + 'T12:00:00Z');
    d.setFullYear(d.getFullYear() - 1);
    return d.toISOString().slice(0, 10);
  })();
  const startdate = o.startdate || oneYearAgo;
  const enddate   = o.enddate   || today;
  console.log('[player-baserunning-trailing] fetching FG player BsR window=' + startdate + '..' + enddate + '...');
  try {
    const rows = await fetchPlayerBaserunningTrailing(startdate, enddate, cookieValue);
    const refreshedAt = new Date().toISOString();
    q.replacePlayerBaserunningTrailing(rows, startdate, enddate, refreshedAt);
    console.log('[player-baserunning-trailing] persisted ' + rows.length + ' player rows for window ' + startdate + '..' + enddate);
    // Daily snapshot mirror — starts the forward-honest clock. PT date
    // matches the framing/FRV/baserunning snapshot tz. Same delete-then-
    // insert idempotency, so a same-day re-run rewrites cleanly.
    let snapshot_captured = null;
    try {
      const snapDate = today; // PT today, computed above
      q.snapshotPlayerBaserunningTrailing(snapDate, rows, startdate, enddate);
      snapshot_captured = { snapshot_date: snapDate, rows: rows.length, window_startdate: startdate, window_enddate: enddate };
      console.log('[player-baserunning-trailing-snapshot] captured ' + rows.length + ' rows for ' + snapDate);
    } catch (e) {
      console.warn('[player-baserunning-trailing-snapshot] capture failed (non-fatal): ' + e.message);
    }
    // Verification — counts + sanity sample (top BsR rows) + multi-
    // team aggregation visibility so the operator can eyeball how
    // many traded-mid-window players inherit the xMLBAMID aggregation
    // before running the backtest.
    let verified_count = null, non_null_bsr_count = null, sample_db = [];
    let multi_team_count = null, multi_team_sample = [];
    let non_null_pa_count = null;
    try {
      verified_count = db.prepare("SELECT COUNT(*) AS n FROM player_baserunning_trailing").get().n;
      non_null_bsr_count = db.prepare("SELECT COUNT(*) AS n FROM player_baserunning_trailing WHERE bsr IS NOT NULL").get().n;
      non_null_pa_count = db.prepare("SELECT COUNT(*) AS n FROM player_baserunning_trailing WHERE pa IS NOT NULL AND pa > 0").get().n;
      multi_team_count = db.prepare(
        "SELECT COUNT(*) AS n FROM player_baserunning_trailing WHERE stint_count > 1"
      ).get().n;
      // Top 5 by BsR — sanity check the trailing values look right
      // (Carroll/De La Cruz/Buxton range ~8-10 per the probe). pa
      // surfaced too so the pa_weighted construction's denominator is
      // visible alongside the numerator.
      sample_db = db.prepare(
        "SELECT mlbam_id, name, bsr, g, pa, ab, stint_count, window_startdate, window_enddate "
        + "FROM player_baserunning_trailing WHERE bsr IS NOT NULL "
        + "ORDER BY bsr DESC LIMIT 5"
      ).all();
      // Top multi-team players so the operator can eyeball (Devers,
      // any mid-window trade with non-trivial BsR).
      multi_team_sample = db.prepare(
        "SELECT mlbam_id, name, bsr, g, pa, stint_count "
        + "FROM player_baserunning_trailing WHERE stint_count > 1 "
        + "ORDER BY ABS(COALESCE(bsr, 0)) DESC LIMIT 5"
      ).all();
    } catch (e) {
      console.warn('[player-baserunning-trailing] verify-count failed (non-fatal): ' + e.message);
    }
    return {
      success: true,
      applied: rows.length,
      verified_count,
      non_null_bsr_count,
      non_null_pa_count,
      multi_team_count,
      multi_team_pct: (verified_count && verified_count > 0 && multi_team_count != null)
        ? Number((100 * multi_team_count / verified_count).toFixed(2)) : null,
      window: { startdate, enddate },
      snapshot_captured,
      sample_db_top_5_by_bsr: sample_db,
      multi_team_sample,
    };
  } catch (e) {
    console.error('[player-baserunning-trailing] job failed: ' + e.message);
    return { success: false, error: e.message };
  }
}

async function runRosterJob() {
  console.log('[roster] Starting active roster pull for all 30 teams...');
  try {
    const rosters = await fetchActiveRosters();
    let totalPlayers = 0;
    const upsert = q.upsertRoster;
    for (const [team, players] of Object.entries(rosters)) {
      if (!players.length) continue;
      q.clearRoster.run(team);
      for (const p of players) {
        upsert.run(team, p.name, p.mlb_id, p.role, p.hand, p.position || null);
      }
      totalPlayers += players.length;
    }
    console.log(`[roster] statsapi pull done — ${totalPlayers} players across ${Object.keys(rosters).length} teams`);

    // Phase 2: FanGraphs RosterResource overlay. Fetches editorially-curated
    // SP/RP tags and overrides the GS/G heuristic where we have a match.
    // Failure here is non-fatal — we keep the GS/G role.
    let fgResult = { success: false, skipped: true };
    try {
      fgResult = await runFangraphsRolesJob();
    } catch (e) {
      console.error('[fg-roles] runFangraphsRolesJob failed (non-fatal): ' + e.message);
    }

    // Phase 3: manual overrides — always win. Applied last so they sit
    // on top of both fg_role and the GS/G heuristic in team_rosters.role.
    let overridesApplied = 0;
    try {
      const overrides = q.listRoleOverrides.all();
      for (const o of overrides) {
        const info = db.prepare("UPDATE team_rosters SET role=? WHERE mlb_id=?")
          .run(o.role, o.mlb_id);
        if (info.changes > 0) overridesApplied++;
      }
      if (overridesApplied > 0) {
        console.log('[roster] applied ' + overridesApplied + ' manual role override(s)');
      }
    } catch (e) {
      console.warn('[roster] override application failed (non-fatal): ' + e.message);
    }

    return {
      success: true,
      teams: Object.keys(rosters).length,
      pitchers: totalPlayers,
      fg: fgResult,
      overrides_applied: overridesApplied,
    };
  } catch(e) {
    console.error('[roster] Error: '+e.message);
    return { success: false, error: e.message };
  }
}

// Season-cumulative roster pull (statsapi rosterType=fullSeason).
// Writes to team_rosters_season — a SEPARATE table from team_rosters,
// consumed ONLY by resolveBacktestMlbId. Live signal generation
// continues to read team_rosters (active 26-man) so this job can't
// silently change live behavior.
//
// Same delete-then-insert pattern as runRosterJob. No FG roles
// overlay (the role-based filters that matter live aren't applied to
// backtest resolution — backtest only cares about POS slots).
// Non-fatal failure mirrors runRosterJob.
async function runSeasonRosterJob() {
  console.log('[roster-season] Starting season roster pull for all 30 teams...');
  try {
    const rosters = await fetchSeasonRosters();
    let totalPlayers = 0;
    const upsert = q.upsertSeasonRoster;
    for (const [team, players] of Object.entries(rosters)) {
      if (!players.length) continue;
      q.clearSeasonRoster.run(team);
      for (const p of players) {
        upsert.run(team, p.name, p.mlb_id, p.role, p.hand, p.position || null);
      }
      totalPlayers += players.length;
    }
    console.log(`[roster-season] statsapi pull done — ${totalPlayers} players across ${Object.keys(rosters).length} teams`);
    return { success: true, teams: Object.keys(rosters).length, players: totalPlayers };
  } catch(e) {
    console.error('[roster-season] Error: '+e.message);
    return { success: false, error: e.message };
  }
}

// Backtest-only name → mlb_id resolver. Tries the production active-
// roster resolver first (matches today's lineup against today's
// 26-man) and falls back to the season roster (full-season players,
// covers currently-IL stars who were active when the historical
// lineup was set).
//
// LIVE SIGNAL GENERATION DOES NOT CALL THIS. Catcher framing + FRV in
// processGameSignals stay on resolveCatcherMlbId. This function is
// reserved for /admin/lineup-coverage, services/frv-backtest.js, and
// the planned player-BsR backtest — surfaces where lineups are
// historical (5/01-6/14) and the IL'd-now stars need to resolve.
//
// NOW A PURE DELEGATION, because #450 made its body dead. (2026-09-23)
//
// This carried a THIRD copy of the last+first_init match: it called
// resolveCatcherMlbId, and on a miss re-ran the same matching against
// team_rosters_season. #450 added exactly that as PASS 3 of
// resolveCatcherMlbId, so the fallback below could never fire again -- the
// delegation had already tried it.
//
// Kept as a named function rather than deleted because it is the
// documented entry point for /admin/lineup-coverage,
// services/frv-backtest.js and the player-BsR backtest, and because the
// NAME carries the intent: these callers want historical resolution. What
// is gone is the duplicate logic, not the seam.
//
// One behaviour change, and it is the point: these callers now also get
// fuzzyLookup's eight stages, which the inline copy never had.
function resolveBacktestMlbId(team, lineupName) {
  return resolveCatcherMlbId(team, lineupName);
}

// REPLACED 2026-07-02 by the FG Daily Sync bookmarklet + /api/upload/rr-roles.
// FanGraphs blocked server-side RosterResource fetches with HTTP 403 in
// ~2026-06-03; the paid-member workflow now pushes RR JSON same-origin
// from the owner's logged-in browser through the bookmarklet.
//
// Kept as a no-op stub so:
//   - the existing runRosterJob chain (Phase 2 call) stops throwing daily
//   - the /api/jobs/fg-roles manual trigger returns a clear message
//   - services/fangraphs-roles.js is still importable (TEAM_SLUGS is used
//     by the health check)
async function runFangraphsRolesJob() {
  const msg = 'replaced by FG Daily Sync bookmarklet (POST /api/upload/rr-roles)';
  console.log('[fg-roles] SKIP: ' + msg);
  return { success: true, skipped: true, replaced_by: 'fg-daily-sync', message: msg };
}

// FG wOBA sync with retry + backoff. Fires from the 5:30AM PT cron above.
// Also callable manually (POST /admin/refresh/fg-woba if wired) or for tests.
//
// Semantics:
//   - Calls services/fangraphs.refreshAllFanGraphs(cookie) up to 3 times
//   - Between attempts: 15 min, then 30 min (total wall time ~45 min for
//     a hard failure). Wall time cap sized so the final attempt returns
//     before the 7AM downstream chain runs.
//   - Ingests each successful CSV via routes/api.ingestWobaCSV (lazy
//     require to skirt the circular-import problem — see routes/api.js
//     export comment).
//   - Early-abort if attempt 1 shows every actual returning HTTP 500
//     (upstream-broken pattern, as seen 2026-07-31→08-01). Retrying
//     against a known-broken FG endpoint burns the Member session
//     cookie's daily quota with zero chance of recovery; better to
//     land what did succeed (projections) and let freshness escalate
//     in /health.
//   - Every attempt writes a cron_log entry with per-key outcome so
//     /health.woba_freshness has a companion audit trail.
//
// Non-fatal failures throughout: this is a background sync, not a
// blocking dependency. A bad run leaves the last-good woba_data in
// place; the 30h/72h freshness escalation surfaces the staleness.
const FG_SYNC_RETRY_DELAYS_MS = [15 * 60 * 1000, 30 * 60 * 1000];
const FG_SYNC_KEYS_ACT = ['bat-act-lhp', 'bat-act-rhp', 'pit-act-lhb', 'pit-act-rhb'];

// Pitcher batted-ball profile (2026-09-12). Rides the wOBA sync cadence
// because it is the same endpoint, the same Member session and the same
// two-year window -- a second schedule would double the authenticated
// request load for data that changes at exactly the same rate.
//
// NON-FATAL BY DESIGN. A batted-ball failure must never sink the wOBA sync:
// wOBA feeds live pricing, this feeds an unshipped interaction measurement.
// It logs its own cron row so a silent failure is visible, which is the
// lesson of the snapshot chain that wrote no cron_log rows for weeks.
async function runPitcherBattedBallJob(cookieValue) {
  const { fetchPitcherBattedBall } = require('./fangraphs');
  const dateStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  try {
    // Name resolver injected: the Batted Ball panel carries no xMLBAMID,
    // so ids come from the repo's existing name machinery against
    // pitcher_game_log + team_rosters. See utils/fg-pitcher-id.js.
    const fgId = require('../utils/fg-pitcher-id');
    const idIndex = fgId.buildPitcherIdIndex(db);
    const fetched = await fetchPitcherBattedBall(cookieValue, {
      resolveId: (name, team) => fgId.resolvePitcherId(idIndex, name, team),
    });
    const rows = fetched.rows, resStats = fetched.stats;
    let applied = 0;
    const tx = db.transaction((rs) => {
      for (const r of rs) {
        q.upsertPitcherBattedBall.run(r.mlb_id, r.split, r.name || null,
          r.gb_pct, r.fb_pct, r.ld_pct, r.sample_tbf || 0);
        applied++;
      }
    });
    tx(rows);
    // Snapshot AFTER the upsert, from the same row set, so the dated copy
    // and the live table can never disagree about what this run produced.
    let snapped = 0;
    // Tagged 'live' so it is distinguishable from the 2025 prior-season
    // row set, which the as-of lookup also serves.
    //
    // THE ERROR IS CARRIED, NOT JUST LOGGED. (2026-09-14) This catch
    // wrote a console.warn and left snapped at 0, and the cron row below
    // still said 'success' with the failure encoded as a 0 in the middle
    // of its message. That is exactly how prod ran for a day with a
    // rolled-back snapshot and a green cron row: the UNIQUE-constraint
    // throw from the (mlb_id, split) collisions was invisible.
    let snapErr = null;
    try { snapped = q.snapshotPitcherBattedBall(dateStr, rows, 'live'); }
    catch (e) {
      snapErr = (e && e.message) ? e.message : String(e);
      console.warn('[fg-bb] snapshot failed: ' + snapErr);
    }
    let msg = 'upserted ' + applied + ' row(s), snapshot ' + snapped + ' for ' + dateStr
      + '; resolved ' + resStats.resolved + ' of ' + resStats.fetched
      + ' (' + resStats.unresolved + ' unresolved)'
      + (resStats.collisions_collapsed
          ? '; collapsed ' + resStats.collisions_collapsed + ' (mlb_id,split) collision(s)'
            + ' from ' + resStats.rows_before_dedupe + ' fetched rows'
          : '');
    // A run that upserted rows and snapshotted none did NOT succeed at
    // what it exists to do -- the as-of lookup reads the snapshot. So the
    // status says so, and the snapshot error text goes in the message
    // where /health and the cron table can both see it.
    const snapFailed = !!snapErr || (applied > 0 && snapped === 0);
    if (snapFailed) msg += '; SNAPSHOT FAILED' + (snapErr ? ': ' + snapErr : ' (wrote 0 rows)');
    console.log('[fg-bb] ' + msg);
    try { q.logCron.run('fg-batted-ball', dateStr, snapFailed ? 'partial' : 'success', msg, applied); }
    catch (e) { /* non-fatal */ }
    return { success: !snapFailed, applied, snapped, snapshot_date: dateStr,
             snapshot_error: snapErr, resolution: resStats };
  } catch (e) {
    const msg = 'failed: ' + (e && e.message ? e.message : String(e));
    console.error('[fg-bb] ' + msg);
    try { q.logCron.run('fg-batted-ball', dateStr, 'error', msg, 0); } catch (e2) { /* non-fatal */ }
    return { success: false, error: msg };
  }
}

async function runFangraphsWobaSyncJob(opts) {
  opts = opts || {};
  const maxAttempts = Number.isFinite(opts.maxAttempts) ? opts.maxAttempts : 3;
  const cookieRow = q.getSetting.get('fangraphs_session_cookie');
  const cookieValue = cookieRow && cookieRow.value ? String(cookieRow.value).trim() : '';
  if (!cookieValue) {
    const msg = 'fangraphs_session_cookie not configured; skipping FG wOBA sync';
    console.warn('[fg-woba] ' + msg);
    try { q.logCron.run('fg-woba', new Date().toISOString().slice(0, 10), 'error', msg, 0); }
    catch (e) { /* non-fatal */ }
    return { success: false, error: msg };
  }

  const { refreshAllFanGraphs } = require('./fangraphs');
  // Lazy require to avoid circular-import at module load — jobs.js is
  // required by routes/api.js at its top; requiring api at OUR top would
  // land on a partial module. Cron callback fires long after both
  // modules have loaded so this resolves correctly.
  const { ingestWobaCSV } = require('../routes/api');

  const dateStr = new Date().toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const attempts = [];
  let lastResults = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    console.log('[fg-woba] attempt ' + attempt + '/' + maxAttempts + '...');
    let results;
    try {
      results = await refreshAllFanGraphs(cookieValue);
    } catch (e) {
      console.error('[fg-woba] attempt ' + attempt + ' threw: ' + e.message);
      attempts.push({ attempt, success: false, error: e.message });
      lastResults = null;
      if (attempt < maxAttempts) await _sleep(FG_SYNC_RETRY_DELAYS_MS[attempt - 1]);
      continue;
    }

    lastResults = results;
    // Ingest whatever succeeded regardless of overall attempt state — a
    // 3/4 pass beats waiting for the 4/4 that may never come.
    const ingested = [];
    for (const r of results) {
      if (!r.success) { ingested.push({ key: r.key, ok: false, error: r.error }); continue; }
      try {
        const inserted = ingestWobaCSV(r.key, r.csv, r.key + '.csv');
        ingested.push({ key: r.key, ok: true, rows: inserted.rows,
          name_collisions: inserted.collisions });
      } catch (e) {
        ingested.push({ key: r.key, ok: false, error: 'ingest failed: ' + e.message });
      }
    }
    const okCount = ingested.filter(x => x.ok).length;
    const errCount = ingested.length - okCount;
    attempts.push({ attempt, success: errCount === 0, ok_keys: okCount, err_keys: errCount, per_key: ingested });
    console.log('[fg-woba] attempt ' + attempt + ' done: ' + okCount + '/' + ingested.length + ' ingested');

    // Full success — stop retrying.
    if (errCount === 0) break;

    // Upstream-broken short-circuit. If EVERY actuals request failed with
    // a 5xx/HTTP-error pattern (not empty, not partial), FG's splits-
    // leaders API is down for this Member session and retries within an
    // hour won't help. Land what we got (projections), quit early.
    const actResults = results.filter(r => FG_SYNC_KEYS_ACT.indexOf(r.name) >= 0);
    const actAllHttpErr = actResults.length === FG_SYNC_KEYS_ACT.length
      && actResults.every(r => !r.success && /HTTP\s+5\d\d|status\s*=\s*5\d\d|status:\s*5\d\d/i.test(String(r.error || '')));
    if (attempt === 1 && actAllHttpErr) {
      const msg = 'attempt 1: all 4 actuals returned upstream 5xx — FG splits-leaders API broken; skipping retries to preserve Member session';
      console.warn('[fg-woba] ' + msg);
      attempts.push({ attempt: attempt + 0.5, skipped: true, reason: 'upstream_broken_all_actuals_5xx' });
      break;
    }

    if (attempt < maxAttempts) {
      const delayMs = FG_SYNC_RETRY_DELAYS_MS[attempt - 1];
      console.log('[fg-woba] partial success (' + okCount + '/' + ingested.length + '); retrying in ' + Math.round(delayMs / 60000) + ' min');
      await _sleep(delayMs);
    }
  }

  // Batted-ball profile on the same cadence and the same session. Awaited
  // but never allowed to change the wOBA result.
  let battedBall = null;
  try { battedBall = await runPitcherBattedBallJob(cookieValue); }
  catch (e) { battedBall = { success: false, error: e && e.message }; }

  const finalOk = attempts.length && attempts[attempts.length - 1].success === true;
  const status = finalOk ? 'success' : (attempts.some(a => a.ok_keys > 0) ? 'partial' : 'error');
  const summary = 'attempts=' + attempts.length
    + '; final=' + status
    + (lastResults ? '; last ok_keys=' + (lastResults.filter(r => r.success).length) + '/' + lastResults.length : '');
  try { q.logCron.run('fg-woba', dateStr, status, summary, (lastResults || []).filter(r => r.success).length); }
  catch (e) { console.warn('[fg-woba] cron_log write failed (non-fatal): ' + e.message); }
  console.log('[fg-woba] ' + summary);
  return { success: finalOk, status, attempts, batted_ball: battedBall };
}

function _sleep(ms) { return new Promise(r => setTimeout(r, ms)); }

// Defensive trigger: refresh rosters only when the most recent team_rosters
// row is older than maxAgeHrs (default 24). Belt-and-suspenders for the case
// where the 6AM cron didn't fire (server started up after the cron window,
// process restarted mid-day, etc.). Manual /api/jobs/rosters and the cron
// itself still call runRosterJob() unconditionally.
async function runRosterJobIfStale(maxAgeHrs = 24) {
  try {
    const row = db.prepare("SELECT MAX(updated_at) AS last FROM team_rosters").get();
    const last = row && row.last;
    if (last) {
      // SQLite datetime('now') is "YYYY-MM-DD HH:MM:SS" UTC; normalize before parse.
      const t = Date.parse(last.replace(' ', 'T') + 'Z');
      if (!isNaN(t)) {
        const ageHrs = (Date.now() - t) / 3600000;
        if (ageHrs < maxAgeHrs) {
          console.log('[roster] skip: last refresh ' + ageHrs.toFixed(1) + 'h ago (< ' + maxAgeHrs + 'h)');
          return { success: true, skipped: true, ageHrs: +ageHrs.toFixed(2) };
        }
      }
    }
    return await runRosterJob();
  } catch(e) {
    console.error('[roster-if-stale] Error: ' + e.message);
    return { success: false, error: e.message };
  }
}

module.exports = { gradeBetSignalsForGame, _notEmittedShortReason, fetchScoresWithRetry, runScoreCatchupJob, SCORE_RETRY_DELAYS_MS, buildOrphanDeleteSql, runPitcherBattedBallJob, runParkFactorsJob, runParkFactorsJobIfStale, runFirstPitchBackfillJob, runFirstPitchBackfillIfMissing, runRosterJob, runRosterJobIfStale, runSeasonRosterJob, runFangraphsRolesJob, runFangraphsWobaSyncJob, runCatcherFramingJob, runCatcherFramingHistJob, runFieldingFrvJob, runBaserunningJob, runPlayerBaserunningJob, runPlayerBaserunningTrailingJob, runLineupJob, runScoreJob, runOddsJob, runWeatherJob, runPitcherUsageBackfill, detectOpeners, processGameSignals, processOddsArray, lockGameOdds, dueGameLocks, runPerGameLockPass, refreshLockStarts, _resetLockStartChecks: () => _lockStartChecks.clear(), runMorningCaptureJob, getWobaIndex, getWobaIndexAsOf, getSettings, getOddsApiKey, refreshFirstPitch, backfillMlClosingLines, startCronJobs, nowPtIso, withMemLog: _queued, resolveCatcherMlbId, resolveBacktestMlbId, cohortForGameDate };
