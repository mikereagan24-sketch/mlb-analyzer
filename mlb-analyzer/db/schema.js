const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');
const { normName, fuzzyLookup } = require('../utils/names');
const { idOf, identityKey, cleanFgId, cleanMlbam, markName, stripIdMark, hasIdMark } = require('../utils/player-identity');

let DATA_DIR;
if (process.env.RENDER) {
  DATA_DIR = fs.existsSync('/data') ? '/data' : path.join(__dirname, '../data');
} else {
  DATA_DIR = path.join(__dirname, '../data');
}
if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });

// MLB_DB_PATH (2026-09-17): an explicit file for a test that must run real
// job code without touching data/mlb.db -- scripts/test-odds-job-no-unabated.js
// points it at a temp file. Unset everywhere else, including Render, so the
// path below is unchanged in every existing environment.
const DB_PATH = process.env.MLB_DB_PATH || path.join(DATA_DIR, 'mlb.db');
// Refuses a read-write open of the local data/mlb.db unless this process is
// server.js or MLB_ALLOW_LOCAL_DB=1 is set (utils/local-db-guard.js). Production's
// /data/mlb.db and any other MLB_DB_PATH are untouched by it.
require('../utils/local-db-guard').assertLocalDbOpenAllowed(DB_PATH);
const db = new Database(DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');

db.exec(`
  CREATE TABLE IF NOT EXISTS woba_data (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data_key TEXT NOT NULL,
    player_name TEXT NOT NULL,
    woba REAL NOT NULL,
    sample_size REAL DEFAULT 0,
    uploaded_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(data_key, player_name)
  );
  CREATE INDEX IF NOT EXISTS idx_woba_key_name ON woba_data(data_key, player_name);

  -- Daily snapshot of woba_data. woba_data itself is wiped+reloaded on
  -- every FanGraphs refresh, destroying the prior state — which means a
  -- backtest can only ever see TODAY's wOBA values, not the values that
  -- existed when a past game was scored. This table archives each key's
  -- rows tagged with the calendar date the ingest ran, so date-accurate
  -- backtests can ask "what did the index look like on day X". Captured
  -- by ingestWobaCSV after each key's upsert. PK includes snapshot_date
  -- so a same-day re-refresh overwrites (last write per day wins, which
  -- matches what the model used by end of that day).
  CREATE TABLE IF NOT EXISTS woba_data_snapshot (
    snapshot_date TEXT NOT NULL,
    data_key TEXT NOT NULL,
    player_name TEXT NOT NULL,
    woba REAL NOT NULL,
    sample_size REAL DEFAULT 0,
    PRIMARY KEY (snapshot_date, data_key, player_name)
  );
  CREATE INDEX IF NOT EXISTS idx_woba_snap_date_key ON woba_data_snapshot(snapshot_date, data_key);
  CREATE TABLE IF NOT EXISTS upload_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    data_key TEXT NOT NULL,
    filename TEXT NOT NULL,
    row_count INTEGER NOT NULL,
    uploaded_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS game_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    away_team TEXT NOT NULL,
    home_team TEXT NOT NULL,
    game_time TEXT,
    away_sp TEXT,
    away_sp_hand TEXT,
    home_sp TEXT,
    home_sp_hand TEXT,
    market_away_ml INTEGER,
    market_home_ml INTEGER,
    market_total REAL,
    park_factor REAL DEFAULT 1.0,
    -- Declared HERE as well as in the ALTER below (2026-09-18). The ALTER
    -- patches existing databases; this line is what a FRESH one gets, and
    -- it has to exist before the prepared statements are built ~2300 lines
    -- down. upsertGame began binding park_factor_source on 2026-09-18 and
    -- a fresh DB died at require with "table game_log has no column named
    -- park_factor_source" -- the ALTER runs several hundred lines AFTER
    -- the prepare. Any late-added column a prepared statement references
    -- needs both halves.
    park_factor_source TEXT,
    proj_model_away_ml INTEGER,
  proj_market_away_ml INTEGER,
  proj_market_home_ml INTEGER,
  proj_market_total REAL,
  proj_model_home_ml INTEGER,
  proj_model_total REAL,
  model_away_ml INTEGER,
    model_home_ml INTEGER,
    model_total REAL,
    away_score INTEGER,
    home_score INTEGER,
    actual_total INTEGER,
    away_lineup_json TEXT,
    home_lineup_json TEXT,
    lineup_source TEXT DEFAULT 'auto',
    scores_source TEXT,
  odds_locked_at TEXT,
  over_price INTEGER,
  under_price INTEGER,
  odds_flagged INTEGER DEFAULT 0,
  odds_flag_reason TEXT,
  xcheck_away_ml INTEGER,
  xcheck_home_ml INTEGER,
  xcheck_total REAL,
  xcheck_over_price INTEGER,
  xcheck_under_price INTEGER,
  xcheck_total_source TEXT,
  total_source TEXT,
  ml_source TEXT,
  xcheck_ml_source TEXT,
  venue_id INTEGER,
  venue_name TEXT,
  -- Per-field-group freshness markers. Set inline at successful ingest.
  -- Read-time logic in /api/games/:date computes the actual displayable
  -- state from age + odds_locked_at (lock state short-circuits to 'locked').
  odds_quality TEXT,
  odds_quality_at TEXT,
  lineups_quality TEXT,
  lineups_quality_at TEXT,
  weather_quality TEXT,
  weather_quality_at TEXT,
  scores_quality TEXT,
  scores_quality_at TEXT,
  game_number INTEGER DEFAULT 1,
  game_pk INTEGER,
  -- First-projection snapshot. Captured once on the first non-empty
  -- projected lineup write, frozen across subsequent updates so
  -- proj_* keeps the original projection while away_lineup_json /
  -- home_lineup_json track the live (eventually confirmed) state.
  proj_away_lineup_json TEXT,
  proj_home_lineup_json TEXT,
  proj_away_sp TEXT,
  proj_home_sp TEXT,
  proj_lineup_captured_at TEXT,
  -- Per-source probable-SP capture. statsapi_*_sp is the probable starter
  -- emitted by statsapi during the bootstrap pass; rotowire_*_sp is the
  -- starter parsed from RotoWire's lineup page. Each column is owned by
  -- exactly one source (the other passes null, COALESCE preserves), so
  -- the two raw values are independently auditable regardless of how the
  -- merged away_sp / home_sp landed under the existing Option B
  -- precedence (statsapi wins on conflict). sp_source_conflict /
  -- sp_source_conflict_note record the result of comparing the two raw
  -- values with name-normalization (normName + stripSfx + last+initial),
  -- recomputed every lineup-job pass; flag is FLAG-ONLY (signals are NOT
  -- suppressed when set).
  statsapi_away_sp TEXT,
  statsapi_home_sp TEXT,
  rotowire_away_sp TEXT,
  rotowire_home_sp TEXT,
  sp_source_conflict INTEGER DEFAULT 0,
  sp_source_conflict_note TEXT,
  -- Kalshi's implied "fair" total (the strike rung whose over_ask is
  -- closest to $0.50). Observation-only; the model continues to bet
  -- against market_total. Lets us see when Kalshi's fair line diverges
  -- from the consensus market line. Written by the Kalshi-direct totals
  -- override block in runOddsJob when kalshi_direct_totals_enabled is on.
  kalshi_implied_total REAL,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    UNIQUE(game_date, game_id)
  );
  CREATE INDEX IF NOT EXISTS idx_game_log_date ON game_log(game_date);
  CREATE TABLE IF NOT EXISTS bet_signals (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_log_id INTEGER NOT NULL REFERENCES game_log(id),
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    signal_type TEXT NOT NULL,
    signal_side TEXT NOT NULL,
    -- signal_label and category column semantics CHANGED in
    -- feat/continuous-edge-score. Pre-cutover rows store star labels
    -- ('1*'/'2*'/'3*') and compound categories ('1star-fav',
    -- '2star-over', etc.). Post-cutover rows store NULL label and
    -- direction-only categories ('fav'|'dog'|'over'|'under').
    -- NOT NULL was dropped from signal_label by a one-time table
    -- recreate (see the migration block below — guarded by
    -- sqlite_master inspection so it runs once). Historical rows are
    -- intentionally NOT backfilled; the UI dispatches on (label != null)
    -- to render whichever shape the row stores.
    signal_label TEXT,
    category TEXT NOT NULL,
    market_line INTEGER,
    model_line INTEGER,
    -- edge_pct unit history (units stored in this column have shifted):
    --   * Legacy ML rows (pre-feat/probability-based-signal-thresholds):
    --     American-odds cents distance (e.g. 30 = 30-cent edge).
    --   * Legacy Total rows: probability-point decimal (e.g. 0.083).
    --   * Post-cutover (feat/continuous-edge-score): raw
    --     probability-point decimal for BOTH ML and Total (e.g.
    --     0.0437 = 4.37pp). The UI computes a rounded-0.5pp display
    --     score from edge_pct; the raw column is the source of truth.
    edge_pct REAL,
    outcome TEXT,
    pnl REAL DEFAULT 0,
  bet_line INTEGER,          -- the line you actually bet (manually entered)
  bet_locked_at TEXT,        -- when you locked your bet line
  closing_line INTEGER,      -- final pregame locked line (auto-set when odds lock)
  clv REAL,                  -- closing line value: how much better your line was
  is_active INTEGER NOT NULL DEFAULT 1, -- 1=show on Games tab, 0=locked bet no longer qualifies
  notes TEXT,                -- explanation when signal state changes (e.g. line moved)
  cohort TEXT DEFAULT 'v1',  -- model/parameter epoch the signal was produced under
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_signals_date ON bet_signals(game_date);
  CREATE INDEX IF NOT EXISTS idx_signals_category ON bet_signals(category);
  CREATE TABLE IF NOT EXISTS bet_signal_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    signal_id INTEGER,
    game_date TEXT,
    game_id TEXT,
    signal_type TEXT,
    signal_side TEXT,
    action TEXT,
    bet_line REAL,
    closing_line REAL,
    clv REAL,
    source TEXT,
    detail TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_audit_date ON bet_signal_audit(game_date);
  CREATE INDEX IF NOT EXISTS idx_audit_game ON bet_signal_audit(game_date, game_id);
  CREATE INDEX IF NOT EXISTS idx_audit_signal ON bet_signal_audit(signal_id);
  CREATE TABLE IF NOT EXISTS cron_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    job_type TEXT NOT NULL,
    run_date TEXT NOT NULL,
    status TEXT NOT NULL,
    message TEXT,
    games_updated INTEGER DEFAULT 0,
    ran_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- Parameter-sweep run log. POST /api/admin/parameter-sweep is
  -- async — it inserts a row here with status='running' and returns
  -- the run_id immediately. The sweep continues in the background;
  -- when it finishes the row is UPDATEd with results_json + status=
  -- 'done', or with error + status='error' if it threw. GET handlers
  -- read this table to surface status + results once complete.
  -- started_at / finished_at are PT (services/jobs.js nowPtIso),
  -- matching the morning-capture / empirical-spread convention.
  CREATE TABLE IF NOT EXISTS parameter_sweep_runs (
    run_id TEXT PRIMARY KEY,
    status TEXT NOT NULL,            -- 'running' | 'done' | 'error'
    params_json TEXT NOT NULL,       -- request body that started this run
    results_json TEXT,               -- full sweep response, NULL until done
    error TEXT,                      -- error message when status='error'
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_psr_started_at ON parameter_sweep_runs (started_at DESC);
  -- Backfill-job log. POST /api/admin/backfill/:task is async — it
  -- inserts a row here with status='running' and returns the job_id
  -- immediately (202). The task runner writes progress_json throttled
  -- (~5s) and transitions to 'done' (results_json set) or 'error'
  -- (error set) at completion. GET /admin/backfill/:job_id surfaces
  -- the row.
  --
  -- Same started_at/finished_at PT convention as parameter_sweep_runs.
  -- dry_run stored on the row (not just in params_json) so a
  -- WHERE dry_run=0 filter can find live runs without a JSON walk.
  CREATE TABLE IF NOT EXISTS backfill_jobs (
    job_id TEXT PRIMARY KEY,
    task TEXT NOT NULL,              -- 'sp_forecast_ip' | 'weather_contamination_ath' | 'weather_backfill_season' | ...
    dry_run INTEGER NOT NULL,        -- 0 | 1
    status TEXT NOT NULL,            -- 'running' | 'done' | 'error'
    params_json TEXT NOT NULL,       -- request body ({from, to, dry_run, task-specific opts})
    progress_json TEXT,              -- rolling counters, NULL until first onProgress tick
    results_json TEXT,               -- final summary, NULL until done
    error TEXT,                      -- error message when status='error'
    started_at TEXT NOT NULL,
    finished_at TEXT
  );
  CREATE INDEX IF NOT EXISTS idx_bj_started_at ON backfill_jobs (started_at DESC);
  CREATE INDEX IF NOT EXISTS idx_bj_task ON backfill_jobs (task, started_at DESC);
  CREATE TABLE IF NOT EXISTS app_settings (
    key TEXT PRIMARY KEY,
    value TEXT NOT NULL
  );
  INSERT OR IGNORE INTO app_settings VALUES ('run_mult', '48');
  INSERT OR IGNORE INTO app_settings VALUES ('hfa_boost', '0.02');
  INSERT OR IGNORE INTO app_settings VALUES ('fav_adj', '10');
  INSERT OR IGNORE INTO app_settings VALUES ('dog_adj', '5');
  INSERT OR IGNORE INTO app_settings VALUES ('w_pit', '0.5');
  INSERT OR IGNORE INTO app_settings VALUES ('w_bat', '0.5');
  INSERT OR IGNORE INTO app_settings VALUES ('w_proj', '0.65');
  INSERT OR IGNORE INTO app_settings VALUES ('w_act', '0.35');
  -- Pre-cutover tier-threshold seeds (ml_value_edge, ml_lean_edge,
  -- ml_3star_edge, tot_value_edge, tot_lean_edge, tot_3star_edge)
  -- were removed in feat/continuous-edge-score. The continuous-edge
  -- settings are seeded by the migration block at the bottom of this
  -- file via INSERT OR IGNORE so fresh installs and existing DBs
  -- both end up with the right keys.
INSERT OR IGNORE INTO app_settings VALUES ('sp_weight', '0.77');
INSERT OR IGNORE INTO app_settings VALUES ('relief_weight', '0.23');
INSERT OR IGNORE INTO app_settings VALUES ('sp_pit_weight', '0.80');
INSERT OR IGNORE INTO app_settings VALUES ('relief_pit_weight', '0.20');
  INSERT OR IGNORE INTO app_settings VALUES ('bp_strong_weight_r', '0.55');
  INSERT OR IGNORE INTO app_settings VALUES ('bp_weak_weight_r',   '0.45');
  INSERT OR IGNORE INTO app_settings VALUES ('bp_strong_weight_l', '0.35');
  INSERT OR IGNORE INTO app_settings VALUES ('bp_weak_weight_l',   '0.65');
  INSERT OR IGNORE INTO app_settings VALUES ('bullpen_avg', '0.318');
  INSERT OR IGNORE INTO app_settings VALUES ('woba_baseline', '0.230');
  INSERT OR IGNORE INTO app_settings VALUES ('pyth_exp', '1.83');
  INSERT OR IGNORE INTO app_settings VALUES ('wind_scale', '2.0');
  INSERT OR IGNORE INTO app_settings VALUES ('tot_slope', '0.08');
  INSERT OR IGNORE INTO app_settings VALUES ('min_pa', '60');
  INSERT OR IGNORE INTO app_settings VALUES ('min_bf', '100');
  INSERT OR IGNORE INTO app_settings VALUES ('bullpen_min_bf', '50');
  INSERT OR IGNORE INTO app_settings VALUES ('bullpen_downweight_starters', 'true');
  INSERT OR IGNORE INTO app_settings VALUES ('bullpen_w_proj', '0.25');
  INSERT OR IGNORE INTO app_settings VALUES ('bullpen_w_act',  '0.75');
  INSERT OR IGNORE INTO app_settings VALUES ('signal_venue_aware_enabled', 'false');
  INSERT OR IGNORE INTO app_settings VALUES ('bat_dflt_start', '0.315');
  INSERT OR IGNORE INTO app_settings VALUES ('bat_dflt_opp', '0.320');
  INSERT OR IGNORE INTO app_settings VALUES ('unknown_pitcher_woba', '0.335');
  INSERT OR IGNORE INTO app_settings VALUES ('wp_clamp_lo', '0.25');
  INSERT OR IGNORE INTO app_settings VALUES ('wp_clamp_hi', '0.75');
  INSERT OR IGNORE INTO app_settings VALUES ('tot_prob_lo', '0.20');
  INSERT OR IGNORE INTO app_settings VALUES ('tot_prob_hi', '0.80');
  INSERT OR IGNORE INTO app_settings VALUES ('market_total_dflt', '8.5');
  INSERT OR IGNORE INTO app_settings VALUES ('bat_dflt_r_vs_rhp', '0.305');
  INSERT OR IGNORE INTO app_settings VALUES ('bat_dflt_r_vs_lhp', '0.325');
  INSERT OR IGNORE INTO app_settings VALUES ('bat_dflt_l_vs_rhp', '0.330');
  INSERT OR IGNORE INTO app_settings VALUES ('bat_dflt_l_vs_lhp', '0.290');
  INSERT OR IGNORE INTO app_settings VALUES ('bat_dflt_s_vs_rhp', '0.322');
  INSERT OR IGNORE INTO app_settings VALUES ('bat_dflt_s_vs_lhp', '0.308');
  INSERT OR IGNORE INTO app_settings VALUES ('pit_dflt_r_vs_lhb', '0.320');
  INSERT OR IGNORE INTO app_settings VALUES ('pit_dflt_r_vs_rhb', '0.295');
  INSERT OR IGNORE INTO app_settings VALUES ('pit_dflt_l_vs_lhb', '0.285');
  INSERT OR IGNORE INTO app_settings VALUES ('pit_dflt_l_vs_rhb', '0.330');
INSERT OR IGNORE INTO app_settings VALUES ('odds_api_key', '');
  INSERT OR IGNORE INTO app_settings VALUES ('fangraphs_session_cookie', '');
  INSERT OR IGNORE INTO app_settings VALUES ('lineup_cron', '0 17 * * *');
  INSERT OR IGNORE INTO app_settings VALUES ('scores_cron', '0 7 * * *');
`);
// Seeded from the one shared fallback (utils/pa-weights.js). INSERT OR IGNORE:
// a new database only; an existing setting is never touched.
db.prepare("INSERT OR IGNORE INTO app_settings VALUES ('pa_weights', ?)").run(JSON.stringify(require('../utils/pa-weights').PA_WEIGHTS_DEFAULT));

db.exec(`
  CREATE TABLE IF NOT EXISTS team_rosters (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team TEXT NOT NULL,
    player_name TEXT NOT NULL,
    mlb_id INTEGER,
    role TEXT NOT NULL,
    hand TEXT,
    position TEXT,
    updated_at TEXT DEFAULT (datetime('now')),
    UNIQUE(team, player_name)
  );
  -- Season-cumulative roster (statsapi rosterType=fullSeason). Superset
  -- of team_rosters — includes currently-IL players who were active
  -- earlier in the season, plus players who appeared on the team during
  -- a mid-season trade window. Used ONLY by backtest resolution
  -- (resolveBacktestMlbId in services/jobs.js); live signal generation
  -- continues to use team_rosters (active 26-man) so released players
  -- can't accidentally resolve in tonight's lineup.
  --
  -- Same shape as team_rosters so the resolver can match rows without
  -- per-table column shimming. Refreshed by runSeasonRosterJob on the
  -- same 6AM PT cadence as the active roster.
  CREATE TABLE IF NOT EXISTS team_rosters_season (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    team TEXT NOT NULL,
    player_name TEXT NOT NULL,
    mlb_id INTEGER,
    role TEXT NOT NULL,
    hand TEXT,
    position TEXT,
    updated_at TEXT DEFAULT (datetime('now')),
    UNIQUE(team, player_name)
  );
  -- Catcher framing run values (Statcast catcher-framing leaderboard).
  -- Keyed by mlb_id, which Savant provides directly and which a lineup
  -- catcher resolves to via team_rosters. rv_tot is cumulative season
  -- framing runs (already ABS-haircut-adjusted in 2026 data — do NOT
  -- re-scale). pitches drives the per-game conversion (≈145 pitches/game).
  -- Empty until the Savant ingest is built; model wiring treats a missing
  -- row as zero framing adjustment, and the whole feature is gated behind
  -- the catcher_framing_enabled setting (default off).
  CREATE TABLE IF NOT EXISTS catcher_framing (
    mlb_id INTEGER PRIMARY KEY,
    name TEXT,
    rv_tot REAL NOT NULL DEFAULT 0,
    pitches INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- Daily snapshot of catcher_framing. catcher_framing itself is
  -- upserted (last-write-wins) on each runCatcherFramingJob, destroying
  -- the prior state — which means a backtest can only see TODAY's
  -- rv_tot values, not the values that existed when a past game was
  -- scored. This table archives each (mlb_id, snapshot_date) pair so
  -- date-accurate backtests can ask "what did the framing index look
  -- like on day X". Captured by runCatcherFramingJob after each
  -- upsert. PK includes snapshot_date so a same-day re-refresh
  -- overwrites (last write per day wins, matching the wOBA pattern).
  -- See db/schema.js woba_data_snapshot for the canonical reference.
  CREATE TABLE IF NOT EXISTS catcher_framing_snapshot (
    snapshot_date TEXT NOT NULL,
    mlb_id INTEGER NOT NULL,
    name TEXT,
    rv_tot REAL,
    pitches INTEGER,
    PRIMARY KEY (snapshot_date, mlb_id)
  );
  CREATE INDEX IF NOT EXISTS idx_framing_snap_date ON catcher_framing_snapshot(snapshot_date);
  -- Multi-year (2023-2025) framing baseline, fallback for catchers with
  -- little/no current-season sample. Pre-ABS values; the model applies the
  -- ABS scaling factor at use-time. season_start/end record the span pulled.
  CREATE TABLE IF NOT EXISTS catcher_framing_historical (
    mlb_id INTEGER PRIMARY KEY,
    name TEXT,
    rv_tot REAL NOT NULL DEFAULT 0,
    pitches INTEGER NOT NULL DEFAULT 0,
    season_start INTEGER,
    season_end INTEGER,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  -- Statcast Fielding Run Value for NON-CATCHER position players (Build B,
  -- defensive impact). total_runs is FRV in runs (range + DP + arm; for
  -- non-catchers this is framing-free, so no double-count with the framing
  -- feature). outs_total is the fielding-opportunity count, the denominator
  -- for the per-opportunity → per-game conversion. position is the statsapi
  -- position the row was pulled under (label; game logic reads lineup pos).
  -- PK IS (mlb_id, position) AS OF 2026-09-12. One row per player per
  -- position, because Savant serves FRV per position and the ingest was
  -- summing the positions away: a player's 1B and RF runs landed in one
  -- row labelled with whichever position had more outs. Measured cost of
  -- that collapse over 30 days: 26.6% of resolved lineup slots were scored
  -- with a row whose position is not the one the player is playing that
  -- night, 228 of them crossing infield<->outfield.
  -- The snapshot table has always been keyed (snapshot_date, mlb_id,
  -- position) "to handle the multi-position case naturally"; this makes
  -- the live table agree with it.
  CREATE TABLE IF NOT EXISTS fielding_frv (
    mlb_id INTEGER NOT NULL,
    name TEXT,
    total_runs REAL NOT NULL DEFAULT 0,
    outs_total INTEGER NOT NULL DEFAULT 0,
    position TEXT NOT NULL,
    season_start INTEGER,
    season_end INTEGER,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (mlb_id, position)
  );
  -- Pitcher batted-ball profile (2026-09-12). GB%/FB%/LD% per pitcher per
  -- handedness split, from the FanGraphs splits endpoint with strType '3'.
  -- Shares are stored as FRACTIONS (0..1), normalised at ingest against the
  -- GB+FB+LD=1 identity rather than against an assumption about how FG
  -- formats them. sample_tbf is the per-split weight; without it the shares
  -- cannot be weighted, so the ingest refuses to write a row lacking it.
  -- Split is 'vs_lhb' / 'vs_rhb' -- NOT blended, because weighting the two
  -- into one number at ingest would bake in an assumption the consumer
  -- should make itself.
  CREATE TABLE IF NOT EXISTS pitcher_batted_ball (
    mlb_id INTEGER NOT NULL,
    split TEXT NOT NULL,
    name TEXT,
    gb_pct REAL,
    fb_pct REAL,
    ld_pct REAL,
    -- sample_tbf: BATTERS FACED, not balls in play. The strType=3 panel
    -- carries no BIP column and no counts to build one from, so TBF is the
    -- weight. It overcounts the batted-ball sample by the K+BB share,
    -- which is fine for weighting one pitcher's rates against another's
    -- and is NOT a batted-ball count. Named for what it is, because a
    -- column called bip holding TBF is the capture_track='gametime' trap.
    sample_tbf INTEGER NOT NULL DEFAULT 0,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (mlb_id, split)
  );
  -- Dated snapshot, same rationale as woba_data_snapshot: the interaction
  -- has to be measurable AS-OF a game date, not against today's profile. A
  -- pitcher's GB% on 2026-05-01 is not his GB% now, and scoring an old game
  -- with the current number is hindsight.
  CREATE TABLE IF NOT EXISTS pitcher_batted_ball_snapshot (
    snapshot_date TEXT NOT NULL,
    mlb_id INTEGER NOT NULL,
    split TEXT NOT NULL,
    name TEXT,
    gb_pct REAL,
    fb_pct REAL,
    ld_pct REAL,
    sample_tbf INTEGER,   -- batters faced; see the note on pitcher_batted_ball
    -- source (2026-09-13): 'prior_season' | 'live'. The series does not
    -- start with 2026 -- a 2025 full-season pull is stamped at
    -- 2026-03-31 so the as-of lookup has something to resolve to for
    -- games before the first live capture. Consumers that need
    -- within-season drift must know which kind of row they got.
    source TEXT,
    PRIMARY KEY (snapshot_date, mlb_id, split)
  );
  CREATE INDEX IF NOT EXISTS idx_pbb_snap_date ON pitcher_batted_ball_snapshot(snapshot_date);
  -- Daily snapshot of fielding_frv (Build B defensive impact). Same
  -- date-accurate-backtest rationale as catcher_framing_snapshot:
  -- fielding_frv is upserted on every runFieldingFrvJob (daily 6AM PT
  -- cron) so the live table only shows today's view. position is in
  -- the PK because a single player may have rows for multiple
  -- positions (e.g. utility infielders). season_start/season_end carry
  -- the trailing-window provenance forward so a backtest can know
  -- which seasons fed the snapshotted total_runs value.
  CREATE TABLE IF NOT EXISTS fielding_frv_snapshot (
    snapshot_date TEXT NOT NULL,
    mlb_id INTEGER NOT NULL,
    name TEXT,
    total_runs REAL,
    outs_total INTEGER,
    position TEXT,
    season_start TEXT,
    season_end TEXT,
    PRIMARY KEY (snapshot_date, mlb_id, position)
  );
  CREATE INDEX IF NOT EXISTS idx_frv_snap_date ON fielding_frv_snapshot(snapshot_date);
  -- Team baserunning aggregates (season-to-date). One row per (season,
  -- team). bsr is the FanGraphs cumulative baserunning runs (UBR + wSB
  -- + wGDP), surfaced here so the runmodel can read a team-level
  -- baserunning adjustment alongside framing/FRV. Component fields
  -- captured for diagnostics + future per-component sweeps. g (games
  -- played) is used to derive a per-game rate at read time —
  -- materializing the rate here would couple to season length.
  --
  -- Source: FanGraphs team-aggregated batting leaderboard
  -- (team=0,ts on the leaders API). Refreshed daily by
  -- runBaserunningJob; snapshot mirror in team_baserunning_snapshot.
  CREATE TABLE IF NOT EXISTS team_baserunning (
    season INTEGER NOT NULL,
    team TEXT NOT NULL,
    bsr REAL,
    ubr REAL,
    wsb REAL,
    wgdp REAL,
    sb INTEGER,
    cs INTEGER,
    g INTEGER,
    refreshed_at TEXT,
    PRIMARY KEY (season, team)
  );
  -- Daily snapshot of team_baserunning — same date-accurate-backtest
  -- rationale as catcher_framing_snapshot / fielding_frv_snapshot.
  -- Lets a future forward-honest backtest pull the BsR value as it
  -- stood on game_date, not the current-state value (which is look-
  -- ahead when applied to early-season games).
  CREATE TABLE IF NOT EXISTS team_baserunning_snapshot (
    snapshot_date TEXT NOT NULL,
    season INTEGER NOT NULL,
    team TEXT NOT NULL,
    bsr REAL,
    ubr REAL,
    wsb REAL,
    wgdp REAL,
    sb INTEGER,
    cs INTEGER,
    g INTEGER,
    PRIMARY KEY (snapshot_date, season, team)
  );
  CREATE INDEX IF NOT EXISTS idx_team_baserunning_snapshot_date ON team_baserunning_snapshot(snapshot_date);
  -- Player-level baserunning (FanGraphs leaderboard with ind=1 instead
  -- of team=0,ts). One row per (season, mlbam_id) — aggregated across
  -- mid-season trade-window splits so the player has a single season
  -- total. mlbam_id == FG's xMLBAMID == statsapi's person.id (the join
  -- key the backtest resolver returns).
  --
  -- Source: FanGraphs leaders endpoint with the same pinned-URL
  -- shape as team_baserunning, but team=0 + ind=1. Aggregated on
  -- write because a traded player shows up with one row per team in
  -- FG's response; we want season-cumulative skill per player.
  CREATE TABLE IF NOT EXISTS player_baserunning (
    season INTEGER NOT NULL,
    mlbam_id INTEGER NOT NULL,
    name TEXT,
    bsr REAL,
    ubr REAL,
    wsb REAL,
    wgdp REAL,
    sb INTEGER,
    cs INTEGER,
    g INTEGER,
    refreshed_at TEXT,
    PRIMARY KEY (season, mlbam_id)
  );
  -- Daily snapshot mirror — same forward-honest backtest rationale as
  -- team_baserunning_snapshot.
  CREATE TABLE IF NOT EXISTS player_baserunning_snapshot (
    snapshot_date TEXT NOT NULL,
    season INTEGER NOT NULL,
    mlbam_id INTEGER NOT NULL,
    name TEXT,
    bsr REAL,
    ubr REAL,
    wsb REAL,
    wgdp REAL,
    sb INTEGER,
    cs INTEGER,
    g INTEGER,
    PRIMARY KEY (snapshot_date, season, mlbam_id)
  );
  CREATE INDEX IF NOT EXISTS idx_player_baserunning_snapshot_date ON player_baserunning_snapshot(snapshot_date);
  -- Trailing-window player baserunning (~365-day rolling, NOT YTD).
  -- YTD-season=2026 returned ~70 games per player — too noisy for a
  -- per-player true-talent estimate. Trailing-1yr ≈ full-season sample,
  -- aggregated across mid-season trade splits (Devers "2 Tms" lands as
  -- one row). FG probe confirmed the custom date range honors the
  -- window (top-10 G = 126-162, BsR ~8-10).
  --
  -- Single rolling window at a time. window_startdate / window_enddate
  -- columns name the period the row's values cover so the operator
  -- (and backtest readers) can see what data is loaded without
  -- joining a separate metadata table. Each refresh clears the table
  -- and re-inserts under the new window — small (~700 rows) and
  -- intentionally not snapshotted for v1.
  --
  -- Forward-honest path is the existing player_baserunning_snapshot
  -- table (YTD-season snapshots). Trailing-snapshot equivalent lives
  -- in player_baserunning_trailing_snapshot (below) — same daily
  -- delete-then-insert pattern, keyed on snapshot_date so the forward
  -- backtest can read each player's trailing-1yr BsR AS OF a past date.
  CREATE TABLE IF NOT EXISTS player_baserunning_trailing (
    mlbam_id INTEGER PRIMARY KEY,
    name TEXT,
    bsr REAL,
    ubr REAL,
    wsb REAL,
    wgdp REAL,
    sb INTEGER,
    cs INTEGER,
    g INTEGER,
    pa INTEGER,                 -- plate appearances (denominator for per-PA BsR rate)
    ab INTEGER,                 -- at-bats (captured for completeness; PA is the canonical baserunning-opp denom)
    stint_count INTEGER,        -- 1 = single team over window; >1 = multi-team
    window_startdate TEXT,
    window_enddate TEXT,
    refreshed_at TEXT
  );
  -- Daily snapshot mirror of player_baserunning_trailing. Starts the
  -- forward-honest clock for the trailing-1yr player BsR variant: the
  -- forward backtest reads as-of-game_date values so it NEVER applies
  -- future BsR to past games.
  --
  -- window_startdate / window_enddate name the trailing period the
  -- row's values cover. These should differ row-to-row across
  -- snapshot_date as the trailing window rolls (e.g. snapshot
  -- 2026-06-16 covers 2025-06-16..2026-06-16; snapshot 2026-06-17
  -- covers 2025-06-17..2026-06-17). Carrying them on every row keeps
  -- the as-of reads self-describing without a separate metadata join.
  --
  -- Same delete-then-insert idempotency on the snapshot side as
  -- player_baserunning_snapshot. PK includes snapshot_date so a
  -- same-day re-run starts clean.
  CREATE TABLE IF NOT EXISTS player_baserunning_trailing_snapshot (
    snapshot_date TEXT NOT NULL,
    mlbam_id INTEGER NOT NULL,
    name TEXT,
    bsr REAL,
    ubr REAL,
    wsb REAL,
    wgdp REAL,
    sb INTEGER,
    cs INTEGER,
    g INTEGER,
    pa INTEGER,                 -- denominator for the pa_weighted construction
    ab INTEGER,
    window_startdate TEXT,
    window_enddate TEXT,
    PRIMARY KEY (snapshot_date, mlbam_id)
  );
  CREATE INDEX IF NOT EXISTS idx_player_baserunning_trailing_snapshot_date
    ON player_baserunning_trailing_snapshot(snapshot_date);
  -- Kalshi MLB spread ladder (KXMLBSPREAD series). One row per
  -- (game_date, game_id, spread_team, spread_line) — each Kalshi
  -- game exposes ~10-12 spread markets (1.5 through 9.5 in 1-run
  -- steps, two sides per game). Stored for forward analysis of
  -- which spread line offers the best value per signal. INGEST
  -- ONLY for now — not consumed by the model or signal generation.
  -- yes_ask_dollars / yes_bid_dollars are the raw Kalshi prices
  -- ($0..$1 implied prob); yes_ask_ml is yes_ask_dollars converted
  -- to American odds and run through services/jobs.js's
  -- feeAdjustAmerican (same fee + 1-cent screen-shift the ML path
  -- uses) before storage. no_ask_ml mirrors the no side. spread_team
  -- is the team this spread is FOR (the side that wins if YES).
  CREATE TABLE IF NOT EXISTS kalshi_spread_markets (
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    spread_team TEXT NOT NULL,
    spread_line REAL NOT NULL,
    yes_ask_dollars REAL,
    yes_bid_dollars REAL,
    no_ask_dollars REAL,
    no_bid_dollars REAL,
    yes_ask_ml INTEGER,
    no_ask_ml INTEGER,
    volume_24h REAL,
    event_ticker TEXT,
    ticker TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now')),
    PRIMARY KEY (game_date, game_id, spread_team, spread_line)
  );
  CREATE INDEX IF NOT EXISTS idx_spread_game ON kalshi_spread_markets (game_date, game_id);
  -- Daily snapshot of kalshi_spread_markets — same date-accurate-
  -- backtest rationale as the framing/FRV snapshots. snapshot_date
  -- is PT-anchored (America/Los_Angeles) to align with the other
  -- snapshot writers (wOBA, framing, FRV).
  CREATE TABLE IF NOT EXISTS kalshi_spread_markets_snapshot (
    snapshot_date TEXT NOT NULL,
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    spread_team TEXT NOT NULL,
    spread_line REAL NOT NULL,
    yes_ask_dollars REAL,
    yes_bid_dollars REAL,
    no_ask_dollars REAL,
    no_bid_dollars REAL,
    yes_ask_ml INTEGER,
    no_ask_ml INTEGER,
    volume_24h REAL,
    PRIMARY KEY (snapshot_date, game_date, game_id, spread_team, spread_line)
  );
  CREATE INDEX IF NOT EXISTS idx_spread_snap_date ON kalshi_spread_markets_snapshot (snapshot_date);
  -- Daily snapshots of Kalshi ML and totals markets — parallel to
  -- kalshi_spread_markets_snapshot. Backstop the empirical-market-
  -- capture CLV close lookup when the gametime live capture is
  -- absent (over_price/under_price null at the gametime pass, cron
  -- timing miss, etc.). Without these the ML/totals CLV is null
  -- for any morning capture whose gametime sibling didn't fire.
  -- See services/empirical-spread-roi.js fetchMarketRows for the
  -- consuming LEFT JOIN.
  --
  -- ML: one row per game (binary market, two sides). Prices stored
  -- are FEE-ADJUSTED with the 1-cent shift — same convention as
  -- game_log.market_*_ml, so a snapshot row is directly comparable
  -- to the morning capture's frozen price.
  CREATE TABLE IF NOT EXISTS kalshi_ml_markets_snapshot (
    snapshot_date TEXT NOT NULL,
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    away_ask_dollars REAL,
    home_ask_dollars REAL,
    away_ask_ml INTEGER,
    home_ask_ml INTEGER,
    volume_24h_away REAL,
    volume_24h_home REAL,
    PRIMARY KEY (snapshot_date, game_date, game_id)
  );
  CREATE INDEX IF NOT EXISTS idx_ml_snap_date ON kalshi_ml_markets_snapshot (snapshot_date);
  -- Totals: one row per game per snapshot_date, recording the rung
  -- whose strike matches the production override's chosen line
  -- (else Kalshi's default closest-to-$0.50 rung). market_line is a
  -- column (not in PK) because we keep only ONE rung per game per
  -- snapshot — the rung the override path used for game_log writes.
  -- If morning capture's market_line differs at lookup time, the
  -- line_moved branch in empirical-spread-roi handles it (sibling
  -- and snapshot both compared against morning's frozen line).
  -- PER-PASS KALSHI MARKET LOG. (2026-09-21)
  --
  -- The *_snapshot tables above are keyed (snapshot_date, game_date,
  -- game_id) and cleared per snapshot_date, so they hold ONE
  -- observation per PT day: whichever pass wrote last. Measured on the
  -- analysis copy before this change:
  --
  --   table          rows   same-day   day-before   >1 obs per game
  --   totals         1125         14         1111              14
  --   ml             1203         13         1190
  --   spread         7602         84         7518
  --
  -- Same-day presence is 14 of 1125 on totals. That is not Kalshi's
  -- behaviour, it is the clear: the 8PM and 11PM PT passes price
  -- TOMORROW, and their unscoped DELETE ... WHERE snapshot_date=?
  -- removed the game-day rows written earlier under the same PT date.
  --
  -- These tables key on the PASS and are never cleared, so "when did
  -- Kalshi's line move" and "did Kalshi have a line at the pass where
  -- Poly priced it" become answerable. captured_at is PT
  -- (nowPtIso, 'YYYY-MM-DD HH:MM:SS') -- this schema mixes PT and UTC
  -- in adjacent columns, so the zone is stated here and at every
  -- comparison site per CLAUDE.md.
  --
  -- The snapshot tables STAY, unchanged in shape and still written.
  -- services/clv-stats.js, services/baserunning-backtest.js and
  -- services/empirical-spread-roi.js read them by that key, and
  -- re-keying in place would have meant either migrating three
  -- consumers or inventing a captured_at for rows whose pass time is
  -- not recoverable. Old rows stay exactly readable; history starts
  -- here.
  --
  -- Size: ~15 games x ~8 passes x 180 days is order 20k rows a season
  -- for totals/ml. No pruning at that size.
  CREATE TABLE IF NOT EXISTS kalshi_totals_markets_log (
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    captured_at TEXT NOT NULL,          -- PT, from nowPtIso()
    snapshot_date TEXT NOT NULL,        -- PT day of the pass
    market_line REAL,
    over_ask_dollars REAL,
    under_ask_dollars REAL,
    over_price_ml INTEGER,
    under_price_ml INTEGER,
    PRIMARY KEY (game_date, game_id, captured_at)
  );
  CREATE TABLE IF NOT EXISTS kalshi_ml_markets_log (
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    snapshot_date TEXT NOT NULL,
    away_ask_dollars REAL,
    home_ask_dollars REAL,
    away_ask_ml INTEGER,
    home_ask_ml INTEGER,
    volume_24h_away REAL,
    volume_24h_home REAL,
    PRIMARY KEY (game_date, game_id, captured_at)
  );
  CREATE TABLE IF NOT EXISTS kalshi_spread_markets_log (
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    captured_at TEXT NOT NULL,
    snapshot_date TEXT NOT NULL,
    spread_team TEXT NOT NULL,
    spread_line REAL NOT NULL,
    yes_ask_dollars REAL,
    yes_bid_dollars REAL,
    no_ask_dollars REAL,
    no_bid_dollars REAL,
    yes_ask_ml INTEGER,
    no_ask_ml INTEGER,
    volume_24h REAL,
    PRIMARY KEY (game_date, game_id, captured_at, spread_team, spread_line)
  );
  CREATE TABLE IF NOT EXISTS kalshi_totals_markets_snapshot (
    snapshot_date TEXT NOT NULL,
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    market_line REAL,
    over_ask_dollars REAL,
    under_ask_dollars REAL,
    over_price_ml INTEGER,
    under_price_ml INTEGER,
    PRIMARY KEY (snapshot_date, game_date, game_id)
  );
  CREATE INDEX IF NOT EXISTS idx_totals_snap_date ON kalshi_totals_markets_snapshot (snapshot_date);
  -- Empirical spread signals. One row per (game_date, game_id,
  -- generated_at) — each odds-job run captures a fresh snapshot of
  -- the empirical edge analysis defined in services/empirical-
  -- spread-edge.js (top picks against the historical same-cell
  -- margin distribution). predictions_json carries up to 6 rows
  -- (3 spread_line rungs × 2 sides) as a JSON array of
  -- {spread_team, spread_line, kalshi_yes_ask_ml, implied_pct,
  --  empirical_pct, edge_pp}. top_edge_* are denormalized for cheap
  -- ORDER BY / threshold queries on the slate page.
  --
  -- [tz cutover: 2026-06-08]
  -- generated_at was UTC before fix/morning-capture-tz-anchor and is
  -- PT after. Existing UTC rows are NOT rewritten (PK component).
  -- The DEFAULT (datetime('now')) below is UTC — kept as a fallback
  -- only; the writer always supplies an explicit PT value via
  -- services/jobs.js nowPtIso(). The eventual ROI window readout
  -- must interpret rows with game_date <= 2026-06-08 as UTC.
  CREATE TABLE IF NOT EXISTS empirical_spread_signals (
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    generated_at TEXT NOT NULL DEFAULT (datetime('now')),
    -- 'gametime' = same-day refresh / odds-job pass (default — the
    -- current track that ships every runOddsJob). 'morning' = the
    -- D+1 first-eligible projected-lineup capture written by the
    -- 7:30am cron / POST /api/jobs/morning-capture. The delta
    -- between the two tracks per (game_date, game_id) is the
    -- user's realized CLV.
    capture_track TEXT NOT NULL DEFAULT 'gametime',
    model_total REAL,
    model_no_vig_home_prob REAL,
    cell_label TEXT,
    cell_sample_size INTEGER,
    predictions_json TEXT,
    top_edge_team TEXT,
    top_edge_line REAL,
    top_edge_yes_ask_ml INTEGER,
    top_edge_pp REAL,
    PRIMARY KEY (game_date, game_id, capture_track, generated_at)
  );
  CREATE INDEX IF NOT EXISTS idx_emp_spread_date ON empirical_spread_signals (game_date);
  CREATE INDEX IF NOT EXISTS idx_emp_spread_edge ON empirical_spread_signals (top_edge_pp DESC);
  -- Per-prediction outcome table for forward backtesting. One row
  -- per (game_date, game_id, spread_team, spread_line, generated_at)
  -- — captured at signal-emit time with NULL outcome/pnl; updated
  -- when the game grades. pnl_per_100 is the dollar profit/loss on
  -- a $100 stake at the original yes_ask_ml: +americanProfit on win,
  -- -100 on loss, 0 on push. This is the source of truth for the
  -- empirical-signal hindsight ROI.
  --
  -- [tz cutover: 2026-06-08]
  -- generated_at and graded_at were UTC before fix/morning-capture-
  -- tz-anchor and are PT after. graded_at switched from
  -- datetime('now') (UTC) to a bind parameter (PT). Existing UTC
  -- generated_at values are NOT rewritten (PK component); existing
  -- UTC graded_at values are left as-is. ROI window readout must
  -- interpret rows with game_date <= 2026-06-08 as UTC.
  -- CANDIDATE runline predictions, recorded forward. (2026-09-12)
  --
  -- NOT a display path and NOT a signal table. One row per
  -- (game, spread_team, spread_line, side, candidate) per odds pass,
  -- written by services/spread-candidate-margin-model.js so a candidate
  -- can be judged at season end against predictions that existed BEFORE
  -- the games did. The display gate (spread_edge_display_enabled) is
  -- untouched by anything here.
  --
  -- NO OUTCOME COLUMN, deliberately. The realized result is a property
  -- of the final margin and is derivable by joining game_log at
  -- evaluation time. A graded copy here would be a second source of
  -- truth for something already recorded.
  --
  -- candidate is part of the PK so a later refit lands as a NEW id
  -- beside this one rather than overwriting it -- the comparison
  -- between two frozen fits is the entire point.
  CREATE TABLE IF NOT EXISTS spread_candidate_predictions (
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    spread_team TEXT NOT NULL,
    spread_line REAL NOT NULL,
    side TEXT NOT NULL,                  -- 'lay' | 'take'
    candidate TEXT NOT NULL,             -- e.g. 'margin_model_B'
    generated_at TEXT NOT NULL,
    prob_pct REAL,                       -- candidate's P(cover), pp
    implied_pct REAL,                    -- posted ask, pp
    edge_pp REAL,                        -- prob_pct - implied_pct
    price_ml INTEGER,                    -- the ask you would transact at
    input_market_home_wp REAL,           -- inputs stored so a row can be
    input_market_total REAL,             -- re-derived after market_* moves
    PRIMARY KEY (game_date, game_id, spread_team, spread_line, side, candidate, generated_at)
  );
  CREATE INDEX IF NOT EXISTS idx_spread_cand_date
    ON spread_candidate_predictions (game_date, candidate);

  CREATE TABLE IF NOT EXISTS empirical_spread_outcomes (
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    spread_team TEXT NOT NULL,
    spread_line REAL NOT NULL,
    -- 'lay' = favorite -L (YES side of the Kalshi market);
    -- 'take' = opposite team +L, priced from the SAME row's no_ask
    -- (the real Kalshi-posted +runline price, not (1 - yes_ask)).
    -- Each spread market emits both legs as separate rows so each
    -- side grades independently and the price-freeze is preserved
    -- per side.
    side TEXT NOT NULL DEFAULT 'lay',
    -- See empirical_spread_signals.capture_track. Morning rows are
    -- the first-eligible D+1 lock; gametime rows are the existing
    -- live odds-job track. Both grade against the same final
    -- margin but each row carries its OWN frozen price, so the
    -- ROI delta per game = morning_pnl − gametime_pnl.
    capture_track TEXT NOT NULL DEFAULT 'gametime',
    -- Stable across runs: game_id|line|spread_team. Same value on
    -- both legs of a market so downstream can group them.
    pair_id TEXT,
    -- yes_ask_ml = THIS SIDE's price (lay -> Kalshi yes_ask;
    -- take -> Kalshi no_ask). Column name kept for back-compat
    -- with the pre-take schema; semantically it is the side's
    -- frozen price-at-signal-time.
    yes_ask_ml INTEGER NOT NULL,
    edge_pp REAL NOT NULL,
    cell_sample_size INTEGER NOT NULL,
    generated_at TEXT NOT NULL,
    actual_margin INTEGER,
    outcome TEXT,
    pnl_per_100 REAL,
    graded_at TEXT,
    PRIMARY KEY (game_date, game_id, spread_team, spread_line, side, capture_track, generated_at)
  );
  CREATE INDEX IF NOT EXISTS idx_emp_outcome_date ON empirical_spread_outcomes (game_date);
  CREATE INDEX IF NOT EXISTS idx_emp_outcome_ungraded ON empirical_spread_outcomes (game_date) WHERE outcome IS NULL;
  -- idx_emp_outcome_pair lives in the ALTER block below — on an
  -- existing deploy the table doesn't have pair_id yet at this
  -- point, so creating the index here would fail.
  -- Morning-capture lock-window state. One row per D+1 date; opened_at
  -- is the timestamp of the first morning-capture invocation that day.
  -- Records when the lock window opened — the actual
  -- "don't-re-write" guard is q.existsMorningSignalForGame inside
  -- generateMorningCapture, which checks per-game presence in
  -- empirical_spread_signals (capture_track='morning'). State row
  -- presence is observability, not enforcement.
  --
  -- Entry points that may upsert this row + invoke
  -- generateMorningCapture (all idempotent via existsMorningSignalForGame):
  --   * 7:30AM PT cron (services/jobs.js startCronJobs) — opens the
  --     lock window early. Structurally too early for Kalshi spread
  --     posting (~14:30-21:30 UTC on D-1), so usually finds zero
  --     eligible games at 7:30AM — kept as a harmless extra attempt
  --     and to set opened_at to a true PT-morning timestamp.
  --   * runOddsJob completion tail (services/jobs.js) — every
  --     successful odds-job pass chains a runMorningCaptureJob call
  --     for the same date, so games lock at the first odds run AFTER
  --     Kalshi posts their spread market. Recursion-guarded via
  --     opts.skipChainedMorningCapture on the inner runOddsJob.
  --   * POST /api/jobs/morning-capture — manual operator trigger.
  --
  -- [tz cutover: 2026-06-08]
  -- opened_at was UTC before fix/morning-capture-tz-anchor and is PT
  -- after. The single 2026-06-08 row was DELETE'd as part of that
  -- fix (so the next morning-capture invocation re-sets it PT-clean
  -- via INSERT OR IGNORE).
  CREATE TABLE IF NOT EXISTS morning_capture_state (
    game_date TEXT PRIMARY KEY,
    opened_at TEXT NOT NULL
  );
  -- Venue-comparison pregame snapshot (feat/venue-freeze-and-labels).
  -- The /admin/odds-comparison route fetches Poly + Kalshi orderbooks live
  -- via services/odds-comparison.js runComparison. That live fetch has no
  -- awareness of game_log.odds_locked_at (the 10-min-before-first-pitch
  -- freeze), which produced the MIL@STL bug: mid-game Poly +496 leaking
  -- into the venue flag on the slate card while the odds-capture side
  -- correctly stayed frozen at +173. Fix: cache the last pregame per-game
  -- comparison row here so the route can serve the frozen snapshot for
  -- any game where odds_locked_at IS NOT NULL instead of re-fetching live.
  --
  -- snapshot_json is the raw services/odds-comparison.js row (poly,
  -- kalshi, winner, totals_priced, totals_ladder_summary shape). Written
  -- opportunistically at the moment the route returns a comparison row
  -- for a game that is NOT yet locked; last write wins (INSERT OR
  -- REPLACE on (game_date, game_id)). Rows are ~2-3KB so a season's
  -- worth is well under a megabyte. No cleanup cron for now — cheap and
  -- audit-useful.
  CREATE TABLE IF NOT EXISTS venue_comparison_snapshot (
    game_date   TEXT NOT NULL,
    game_id     TEXT NOT NULL,
    snapshot_at TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    PRIMARY KEY (game_date, game_id)
  );
  -- empirical_market_captures — feat/morning-capture-ml-totals.
  -- Two-track (morning/gametime) freeze of moneyline and totals
  -- markets, mirroring the empirical_spread_outcomes pattern for
  -- spread markets but with a separate table because:
  --   - Spread rows are intrinsically per-side (lay/take with shared
  --     pair_id); pair-collapse picks the signaled side. ML and
  --     totals have no analogous pair — both sides are sides of one
  --     market, not separate Kalshi events. Forcing into the spread
  --     schema would mean inventing fake pair_ids and synthetic
  --     sides.
  --   - One row per market with both sides' prices satisfies the
  --     brief's "do not create two summable rows" constraint
  --     intrinsically.
  --   - PK shape (game_date, game_id, market_type, capture_track,
  --     generated_at) is the same skeleton as the spread table so
  --     the grader UPDATE key + regrade backfill remain consistent
  --     across market types.
  --
  -- Prices are stored in the SAME convention as game_log's market_*_ml
  -- columns: fee-adjusted via feeAdjustAmerican (Kalshi-direct path,
  -- jobs.js feeAdjustAmerican; totals via feeAdjustAmericanFromC) +
  -- the bettor-unfavorable 1-cent shift. Readout consumes them as
  -- stored — no re-derive, no re-shift.
  --
  -- signaled_side identifies the side the model emitted at capture
  -- time (the side the user would bet). Grading writes outcome +
  -- pnl_per_100 ONLY for that side; the unsignaled side stays NULL.
  -- The readout aggregates over signaled_side, so an ML market never
  -- contributes two summable plays.
  CREATE TABLE IF NOT EXISTS empirical_market_captures (
    game_date     TEXT NOT NULL,
    game_id       TEXT NOT NULL,
    market_type   TEXT NOT NULL,          -- 'ml' | 'total'
    capture_track TEXT NOT NULL,          -- 'morning' | 'gametime'
    generated_at  TEXT NOT NULL,          -- PT-anchored
    -- Frozen market state. For ML, market_line is NULL and
    -- over/under prices are NULL. For totals, away/home prices are
    -- NULL and market_line carries the O/U number at capture time.
    market_line     REAL,                 -- totals: e.g. 8.5; ML: NULL
    away_price_ml   INTEGER,              -- ML only
    home_price_ml   INTEGER,              -- ML only
    over_price_ml   INTEGER,              -- totals only
    under_price_ml  INTEGER,              -- totals only
    -- Signaled side at capture time. Derived from model_* vs
    -- market_* on game_log at capture. NULL when no side cleared
    -- SIGNAL_EMIT_FLOOR_PP — row still written (so we have a price
    -- history) but it contributes 0 plays to the readout.
    signaled_side     TEXT,               -- ML: 'home'|'away'; totals: 'over'|'under'
    signaled_edge_pp  REAL,
    signaled_price_ml INTEGER,            -- denormalized: price of signaled_side
    -- Outcome (post-grade) — for the signaled side only.
    away_score    INTEGER,
    home_score    INTEGER,
    actual_total  INTEGER,                -- away_score + home_score; totals grading
    outcome       TEXT,                   -- 'win' | 'loss' | 'push'
    pnl_per_100   REAL,
    graded_at     TEXT,
    PRIMARY KEY (game_date, game_id, market_type, capture_track, generated_at)
  );
  CREATE INDEX IF NOT EXISTS idx_emp_market_date     ON empirical_market_captures (game_date);
  CREATE INDEX IF NOT EXISTS idx_emp_market_ungraded ON empirical_market_captures (game_date) WHERE outcome IS NULL;
  CREATE INDEX IF NOT EXISTS idx_emp_market_type     ON empirical_market_captures (market_type);
  CREATE TABLE IF NOT EXISTS pitcher_game_log (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    game_date TEXT NOT NULL,
    team TEXT NOT NULL,
    pitcher_name TEXT NOT NULL,
    pitcher_mlb_id INTEGER,
    pitches_thrown INTEGER DEFAULT 0,
    appeared INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_pgl_team_date ON pitcher_game_log(team, game_date);
  CREATE TABLE IF NOT EXISTS pit_proj_ip (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    player_name TEXT NOT NULL,
    player_name_norm TEXT NOT NULL,
    team TEXT,
    ip_per_start REAL NOT NULL,
    season_ip REAL,
    season_gs INTEGER,
    is_override INTEGER DEFAULT 0,
    uploaded_at TEXT DEFAULT (datetime('now')),
    UNIQUE(player_name_norm)
  );
  CREATE INDEX IF NOT EXISTS idx_pit_proj_ip_team ON pit_proj_ip(team);

  -- FanGraphs RosterResource role classifier. Keyed by mlb_id so the
  -- signal survives team_rosters churn (clearRoster wipes per-team rows
  -- on every roster refresh; this side table preserves the last good FG
  -- pull per pitcher). role is 'SP' / 'RP' / 'CL'; the team_rosters role
  -- column is the resolved 'SP' or 'RP' (CL → RP) used by downstream
  -- bullpen/SP weight code. role_detail keeps FG's specific tag (SP1,
  -- CL, SU8, MID, LR, …) for debugging.
  CREATE TABLE IF NOT EXISTS pitcher_fg_role (
    mlb_id INTEGER PRIMARY KEY,
    player_name TEXT NOT NULL,
    team TEXT,
    role TEXT NOT NULL,
    role_detail TEXT,
    role_at TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'fangraphs'
  );
  CREATE INDEX IF NOT EXISTS idx_pitcher_fg_role_team ON pitcher_fg_role(team);

  -- Manual override — wins over both fg_role and the GS/G heuristic.
  -- Useful for fresh transactions FG hasn't indexed yet, or for the
  -- rare case where FG is flat-out wrong.
  CREATE TABLE IF NOT EXISTS pitcher_role_override (
    mlb_id INTEGER PRIMARY KEY,
    role TEXT NOT NULL,
    set_at TEXT NOT NULL DEFAULT (datetime('now')),
    reason TEXT
  );

  -- Pitcher wOBA override — patches the wOBA index in getWobaIndex().
  -- Used when FG has a clearly-wrong projection (e.g. a stale value FG
  -- hasn't refreshed). Name-keyed since wOBA lookups are name-based;
  -- separate override per (pitcher_name, vs_hand) so vs LHB and vs RHB
  -- can be overridden independently. set_at + reason for traceability
  -- — keep these obvious so we remember to remove the override when
  -- FG corrects the upstream data.
  CREATE TABLE IF NOT EXISTS pitcher_woba_override (
    player_name TEXT NOT NULL,
    vs_hand TEXT NOT NULL CHECK(vs_hand IN ('L','R')),
    woba REAL NOT NULL,
    set_at TEXT NOT NULL DEFAULT (datetime('now')),
    reason TEXT,
    PRIMARY KEY (player_name, vs_hand)
  );

  -- Per-game opener override. Wins over the auto-detection in
  -- detectOpeners. side ∈ ('away','home'). is_opener and planned_batters
  -- are stored as integers; bulk_guy is the pitcher name to write into
  -- bulk_guy_{side}. opener_name (optional) pins the opener's name
  -- into away_sp/home_sp for the side — needed because opener identity
  -- otherwise comes from RotoWire/statsapi via the lineup-job path and
  -- can't be corrected for misclassified games (e.g. was-cle 2026-05-25
  -- where RotoWire's lineup feed put the bulk in the SP slot). set_by
  -- + reason are free-form for debugging.
  CREATE TABLE IF NOT EXISTS opener_override (
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    side TEXT NOT NULL CHECK(side IN ('away','home')),
    is_opener INTEGER NOT NULL,
    bulk_guy TEXT,
    opener_name TEXT,
    planned_batters INTEGER,
    set_at TEXT NOT NULL DEFAULT (datetime('now')),
    set_by TEXT,
    reason TEXT,
    PRIMARY KEY (game_date, game_id, side)
  );
  -- Manual lineup override (feat/lineup-override-backend). Stores a full
  -- 9-batter replacement for a side, used while the RotoWire-projected
  -- lineup is stale (e.g. opposing SP flipped handedness and the team
  -- hasn't posted the platoon-adjusted lineup yet). Applied by
  -- runLineupJob ONLY while the side's incoming status is 'projected' —
  -- once RotoWire posts a 'confirmed' lineup, the override is
  -- auto-deleted (real beats guess).
  --
  -- lineup_json: JSON-serialized array of exactly 9 {name, hand, pos}
  -- entries IN BATTING ORDER. Order matters — perBatterEW
  -- (services/model.js ~162) weights each slot by PA_WEIGHTS[slot].
  CREATE TABLE IF NOT EXISTS lineup_override (
    game_date TEXT NOT NULL,
    game_id TEXT NOT NULL,
    side TEXT NOT NULL CHECK(side IN ('away','home')),
    lineup_json TEXT NOT NULL,
    set_at TEXT NOT NULL DEFAULT (datetime('now')),
    set_by TEXT,
    reason TEXT,
    PRIMARY KEY (game_date, game_id, side)
  );
`);


// Migrations for existing DBs

// One-time migration: bp_strong_weight / bp_weak_weight → 4 per-handedness keys.
// On pre-upgrade DBs both legacy keys exist; copy each value into both R and L
// slots (user's handedness split preference is unknown at this point), then
// drop the legacy rows. INSERT OR REPLACE so we overwrite the default seeds
// above. Fresh installs and re-runs are no-ops because the old keys are gone.
try {
  const _oldBpS = db.prepare("SELECT value FROM app_settings WHERE key='bp_strong_weight'").get();
  const _oldBpW = db.prepare("SELECT value FROM app_settings WHERE key='bp_weak_weight'").get();
  if (_oldBpS) {
    db.prepare("INSERT OR REPLACE INTO app_settings (key,value) VALUES ('bp_strong_weight_r', ?)").run(_oldBpS.value);
    db.prepare("INSERT OR REPLACE INTO app_settings (key,value) VALUES ('bp_strong_weight_l', ?)").run(_oldBpS.value);
  }
  if (_oldBpW) {
    db.prepare("INSERT OR REPLACE INTO app_settings (key,value) VALUES ('bp_weak_weight_r', ?)").run(_oldBpW.value);
    db.prepare("INSERT OR REPLACE INTO app_settings (key,value) VALUES ('bp_weak_weight_l', ?)").run(_oldBpW.value);
  }
  db.prepare("DELETE FROM app_settings WHERE key IN ('bp_strong_weight','bp_weak_weight')").run();
} catch(e) { /* no-op on fresh installs */ }

// One-time cleanup: the dynamic SP/RP weight adjustment that keyed off
// starter projected IP was removed — the two settings that fed it are no
// longer consulted by runModel, so drop them to keep app_settings honest.
// Fresh installs never seeded them either; this is purely for DBs that
// were created while the old seeds were in place.
try {
  db.prepare("DELETE FROM app_settings WHERE key IN ('sp_ip_baseline','sp_ip_weight_per')").run();
} catch(e) { /* no-op */ }

try { db.exec("ALTER TABLE game_log ADD COLUMN odds_flagged INTEGER DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN odds_flag_reason TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN xcheck_away_ml INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN xcheck_total REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN xcheck_over_price INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN xcheck_under_price INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN xcheck_total_source TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN total_source TEXT"); } catch(e) {}
// team_rosters position column (Build A: roster expansion to position players).
// Non-authoritative label — statsapi primary position; game logic reads the
// lineup's pos field. NULL on existing pitcher rows until next roster refresh.
try { db.exec("ALTER TABLE team_rosters ADD COLUMN position TEXT"); } catch(e) {}
// fielding_frv provenance (trailing-window ingest): which seasons the
// aggregate spans. NULL on rows from the earlier single-season ingest until
// the next refresh.
try { db.exec("ALTER TABLE fielding_frv ADD COLUMN season_start INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE fielding_frv ADD COLUMN season_end INTEGER"); } catch(e) {}
// pitcher_batted_ball_snapshot.source (2026-09-13). The table shipped in
// #390 without it; a plain ADD COLUMN is enough because the only rows that
// can exist so far are live captures, and a NULL source on those is read
// as 'live' by the backfill below rather than being guessed at write time.
try { db.exec("ALTER TABLE pitcher_batted_ball_snapshot ADD COLUMN source TEXT"); } catch(e) {}
// bip -> sample_tbf (2026-09-13). The strType=3 panel gives no BIP and no
// counts to reconstruct one, so the weight is TBF; a column named bip
// holding batters faced would be a name that lies. Safe as a plain rename:
// both tables were empty at the time of this change, because every write
// attempt had failed on the missing BIP column. Guarded and idempotent.
for (const _t of ['pitcher_batted_ball', 'pitcher_batted_ball_snapshot']) {
  try {
    const _cols = db.prepare('PRAGMA table_info(' + _t + ')').all().map(c => c.name);
    if (_cols.indexOf('bip') > -1 && _cols.indexOf('sample_tbf') === -1) {
      db.exec('ALTER TABLE ' + _t + ' RENAME COLUMN bip TO sample_tbf');
      console.log('[schema] ' + _t + ': renamed bip -> sample_tbf');
    }
  } catch (e) { console.error('[schema] ' + _t + ' bip rename failed: ' + (e && e.message)); }
}
try { db.exec("UPDATE pitcher_batted_ball_snapshot SET source='live' WHERE source IS NULL"); } catch(e) {}
// fielding_frv PK widening: mlb_id -> (mlb_id, position). (2026-09-12)
//
// SQLite cannot ALTER a primary key, so this is the standard rebuild:
// create, copy, drop, rename, inside one transaction. Idempotent -- it
// inspects the current key first and no-ops once the composite key is in
// place, so it costs one PRAGMA on every boot after the first.
//
// EXISTING ROWS ARE KEPT, NOT TRUNCATED. They are cross-position SUMS
// carrying the primary position's label, which is the OLD semantics; the
// next runFieldingFrvJob (6AM chain) replaces each player's row with one
// row per position he actually plays. In the interim the consumer finds
// the legacy row under the primary position and behaves exactly as it did
// before, so the migration is not a behaviour change on its own -- the
// ingest change is. Truncating instead would leave the term null until the
// next fetch, and an empty table is the one state the delete-missing guard
// exists to prevent.
try {
  const cols = db.prepare("PRAGMA table_info(fielding_frv)").all();
  const pkCols = cols.filter(c => c.pk > 0).map(c => c.name);
  const needsWiden = pkCols.length === 1 && pkCols[0] === 'mlb_id';
  if (needsWiden) {
    // A NULL position cannot be part of the new key. None exist today
    // (every row carries 3..9 from the Savant fetch); if one ever does it
    // is dropped here and the next fetch recreates it correctly.
    const nullPos = db.prepare("SELECT COUNT(*) n FROM fielding_frv WHERE position IS NULL").get().n;
    db.exec('BEGIN');
    db.exec(`CREATE TABLE fielding_frv_new (
      mlb_id INTEGER NOT NULL,
      name TEXT,
      total_runs REAL NOT NULL DEFAULT 0,
      outs_total INTEGER NOT NULL DEFAULT 0,
      position TEXT NOT NULL,
      season_start INTEGER,
      season_end INTEGER,
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (mlb_id, position)
    )`);
    db.exec(`INSERT INTO fielding_frv_new
      (mlb_id,name,total_runs,outs_total,position,season_start,season_end,updated_at)
      SELECT mlb_id,name,total_runs,outs_total,position,season_start,season_end,updated_at
      FROM fielding_frv WHERE position IS NOT NULL`);
    db.exec('DROP TABLE fielding_frv');
    db.exec('ALTER TABLE fielding_frv_new RENAME TO fielding_frv');
    db.exec('COMMIT');
    const after = db.prepare("SELECT COUNT(*) n FROM fielding_frv").get().n;
    console.log('[schema] fielding_frv PK widened to (mlb_id, position): ' + after + ' row(s) kept'
      + (nullPos ? ', ' + nullPos + ' NULL-position row(s) dropped' : ''));
  }
} catch (e) {
  try { db.exec('ROLLBACK'); } catch (e2) { /* no open tx */ }
  console.error('[schema] fielding_frv PK widening FAILED: ' + (e && e.message));
}
try { db.exec("ALTER TABLE game_log ADD COLUMN ml_source TEXT"); } catch(e) {}
// Player identity on wOBA rows (#473, 2026-10-02): FanGraphs PlayerId and
// MLBAM id, kept from the upload instead of discarded. NULL on rows written
// before this, until their key's next upload. utils/player-identity.js.
try { db.exec("ALTER TABLE woba_data ADD COLUMN fg_player_id TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE woba_data ADD COLUMN mlbam_id INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE woba_data_snapshot ADD COLUMN fg_player_id TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE woba_data_snapshot ADD COLUMN mlbam_id INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN xcheck_ml_source TEXT"); } catch(e) {}
// The odds job's moneyline cross-check on its last UNLOCKED pass (#484,
// 2026-10-02): 'cross-checked' | 'single-source' | 'no-market', and the second
// venue when there was one. Read by signal creation for display; NULL on rows
// priced before this column existed. Blocks nothing.
try { db.exec("ALTER TABLE game_log ADD COLUMN ml_xcheck_status TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN ml_xcheck_source TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN venue_id INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN venue_name TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN xcheck_home_ml INTEGER"); } catch(e) {}
// Unabated reference-only columns (feat/demote-unabated-from-betting-path,
// 2026-07-10). Per owner ruling: Unabated must not feed any bettable price.
// Its top-priority sportsbook value moves out of market_* / ml_source /
// total_source (which now hold Kalshi/Poly-only baselines) into these
// dedicated columns for reference-only UI display. The pre-existing
// xcheck_* columns keep holding Unabated's SECOND sportsbook (unchanged),
// so the totals-divergence flag semantics stay intact.
// market_total_at_emit (2026-09-10) — the market total FROZEN AT LOCK.
//
// REVISED 2026-09-11. It originally froze at the moment the cell was
// first COMPUTED, which was wrong in the direction that matters: the
// first computation is the 04:01-ish build, and a game's cell changes
// between that build and first pitch 28.3% of the time (104 of 367
// games over 30 days). Freezing at first computation pinned the card to
// a partition the market had already left.
//
// The stamp now happens in the SAME UPDATE that sets odds_locked_at
// (services/jobs.js, both lock sites), so it is atomic with the lock and
// cannot drift from it. Before lock the column is NULL and the cell is
// LIVE — it follows the current market total, re-derived every odds
// pass. At lock it freezes, and the graded outcome lands in that cell.
// Same live-vs-frozen split the ML box uses.
try { db.exec("ALTER TABLE game_log ADD COLUMN market_total_at_emit REAL"); } catch(e) {}

// Spread-signal provenance (2026-09-11). A persisted signal row now
// records WHICH total put the game in its cell, whether that total was
// still live or already locked, and which partition definition produced
// the label. Without these the card can show a cell but not say what it
// is a cell OF, and a partition change silently re-means every old row.
try { db.exec("ALTER TABLE empirical_spread_signals ADD COLUMN axis_total REAL"); } catch(e) {}
try { db.exec("ALTER TABLE empirical_spread_signals ADD COLUMN axis_frozen INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE empirical_spread_signals ADD COLUMN partition_version TEXT"); } catch(e) {}

// ONE-TIME CLEANUP (2026-09-11), paired with moving the stamp to lock.
// PR #371 stamped market_total_at_emit at first computation, so a row
// could carry a frozen axis while still unlocked and hours from first
// pitch. Under the lock-time rule an unlocked row must be NULL, so any
// pre-lock stamp is cleared. This is safe by construction: it only
// touches rows where odds_locked_at IS NULL, which post-lock
// immutability does not cover, and where the new design says the value
// should not exist. It is left running on every boot rather than gated
// to one shot ON PURPOSE -- pre-lock-stamped is an invariant violation,
// not a migration state, and the count is logged so a recurrence is
// visible instead of silently repaired.
try {
  const _preLockStamped = db.prepare(
    "UPDATE game_log SET market_total_at_emit = NULL "
    + "WHERE market_total_at_emit IS NOT NULL AND odds_locked_at IS NULL").run();
  if (_preLockStamped.changes) {
    console.warn('[spread-cells] cleared market_total_at_emit on '
      + _preLockStamped.changes + ' UNLOCKED row(s) — the axis is only'
      + ' frozen at lock. Expected once, after the 2026-09-11 deploy;'
      + ' a non-zero count on any later boot means something is stamping early.');
  }
} catch (e) {
  console.warn('[spread-cells] pre-lock stamp cleanup failed: ' + (e && e.message));
}

try { db.exec("ALTER TABLE game_log ADD COLUMN unabated_away_ml INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN unabated_home_ml INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN unabated_ml_source TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN unabated_total REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN unabated_over_price INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN unabated_under_price INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN unabated_total_source TEXT"); } catch(e) {}
// Per-field-group quality columns. Stored value is set inline at ingest;
// /api/games/:date computes the displayable state from age + odds_locked_at.
try { db.exec("ALTER TABLE game_log ADD COLUMN odds_quality TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN odds_quality_at TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN lineups_quality TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN lineups_quality_at TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN weather_quality TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN weather_quality_at TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN scores_quality TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN scores_quality_at TEXT"); } catch(e) {}
// Doubleheader support. game_id alone collided across legs of a doubleheader
// (UNIQUE(game_date, game_id) silently kept only one row); game_id now
// includes a -g{N} suffix from gameNumber > 1, and game_number/game_pk
// give us a stable handle off statsapi for cross-source matching.
try { db.exec("ALTER TABLE game_log ADD COLUMN game_number INTEGER DEFAULT 1"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN game_pk INTEGER"); } catch(e) {}
// Projected-lineup snapshot columns. Capture-once via COALESCE in the
// updateLineup statement; preserved across subsequent (projected or
// confirmed) updates so we can later diff the original projection
// against the eventual confirmed state.
// stint_count was added to player_baserunning_trailing after the
// initial trailing ingest shipped (71d117b). Idempotent ALTER for any
// DB that already created the table without the column.
try { db.exec("ALTER TABLE player_baserunning_trailing ADD COLUMN stint_count INTEGER"); } catch(e) {}
// pa / ab added later for the PA-weighted lineup-BsR construction
// (per-PA rate × lineup-slot PA weight). Idempotent ALTER, same pattern.
try { db.exec("ALTER TABLE player_baserunning_trailing ADD COLUMN pa INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE player_baserunning_trailing ADD COLUMN ab INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE player_baserunning_trailing_snapshot ADD COLUMN pa INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE player_baserunning_trailing_snapshot ADD COLUMN ab INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN proj_away_lineup_json TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN proj_home_lineup_json TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN proj_away_sp TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN proj_home_sp TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN proj_lineup_captured_at TEXT"); } catch(e) {}
// Per-source probable-SP capture (feat/pitcher-source-discrepancy-flag).
// statsapi_*_sp written by bootstrap, rotowire_*_sp written by RotoWire
// enrichment — each column owned by one source; the other passes null
// and COALESCE in upsertGame preserves. sp_source_conflict /
// sp_source_conflict_note are recomputed each lineup-job pass via a
// separate UPDATE (q.updateSpSourceConflict) using the two raw values.
// THE STARTER IDENTITY, not just his display name. (2026-09-14)
//
// game_log stored away_sp / home_sp as TEXT only, and statsapi gives
// "F. Last" for some sides, so every consumer needing the pitcher had to
// re-derive an id from an abbreviated name. That round trip was lossy by
// choice: the schedule feed already hydrates probablePitcher and
// services/scraper.js already read probablePitcher.id to look up pitch
// hand -- it dropped the id on the floor immediately afterwards.
//
// Measured cost of not having it over 2026-08-16..09-15: 32 of 830 SP
// appearances (3.9%) unresolvable by name even through the shared fuzzy
// matcher, and 4 of those ambiguous beyond rescue -- "E. Rodriguez"
// matches four pitchers in the index and carries no team key that
// separates them. An id has no ambiguity to resolve.
//
// The NAME STAYS as the display value and the #406 name resolver stays as
// the FALLBACK for rows whose feed carried no id. Additive: nothing reads
// less than it did before.
try { db.exec("ALTER TABLE game_log ADD COLUMN away_sp_id INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_sp_id INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN statsapi_away_sp TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN statsapi_home_sp TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN rotowire_away_sp TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN rotowire_home_sp TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN sp_source_conflict INTEGER DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN sp_source_conflict_note TEXT"); } catch(e) {}
// Kalshi-direct totals: implied "fair" total (observation-only, see
// runOddsJob's totals override block).
try { db.exec("ALTER TABLE game_log ADD COLUMN kalshi_implied_total REAL"); } catch(e) {}
// THE KALSHI ANCHOR LINE. (2026-09-17)
//
// The bettable Kalshi rung (a strike: 7.5, 8.5, ...) written on every pass
// Kalshi prices the game, and never cleared by another source. It exists
// because both rung anchors used to be inferred from
// `total_source = 'kalshi' AND market_total`, and a Poly-priced pass sets
// total_source = 'polymarket' -- which ERASED the anchor. The next pass with
// Kalshi silent then found nothing and fell to Poly's most-liquid rung, so a
// priced line could move 9.5 -> 8.5 with no market reason
// (scripts/test-odds-job-no-unabated.js pinned that as KNOWN GAP).
//
// NOT kalshi_implied_total: that is the CONTINUOUS de-vigged fair total
// (8.24), not a rung, so anchoring on it would re-snap through a
// nearest-within-0.5 search and can land on a strike Kalshi never priced.
// This column holds the strike itself.
try { db.exec("ALTER TABLE game_log ADD COLUMN kalshi_anchor_total REAL"); } catch(e) {}
// opener_override.opener_name (piece 1 of feat/opener-name-override).
// Allows a manual override to pin the OPENER's name into
// away_sp/home_sp, not just is_opener/bulk_guy. Existing override rows
// keep their existing semantics (NULL opener_name = "don't touch the
// SP slot"); new rows can optionally pin a name.
try { db.exec("ALTER TABLE opener_override ADD COLUMN opener_name TEXT"); } catch(e) {}
// THE OVERRIDE CARRIES THE IDENTITY, NOT JUST THE NAME. (2026-09-19)
//
// opener_override is the ONLY manual pitcher edit that survives a
// lineup refresh: runLineupJob deletes every unplayed row for the date
// (services/jobs.js ~2230 and ~2414) and re-inserts from the feeds, and
// detectOpeners re-reads this table on every pass and wins outright.
// The card's free-text SP edit did NOT survive, because it was a direct
// UPDATE on game_log with nothing to replay it from.
//
// So the roster picker writes HERE, and these columns carry what a
// dropdown selection actually knows:
//   opener_name_id / bulk_guy_id   -- MLBAM id, so the join key is real
//                                     rather than a name to re-resolve
//   opener_name_hand / bulk_guy_hand -- pitchHand from team_rosters,
//                                     replacing the operator's separate
//                                     R/L guess
//   pick_source                    -- 'active_roster' | 'season_roster'
//                                     | 'free_text'
//   off_roster                     -- 1 when the name came from the
//                                     free-text escape hatch, i.e. no
//                                     roster row backs it and the id is
//                                     NULL. Rendered as a loud badge on
//                                     the card; never silently accepted.
//
// Why an escape hatch at all: measured over 688 SP slots 2026-08-20..
// 09-14, matching on stripSfx(normName()), 6.1% of real starters were
// absent from the ACTIVE 26-man (IL/optioned/same-day callup) and 0.1%
// (1 of 688, SD/Joe Musgrove) were absent from active UNION season. A
// dropdown alone cannot represent that last case.
// Re-run: node scripts/test-pitcher-picker.js --coverage
try { db.exec("ALTER TABLE opener_override ADD COLUMN opener_name_id INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE opener_override ADD COLUMN opener_name_hand TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE opener_override ADD COLUMN bulk_guy_id INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE opener_override ADD COLUMN bulk_guy_hand TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE opener_override ADD COLUMN pick_source TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE opener_override ADD COLUMN off_roster INTEGER DEFAULT 0"); } catch(e) {}
// Soft-delete columns for the auto-prune path. fetchSchedule sets these
// when a previously-bootstrapped row's game_pk disappears from statsapi
// (cancellation, postponement to a different date, doubleheader
// consolidation, etc.). Hard delete is unsafe — the user may have a
// locked bet on the row whose audit trail we want to preserve.
//   is_removed       — 0 = active, 1 = soft-deleted (hidden from UI)
//   removed_at       — datetime('now') stamp when the prune fired
//   removed_reason   — string tag explaining why (see fetchSchedule for
//                      the values written today). Also written without
//                      flipping is_removed when locked bets block the
//                      delete: 'removed_from_schedule_but_has_locked_bets'.
try { db.exec("ALTER TABLE game_log ADD COLUMN is_removed INTEGER DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN removed_at TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN removed_reason TEXT"); } catch(e) {}

// cron_log observability columns. Added so runWeatherJob (and any future
// job that wants the same structured trail) can record per-game skip
// counts + reasons + duration in addition to the legacy
// games_updated/message fields. Other jobs continue writing the legacy
// 5-arg form via q.logCron; weather uses q.logCronStructured below.
//   games_skipped     — count of games the job declined to update this run
//   games_skipped_ids — comma-joined game_ids for the skipped set
//   skip_reasons      — JSON object: { reason_tag: count, ... }
//   duration_ms       — wall-clock duration of the job in milliseconds
try { db.exec("ALTER TABLE cron_log ADD COLUMN games_skipped INTEGER DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE cron_log ADD COLUMN games_skipped_ids TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE cron_log ADD COLUMN skip_reasons TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE cron_log ADD COLUMN duration_ms INTEGER"); } catch(e) {}

// Opener-detection columns. Phase 1 is purely additive: detectOpeners
// writes these per side after lineups are known, the API returns them,
// and the UI shows a badge — but no run-estimation code reads them yet.
// Phase 2 (behind a settings flag, separate PR) is what will actually
// change model behavior. Splitting here so a v3 cohort flip can be
// scheduled cleanly.
//   is_opener_game_{side}        — 1 when the listed SP is functioning
//                                  as an opener (FG says RP, recent
//                                  outings are short)
//   bulk_guy_{side}              — pitcher name expected to take the
//                                  bulk after the opener; null when
//                                  detection couldn't pick one
//   opener_planned_batters_{side} — typically 3-6, default 4 when no
//                                  better signal is available
//   opener_detected_at           — ISO timestamp of the most recent
//                                  detection pass for the row
try { db.exec("ALTER TABLE game_log ADD COLUMN is_opener_game_away INTEGER DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN is_opener_game_home INTEGER DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN bulk_guy_away TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN bulk_guy_home TEXT"); } catch(e) {}
// RotoWire's PRIM-tagged announced bulk pitcher. High-confidence signal
// preferred over identifyBulkGuy's historical-pattern scoring.
// THE BULK PITCHER GETS AN IDENTITY TOO. (2026-09-19)
//
// bulk_guy_{side} was a bare name, so every consumer re-derived an id
// from it -- services/jobs.js detectOpeners resolveMlbId does exactly
// that to compute {side}_bulk_forecast_ip.
//
// Measured coverage for the picker that fills these (2026-09-19,
// data/mlb.db, team_rosters refreshed 2026-09-14): 419 pitchers across
// 30 teams, 13-14 per team, 100% mlb_id and 100% hand. Re-run:
// node scripts/test-pitcher-picker.js
//
// RETRACTION (2026-09-19). This comment previously ended: "So the bulk
// slot was priced against a HARDCODED RIGHT HAND on every opener game."
// THAT WAS WRONG, and it was wrong in the direction that schedules
// work -- it was read as a live pricing defect and a follow-up
// measurement was opened against it.
//
// The 'R' literal at services/model.js buildOpenerOpts is real and is
// INERT. Inside getPitcherWoba the hand argument selects only the
// per-hand DEFAULT, applied via `?? d.vsLHB` -- consulted solely when
// the split is missing from the wOBA index. Real bulk pitchers are in
// the index, and on the one branch where the default would be read
// (source === 'fallback') buildOpenerOpts overwrites both splits with
// UNKNOWN_PITCHER_WOBA anyway.
//
// Correcting the hand on every side where it is genuinely wrong moves
// the consumed bulk wOBA on 0 of 222 opener sides -- and the premise
// checks out, so this is not "the hand happened to be R": 49 of those
// 222 sides (22.1%) have a genuinely LEFT-handed bulk.
// Re-run: node --max-old-space-size=1536 scripts/probe-bulk-hand-channel.js
// Full finding: docs/bulk-hand-measured-inert-2026-09-19.md
//
// So bulk_guy_{side}_hand is CAPTURED FOR FUTURE USE, NOT READ. Zero
// consumers across services/ routes/ utils/ db/. Keep it: the per-slot
// hand work (docs/per-slot-pitcher-hand-open-question-2026-09-19.md)
// is the thing that would need it, and that is registered-not-built.
try { db.exec("ALTER TABLE game_log ADD COLUMN bulk_guy_away_id INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN bulk_guy_home_id INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN bulk_guy_away_hand TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN bulk_guy_home_hand TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN bulk_guy_away_announced TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN bulk_guy_home_announced TEXT"); } catch(e) {}
// Tandem subtype (feat/sp-sp-tandem-forecast-split, 2026-07-04). Set by
// detectOpeners to 'sp_sp' when BOTH the opener AND the bulk are
// RR-fresh rotation SPs (SP1..SP5, role_at ≤7d). Consumed by model.js
// buildOpenerOpts, which then uses the forecast-driven split formula
// (opener_forecast × QUICK_HOOK_FACTOR / 9 for opener; bulk_forecast
// capped by 9 − opener × QH for bulk) instead of the opener-class
// anchor constants. NULL for classic openers / bullpen games /
// standard games — model.js falls through to the existing anchor path
// on NULL.
try { db.exec("ALTER TABLE game_log ADD COLUMN tandem_subtype_away TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN tandem_subtype_home TEXT"); } catch(e) {}
// SP projected IP/start from FG Depth Charts, captured at lineup-job time
// for diagnostic visibility on /api/games/<date>. processGameSignals does
// its own fresh lookup at signal-fire time via q.getPitcherProjIP, so
// these columns are observability-only — model behavior reads from the
// live lookup, not these stored values.
try { db.exec("ALTER TABLE game_log ADD COLUMN away_sp_proj_ip REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_sp_proj_ip REAL"); } catch(e) {}
// F4 SP IP-per-start forecast (Bayesian shrinkage; see services/model.js
// forecastSpIP). Diagnostic-only in this PR — the model does not yet
// consume these. PR 4 will wire them into the SP/bullpen weight split.
// Populated by runLineupJob, which builds the start index once per slate
// and forecasts for each side's SP and announced bulk pitcher. Standard
// games leave bulk columns null; opener games with PRIM-tagged bulk
// populate both. When SP is null (PRIM detected, no opener announced yet)
// the SP forecast column stays null and the model uses its existing
// bullpen-sourced fallback for the opener slot.
try { db.exec("ALTER TABLE game_log ADD COLUMN away_sp_forecast_ip REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_sp_forecast_ip REAL"); } catch(e) {}
// n_priors columns — count of clean current-season starts behind the
// forecast. Used by computeSpPitWeightFromForecast to apply a graduated
// confidence haircut on the SP weight: 0 priors → low-conf target
// (default 0.62), linear ramp to full forecast weight at ≥ N priors
// (default 3). Without these, a first-start-of-season pitcher gets
// SP_PIT_WEIGHT (0.80) — backwards from the design intent that
// low-confidence starters cede to the bullpen.
try { db.exec("ALTER TABLE game_log ADD COLUMN away_sp_forecast_n_priors INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_sp_forecast_n_priors INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN away_bulk_forecast_ip REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_bulk_forecast_ip REAL"); } catch(e) {}
// Opener forecasts: F4 forecast IP for the named opener pitcher in
// opener-mode games, computed with role='opener' baseline (1.35 IP =
// design weight 0.15 × 9). Only populated when bulk_guy_announced is
// set; null on regular games. Powers the opener weight in the
// upcoming opener/bulk redesign (PR B).
try { db.exec("ALTER TABLE game_log ADD COLUMN away_opener_forecast_ip REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_opener_forecast_ip REAL"); } catch(e) {}
// Bullpen wOBA persistence. Diagnostic capture of the bullpen wOBA values
// that runModel actually consumed at signal-fire time. The blended scalar
// (away/home_bullpen_woba) plus the by-hand splits (vs_l, vs_r) are written
// by processGameSignals immediately after the model UPDATE. Doesn't affect
// model behavior — purely enables future replay-style backtests at new
// settings once we accumulate enough v3+v4 cohort signals. Closes the gap
// flagged in the May 2026 calibration analysis where bullpen wOBA was
// computed in-memory and never persisted, blocking historical replay.
try { db.exec("ALTER TABLE game_log ADD COLUMN away_bullpen_woba REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_bullpen_woba REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN away_bullpen_woba_vs_l REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN away_bullpen_woba_vs_r REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_bullpen_woba_vs_l REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_bullpen_woba_vs_r REAL"); } catch(e) {}
// Catcher framing inputs persisted at processGameSignals time
// (feat/matchups-framing-impact). Stores the RAW per-game run-value
// (pre-MUTE, pre-ENABLED-gating) so the route can apply current
// settings at request time — that keeps the toggle live without
// requiring a rescore after settings flip.
// catcher_framing_state is an enum for honest empty-state display:
//   'applied'         framing rv resolved and applied
//   'no_lineup'       lineup hadn't been posted at compute time
//   'no_catcher'      lineup posted but no pos=C entry
//   'no_roster_match' catcher name didn't resolve to a roster mlb_id
//   'no_framing_data' mlb_id resolved but no 2026 or historical row
try { db.exec("ALTER TABLE game_log ADD COLUMN away_catcher_name TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_catcher_name TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN away_catcher_framing_rv_per_game REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_catcher_framing_rv_per_game REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN away_catcher_framing_state TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_catcher_framing_state TEXT"); } catch(e) {}
// PR 4 (v4 cohort): SP/bulk weights actually used in runModel. Captures
// the per-game variable weights derived from F4 forecasts, so future
// backtests can replay runModel knowing exactly which weight values fed
// the model at signal-fire time. NULL when the forecast was null (model
// fell back to fixed SP_PIT_WEIGHT — value will be SP_PIT_WEIGHT setting
// or default 0.80). bulk_weight_used is NULL except on opener-mode games
// with PRIM-tagged bulk pitchers.
try { db.exec("ALTER TABLE game_log ADD COLUMN away_sp_weight_used REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_sp_weight_used REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN away_bulk_weight_used REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_bulk_weight_used REAL"); } catch(e) {}
// PR B (opener/bulk redesign): realized PA-weighted opener and bullpen
// weights persisted alongside bulk weight. Only populated on opener-mode
// games (is_opener_game_* = 1); null on standard games where the SP/
// bullpen split is fully described by *_sp_weight_used + its complement.
try { db.exec("ALTER TABLE game_log ADD COLUMN away_opener_weight_used REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_opener_weight_used REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN away_bullpen_weight_used REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_bullpen_weight_used REAL"); } catch(e) {}
// Lineup baserunning (BsR) term, 2026-09-28 (utils/bsr-term.js). The
// per-side value processGameSignals computed and the status behind it
// ('ok', or why there is no number -- priced at 0 then). Written on every
// scoring pass, whether or not bsr_enabled is on, so the card and the
// harness read the number the price used: the harness replays it the way
// it replays framing (non-null state = the emit pass ran).
try { db.exec("ALTER TABLE game_log ADD COLUMN away_bsr_per_game REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_bsr_per_game REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN away_bsr_state TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_bsr_state TEXT"); } catch(e) {}
// BsR SHADOW. With the term on, the home win prob and the ML bet decision
// the model would have produced WITHOUT it, next to the decision it did
// produce -- so every game the term moves across the bet line is a query,
// not a replay. Decision is 'away' | 'home' | 'none'. NULL while the term
// is off (there is nothing to shadow).
try { db.exec("ALTER TABLE game_log ADD COLUMN bsr_off_home_wp REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN bsr_off_ml_decision TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN bsr_on_ml_decision TEXT"); } catch(e) {}
// TRENDS backtest (2026-09-29), display only. One trend_runs row per run of
// services/trends-backtest.js, carrying the pre-registration it ran under
// (docs/trends-preregistration-2026-09-29.md: commit + content sha256), and
// one trend_results row per scenario x variant x split. Nothing in the price
// or bet path reads either table.
db.exec(`
  CREATE TABLE IF NOT EXISTS trend_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    created_at TEXT NOT NULL,
    prereg_path TEXT NOT NULL, prereg_commit TEXT NOT NULL, prereg_sha256 TEXT NOT NULL,
    window_from TEXT NOT NULL, window_to TEXT NOT NULL, holdout_from TEXT NOT NULL,
    summary_json TEXT
  );
  CREATE TABLE IF NOT EXISTS trend_results (
    run_id INTEGER NOT NULL, scenario_id TEXT NOT NULL, name TEXT, kind TEXT,
    variant TEXT NOT NULL, split TEXT NOT NULL,
    n INTEGER, w INTEGER, l INTEGER, pushes INTEGER,
    win_pct REAL, win_lo REAL, win_hi REAL, implied_pct REAL, edge REAL,
    p_value REAL, q_value REAL, roi REAL, roi_lo REAL, roi_hi REAL, dollars REAL,
    both_teams_games INTEGER, too_small INTEGER, holdout TEXT, source_mix_json TEXT,
    PRIMARY KEY (run_id, scenario_id, variant, split)
  );
`);
try { db.exec("ALTER TABLE game_log ADD COLUMN opener_planned_batters_away INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN opener_planned_batters_home INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN opener_detected_at TEXT"); } catch(e) {}

// Phase 2 shadow-mode columns. Phase 2's opener-aware run estimation is
// always computed when a side is opener-led (regardless of the
// use_opener_logic flag) and persisted here. The flag selects which
// pair (model_* vs opener_model_*) feeds getSignals — the other
// stays as the comparison shadow. Lets us watch divergence for ≥1 week
// before flipping the flag and tainting v3.
try { db.exec("ALTER TABLE game_log ADD COLUMN opener_model_away_ml INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN opener_model_home_ml INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN opener_model_total REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN opener_model_computed_at TEXT"); } catch(e) {}

// Phase 2 follow-on: derived game_type label per side. Authoritative
// inputs are still is_opener_game_{side} + bulk_guy_{side} — this column
// is the rolled-up label that downstream model + UI read:
//   'standard'      — non-opener side (existing 75/25 SP/RP path)
//   'opener'        — opener-flagged AND a credible bulk man identified
//                     (3-way model split: 0.15/0.60/0.25)
//   'bullpen_game'  — opener-flagged but NO bulk man (true bullpen day —
//                     0.15 opener / 0.85 bullpen pool)
// Default 'standard' applies to existing rows automatically; the
// one-shot backfill below seeds the 'opener' / 'bullpen_game' labels
// for rows already detected before this PR.
try { db.exec("ALTER TABLE game_log ADD COLUMN game_type_away TEXT DEFAULT 'standard'"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN game_type_home TEXT DEFAULT 'standard'"); } catch(e) {}
try {
  const flag = db.prepare("SELECT value FROM app_settings WHERE key='game_type_backfill_done'").get();
  if (!flag) {
    const r = db.prepare(
      "UPDATE game_log SET " +
      "  game_type_away = CASE " +
      "    WHEN is_opener_game_away = 1 AND bulk_guy_away IS NOT NULL THEN 'opener' " +
      "    WHEN is_opener_game_away = 1 AND bulk_guy_away IS NULL     THEN 'bullpen_game' " +
      "    ELSE 'standard' END, " +
      "  game_type_home = CASE " +
      "    WHEN is_opener_game_home = 1 AND bulk_guy_home IS NOT NULL THEN 'opener' " +
      "    WHEN is_opener_game_home = 1 AND bulk_guy_home IS NULL     THEN 'bullpen_game' " +
      "    ELSE 'standard' END"
    ).run();
    db.prepare(
      "INSERT OR REPLACE INTO app_settings (key, value) VALUES ('game_type_backfill_done', datetime('now'))"
    ).run();
    console.log('[migration] game_type backfill: updated ' + r.changes + ' rows');
  }
} catch (e) {
  console.warn('[migration] game_type backfill failed (non-fatal): ' + e.message);
}

// Runline spread ingest (Step 1 of 3). Pure data layer — Step 2 will
// snapshot these onto bet_signals at fire time, Step 3 will surface
// runline ROI in the backtest tab. No model logic touches these
// columns yet.
//   market_{away,home}_spread        — signed REAL, almost always
//                                      ±1.5 for MLB runline (away
//                                      negative when favorite, etc.)
//   market_{away,home}_spread_price  — INTEGER American odds (e.g.
//                                      -140, +120). Treats 0 as null
//                                      via the cleanup at write site.
//   market_{away,home}_spread_quality — 'fresh' / 'stale' / null,
//                                      matches the per-field freshness
//                                      pattern used elsewhere.
//   market_spread_src                — source string (e.g. 'kalshi'),
//                                      mirrors ml_source / total_source.
try { db.exec("ALTER TABLE game_log ADD COLUMN market_away_spread REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN market_home_spread REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN market_away_spread_price INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN market_home_spread_price INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN market_away_spread_quality TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN market_home_spread_quality TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN market_spread_src TEXT"); } catch(e) {}

// One-shot Phase 2 flag flip. Sets use_opener_logic='true' (string;
// getSettings coerces to boolean) and stamps opener_logic_enabled_at
// with the wall-clock when the flip happened — that timestamp doubles
// as the idempotency marker. Subsequent deploys see a non-null
// timestamp and skip; user toggles via /api/settings persist across
// deploys (this won't override 'false' once a user has set it).
//
// Marks the v3 cohort taint boundary: opener-led games before the
// timestamp ran on the standard model; after, they run on the
// opener-aware path. Useful for future "ROI on opener-led games
// before vs after this deploy" analysis.
try {
  const enabledAt = db.prepare(
    "SELECT value FROM app_settings WHERE key='opener_logic_enabled_at'"
  ).get();
  if (!enabledAt) {
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('use_opener_logic', 'true') " +
      "ON CONFLICT(key) DO UPDATE SET value='true'"
    ).run();
    db.prepare(
      "INSERT INTO app_settings (key, value) VALUES ('opener_logic_enabled_at', datetime('now'))"
    ).run();
    console.log('[settings] use_opener_logic flipped to true on deploy at ' + new Date().toISOString());
  }
} catch (e) {
  console.warn('[migration] opener-logic flip failed (non-fatal): ' + e.message);
}

// pitcher_game_log richer capture (PR A of bulk-guy heuristic refinement).
// Statsapi's boxscore exposes innings, batters faced, and a gameStarted
// flag — we previously stored only pitches_thrown. The new columns let
// PR B's scored ranking distinguish "long relief 4+ IP" (bulk-guy
// signature) from "5-day rotation 6+ IP" (regular SP signature).
//   innings_pitched — REAL (parsed from "6.1" → 6.333... etc)
//   batters_faced   — INTEGER
//   was_starter     — 0/1 (statsapi's pitching.gamesStarted)
//   outing_type     — derived: 'start' (was_starter=1),
//                     'long_relief' (was_starter=0 AND IP >= 3),
//                     'short_relief' (otherwise). Stored so callers can
//                     filter without re-deriving on every read.
// No model behavior change in this PR — purely capture. PR B will
// consume these columns.
try { db.exec("ALTER TABLE pitcher_game_log ADD COLUMN innings_pitched REAL"); } catch(e) {}
try { db.exec("ALTER TABLE pitcher_game_log ADD COLUMN batters_faced INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE pitcher_game_log ADD COLUMN was_starter INTEGER DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE pitcher_game_log ADD COLUMN outing_type TEXT"); } catch(e) {}
// Historical backfill: rows created before this migration default to G1.
try { db.exec("UPDATE game_log SET game_number = 1 WHERE game_number IS NULL"); } catch(e) {}
// Rename legacy consensus_* columns on pre-upgrade DBs. The book-vs-book
// check replaces the old "sharp consensus" terminology — the column holds
// the same data shape (one secondary source's raw price) but the field
// name was misleading. RENAME COLUMN preserves any values already saved;
// the try/catch no-ops on fresh installs (no legacy columns) and on re-
// runs (already renamed). If both the new and old columns somehow exist
// simultaneously (interrupted migration), we copy then drop.
try {
  const cols = db.prepare("PRAGMA table_info(game_log)").all().map(c => c.name);
  const hasLegacy = cols.includes('consensus_away_ml') || cols.includes('consensus_home_ml');
  const hasNew    = cols.includes('xcheck_away_ml')    && cols.includes('xcheck_home_ml');
  if (hasLegacy && !hasNew) {
    db.exec("ALTER TABLE game_log RENAME COLUMN consensus_away_ml TO xcheck_away_ml");
    db.exec("ALTER TABLE game_log RENAME COLUMN consensus_home_ml TO xcheck_home_ml");
  } else if (hasLegacy && hasNew) {
    db.exec("UPDATE game_log SET xcheck_away_ml=COALESCE(xcheck_away_ml,consensus_away_ml), xcheck_home_ml=COALESCE(xcheck_home_ml,consensus_home_ml)");
    db.exec("ALTER TABLE game_log DROP COLUMN consensus_away_ml");
    db.exec("ALTER TABLE game_log DROP COLUMN consensus_home_ml");
  }
} catch(e) { /* no-op on fresh installs */ }
try { db.exec("ALTER TABLE bet_signals ADD COLUMN cohort TEXT DEFAULT 'v1'"); } catch(e) {}
// One-time backfill: signals without a cohort value belong to v1 (pre-cohort era).
try { db.exec("UPDATE bet_signals SET cohort='v1' WHERE cohort IS NULL"); } catch(e) {}
// v2 signals were produced against wrong Unabated source IDs — re-label as
// tainted so they don't contaminate current numbers. Idempotent: once all
// v2 rows have been retagged, future runs update 0 rows. New signals are
// written as v3 (see services/jobs.js + routes/api.js).
try { db.exec("UPDATE bet_signals SET cohort='v2-tainted' WHERE cohort='v2'"); } catch(e) {}
// c7b2ffa source-ID bug period is concluded. The v3-tainted migration was a
// one-shot that has already run on the production database. Do NOT reintroduce
// — its "older than 2 minutes" predicate triggered on every deploy and
// re-tainted healthy v3 signals.
// One-shot unification: merge existing v3-tainted rows back into v3. The
// historical separation isn't worth the UI confusion. Idempotent: once all
// v3-tainted rows have been merged, future runs update 0 rows.
try { db.exec("UPDATE bet_signals SET cohort='v3' WHERE cohort='v3-tainted'"); } catch(e) {}
// User was tuning model inputs through 2026-04-23. v3 cohort is reserved
// for the stable post-tuning period starting 2026-04-24 — earlier v3 rows
// are reclassified as v3-pretuning so the default 'v3 (current)' Backtest
// filter shows only the clean evaluation set. Idempotent: once all v3 rows
// dated before the cutoff have been retagged, future runs update 0 rows
// (new signals get cohort='v3' with today's game_date, which is post-cutoff).
try { db.exec("UPDATE bet_signals SET cohort='v3-pretuning' WHERE cohort='v3' AND game_date < '2026-04-24'"); } catch(e) {}

// v4 cohort backfill: PR 4 (v4 SP weight modulation) merged 2026-05-12.
// Signals on or after that date should be tagged v4, not v3. Catches any
// signals that fired between PR 4 merge and the jobs.js cohort-tagging
// fix (the tagging code wasn't updated when PR 4 merged — about 24-48
// hours of signals were stamped v3 by mistake). Idempotent: subsequent
// boots update 0 rows because new signals are tagged v4 directly.
try { db.exec("UPDATE bet_signals SET cohort='v4' WHERE cohort='v3' AND game_date >= '2026-05-12'"); } catch(e) {}

// v5 cohort backfill: wOBA blend retuned from 0.70/0.30 to 0.45/0.55 on
// 2026-05-20. Signals on or after that date belong to v5. NOTE: the
// blend only actually changed mid-day 2026-05-20, so any 5/20 signals
// fired that morning under the old blend must be RE-FIRED at the new
// blend (via lineup-job rescore) for this tag to be accurate — the
// re-fire is the source of truth, this UPDATE just keeps the tag
// consistent. Idempotent: subsequent boots update 0 rows because new
// signals are tagged v5 directly by jobs.js.
try { db.exec("UPDATE bet_signals SET cohort='v5' WHERE cohort='v4' AND game_date >= '2026-05-20'"); } catch(e) {}

// v7 cohort backfill: cutover 2026-07-06 (docs/cohort-v7-cutover-2026-07-05.md).
// Catches any signals mis-tagged v6 because the cohort-ladder code hadn't
// deployed yet at scoring time. Idempotent: subsequent boots update 0
// rows because new signals for 2026-07-06+ game_dates are tagged v7
// directly by services/jobs.js. Signals for 2026-07-05 or earlier stay v6
// correctly — this only touches future game_dates.
try { db.exec("UPDATE bet_signals SET cohort='v7' WHERE cohort='v6' AND game_date >= '2026-07-06'"); } catch(e) {}

// Manual-bet mistag backfill (2026-07-06).
// Before fix/locked-bet-visibility, routes/api.js POST /signals/manual
// hardcoded cohort='v3' at line 4754. Every manually-logged bet since
// the v3 era got that stale tag, invisible under any modern default
// cohort filter. Retag by game_date using the same ladder as
// services/jobs.js cohortForGameDate(). Restricted to bet_locked_at
// IS NOT NULL AND game_date >= '2026-05-12' so real v3 rows (games
// from 2026-04-24 to 2026-05-11) aren't disturbed. Idempotent —
// subsequent boots update 0 rows once the code fix propagates.
try {
  db.exec(
    "UPDATE bet_signals SET cohort = CASE " +
    "  WHEN game_date >= '2026-07-06' THEN 'v7' " +
    "  WHEN game_date >= '2026-05-30' THEN 'v6' " +
    "  WHEN game_date >= '2026-05-20' THEN 'v5' " +
    "  WHEN game_date >= '2026-05-12' THEN 'v4' " +
    "  ELSE 'v3' END " +
    "WHERE cohort = 'v3' AND bet_locked_at IS NOT NULL AND game_date >= '2026-05-12'"
  );
} catch(e) {}

// Duplicate-row cleanup (2026-07-07). Prior locked-bet-visibility PR
// added `AND bet_line IS NULL` to the dedupe DELETE in
// services/jobs.js processGameSignals — that broke the invariant that
// each rerun ended with one row per (game, type, side). Each rerun
// left the old locked row + added a new one; restore-locks then
// stamped both identically, producing 5-7× duplicates on
// rerun-heavy days (mainly 2026-07-06).
//
// This migration collapses duplicates by keeping ONE row per
// (game_date, game_id, signal_type, signal_side):
//   - If any row in the group has bet_locked_at set: keep the row
//     with the EARLIEST bet_locked_at (the ORIGINAL lock event —
//     later rows are echo-stamps from restore-locks reruns). Ties
//     broken by MIN(id).
//   - Otherwise: keep MAX(id) (freshest reruns' row for unlocked
//     signals).
// Deletes are audit-logged with action='dedupe_cleanup'. Idempotent —
// subsequent boots delete 0 rows once run.
try {
  const dupGroups = db.prepare(
    "SELECT game_date, game_id, signal_type, signal_side, COUNT(*) AS n " +
    "FROM bet_signals GROUP BY game_date, game_id, signal_type, signal_side HAVING COUNT(*) > 1"
  ).all();
  if (dupGroups.length > 0) {
    console.log('[dedupe-cleanup] found ' + dupGroups.length + ' duplicate (game,type,side) groups');
    let deleted = 0;
    for (const g of dupGroups) {
      // Row selection: locked-earliest else MAX(id).
      const rows = db.prepare(
        "SELECT id, bet_locked_at FROM bet_signals " +
        "WHERE game_date=? AND game_id=? AND signal_type=? AND signal_side=? " +
        "ORDER BY (CASE WHEN bet_locked_at IS NULL THEN 1 ELSE 0 END), bet_locked_at ASC, id ASC"
      ).all(g.game_date, g.game_id, g.signal_type, g.signal_side);
      // rows[0] is the survivor by our ordering
      const keepId = rows[0].id;
      const deleteIds = rows.slice(1).map(r => r.id);
      for (const id of deleteIds) {
        try {
          const row = db.prepare("SELECT id, signal_type, signal_side, bet_line, bet_locked_at, closing_line, clv FROM bet_signals WHERE id=?").get(id);
          if (row) {
            db.prepare(
              "INSERT INTO bet_signal_audit (signal_id, game_date, game_id, signal_type, signal_side, action, bet_line, closing_line, clv, source, detail) " +
              "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
            ).run(id, g.game_date, g.game_id, row.signal_type, row.signal_side, 'dedupe_cleanup',
                  row.bet_line, row.closing_line, row.clv,
                  'schema_boot_migration_2026-07-07',
                  'kept_id=' + keepId + ', duplicate_group_size=' + rows.length);
          }
        } catch(e) { /* audit failure must not block dedupe */ }
        db.prepare("DELETE FROM bet_signals WHERE id=?").run(id);
        deleted++;
      }
    }
    console.log('[dedupe-cleanup] deleted ' + deleted + ' duplicate rows');
  }
} catch(e) {}

// Runline companion capture (Step 2 of 3 in runline workstream).
// ML signals snapshot the spread (-1.5 / +1.5) line + price + source
// at fire time, then get graded against the eventual game result so
// we can compare ML signal ROI against the corresponding runline bet.
// Total signals leave these null (Step 1 ingest is intentionally
// ML-companion only). Forward-only — historical ML signals fired
// before this PR have no captured spread data and stay null.
//   companion_spread_line     — REAL, ±1.5 from the side's perspective
//   companion_spread_price    — INTEGER American odds, e.g. -140
//   companion_spread_outcome  — 'win' / 'loss' / 'pending'  (no push
//                                possible on ±1.5 in MLB)
//   companion_spread_pnl      — REAL, $100-to-win basis (matches the
//                                existing pnl column convention)
//   companion_spread_src      — TEXT, source string copied from
//                                game_log.market_spread_src at fire
try { db.exec("ALTER TABLE bet_signals ADD COLUMN companion_spread_line REAL"); } catch(e) {}
try { db.exec("ALTER TABLE bet_signals ADD COLUMN companion_spread_price INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE bet_signals ADD COLUMN companion_spread_outcome TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE bet_signals ADD COLUMN companion_spread_pnl REAL"); } catch(e) {}
try { db.exec("ALTER TABLE bet_signals ADD COLUMN companion_spread_src TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN wind_speed REAL DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN wind_dir REAL DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN wind_factor REAL DEFAULT 0"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN temp_f REAL DEFAULT NULL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN temp_run_adj REAL DEFAULT 0"); } catch(e) {}
// Weather contamination tag (2026-07-27). Text reason string when this
// game's weather was wrong AT SIGNAL-EMIT TIME. NULL = the emit-time
// weather is trusted.
//
// THIS COLUMN MEANS TWO DIFFERENT THINGS AND THEY CAME APART (2026-09-12).
// Read this before using it as a filter:
//
//   (a) "the emit-time price used bad weather" — ALWAYS true while the
//       tag is set, permanently, because the signal was emitted against
//       whatever the weather columns held that day. Anything reading a
//       stored emit-time artifact (bet_signals, game_log.model_total as a
//       VALUE, ROI, CLV) must keep filtering on this column.
//
//   (b) "the weather columns in this row are bad right now" — NO LONGER
//       implied by the tag. The season archive backfill
//       (weather_backfill_season, first live write 2026-08-05 23:22:25Z)
//       rewrote the weather columns through the FIXED park-local-hour
//       path, and the naive-hour tagging job ran the next day
//       (2026-08-06 10:49 PT) against rows that had already been
//       corrected. So all 738 naive_hour rows carry correct columns under
//       a tag describing a defect that is no longer in them. The 56 ath_*
//       rows are the opposite: the backfill RESTORED them from its
//       pre-write snapshot, so their columns are still the pre-fix values.
//
// Sense (b) now lives in weather_inputs_valid below. The comment this
// replaced claimed "historical values are NOT overwritten — contamination
// is tagged, not silently re-scored"; that was true of the tagging jobs
// themselves and false of the row state, because the backfill had already
// rewritten them. Measured, re-runnable:
//   node scripts/verify-weather-inputs-valid.js
try { db.exec("ALTER TABLE game_log ADD COLUMN weather_contamination_reason TEXT"); } catch(e) {}
// Weather input validity (2026-09-12). 1 = the persisted
// wind_*/temp_f/wind_factor/temp_run_adj in THIS ROW were produced by a
// park-local-hour-correct, correct-coordinates code path, so a harness
// that RE-SCORES from these columns can trust them. 0/NULL = it cannot.
// This is sense (b) above, split out from the contamination tag.
//
// Not the same population as weather_contamination_reason IS NULL:
//   naive_hour tagged   738 rows -> valid=1 (corrected 2026-08-05/06)
//   ari_roof_* tagged     3 rows -> valid=1 (recomputed under actual roof)
//   ath_*      tagged    56 rows -> valid=0 (restored from pre-fix snapshot)
//   untagged           1320 rows -> valid=1 except 1 row with no temp_f
// Verified per row, not inferred: 17/18 sampled naive_hour rows reproduce
// the archive value at the park-local hour to 0.00F and 0/18 match the
// naive ET hour, while sampled ath_* rows match neither their current park
// nor a clean derivation. Re-run: node scripts/verify-weather-inputs-valid.js
//
// Maintained at the ingest layer (q.updateWindData + the jobs.js copy set
// it to 1 on every live weather write) and backfilled for history by the
// boot migration below, with scripts/set-weather-inputs-valid.js as the
// explicit, assertion-carrying entry point.
try { db.exec("ALTER TABLE game_log ADD COLUMN weather_inputs_valid INTEGER"); } catch(e) {}
// One-time backfill, same shape as the game_number one above: classify
// rows that have no verdict yet, never overwrite one. Idempotent, so it is
// a no-op on every boot after the first.
//
// This runs at boot ON PURPOSE. The consumers switched to
// `weather_inputs_valid = 1` in the same PR, and a column that is NULL
// until someone remembers to run a script would make every calibration
// harness return only rows written since the deploy — a silent
// degradation, not an error. Same failure shape as the 2026-07-11
// demotion incident: the replacement writer has to be live BEFORE the
// consumers depend on it. Here they ship together, so the fill has to
// happen wherever the schema does.
try {
  const wiv = require('../utils/weather-inputs-valid');
  wiv.assertGapEmpty(db);
  const r = wiv.backfillNullFlags(db);
  if (r.scanned) {
    console.log('[schema] weather_inputs_valid backfill: ' + r.scanned + ' unclassified rows -> '
      + r.valid + ' valid, ' + r.invalid + ' invalid');
  }
} catch (e) {
  // Loud but non-fatal: a boot must not die here, and a wrong/missing fill
  // shows up immediately as a harness with an empty corpus.
  console.error('[schema] weather_inputs_valid backfill FAILED: ' + e.message);
}
// Market contamination tag (2026-08-22). Deliberately the SAME SHAPE as
// weather_contamination_reason above: one nullable text reason, NULL =
// trusted, consumers filter IS NULL. Not a multi-tag column and not a
// join table -- when two contaminations coincide, one reason wins and the
// IS NULL filter still excludes the row correctly, which is the only
// property the filter needs.
//
// Set when the persisted market_*_ml is known to have moved AFTER real
// first pitch, i.e. the stored "market price" embeds information about a
// game already in progress. Measured, not assumed: 141 ML signals had a
// stored line differing from the last pre-first-pitch capture, with a
// bimodal |change| distribution -- median 4 points (ordinary drift) but a
// 12% tail at 100+ points, topping out at 543 (mil-pit 2026-07-11, -132
// -> +411, a favorite that became a heavy dog while losing).
//
// As with weather: HISTORICAL VALUES ARE NOT OVERWRITTEN. The stored line
// still faithfully records what the model saw at emit time, and logged
// bets keep the price they were logged at. Tagging preserves the
// evidence; invalidating would destroy it.
//
// The LIVE PATH IS UNAFFECTED -- this is an analysis filter only.
try { db.exec("ALTER TABLE game_log ADD COLUMN market_contamination_reason TEXT"); } catch(e) {}

// Totals bet PRICE, separate from the totals bet LINE. (2026-08-23)
//
// THE AMBIGUITY THIS RESOLVES. bet_line does double duty by signal type:
//   ML    -- the line IS the price (-150), so one column suffices.
//   Total -- a bet has TWO numbers: the total (8.5) and the juice (-110).
// One column cannot hold both, and the codebase disagreed with itself
// about which one it held. services/model.js:1607 asserted "bet_line on
// totals is the line number, not the price" and graded accordingly, while
// 37 of 38 logged totals rows actually contained a PRICE (-127..+125).
// One row contained a total (bet_line=9 on 2026-04-15 was-pit, whose
// market_line is also 9), which is what the one-click UI writes today --
// it defaults to sig.market_line, and for a Total that is the total.
//
// SETTLED SEMANTICS from here:
//   Total: bet_line = the TOTAL you got, bet_price = the JUICE you got.
//   ML:    bet_line = the price you got, bet_price stays NULL.
// This matches the model.js comment and the UI's existing behaviour, and
// the historical price values are migrated into bet_price rather than
// discarded (scripts/backfill-totals-bet-price.js).
//
// NOTE ON CLV: totals CLV remains NULL even with a captured bet price,
// because closing_line on totals holds the closing TOTAL, not a closing
// price (observed range -104..13.5 -- the column is mixed). Real totals
// CLV needs a closing_price column; filed, not built here.
try { db.exec("ALTER TABLE bet_signals ADD COLUMN bet_price INTEGER"); } catch(e) {}

// Closing juice, the other half of the closing capture. (2026-08-23)
//
// closing_line on a Total holds the closing TOTAL; this holds the closing
// PRICE for the bet side. Mirrors bet_line / bet_price so one mental model
// covers both ends of a totals bet.
//
// WHY BOTH. Across 739 games with multiple captures the total moved in
// 295 (39.9%) and the over price moved in 720 (97.4%). A totals CLV built
// on the line alone would miss the movement in almost every game.
//
// WHY THIS WAS EMPTY BEFORE. Both closing-capture paths filtered
// signal_type='ML' (jobs.js, and the bulk endpoint in routes/api.js), so
// totals were never captured at all. The 761 pre-existing totals
// closing_line values are exact copies of market_line -- zero of 761
// differ, which is the signature of a capture that never ran rather than
// a market that never moved. Those are NOT backfilled: there is no source
// to recover a closing value that was never observed.
try { db.exec("ALTER TABLE bet_signals ADD COLUMN closing_price INTEGER"); } catch(e) {}

// Pitcher career reference, from statsapi. (2026-08-23)
//
// WHY A NEW TABLE. pitcher_game_log is SINGLE-SEASON (2026-03-03 onward),
// so it carries no debut date and no career innings. The rookie/low-sample
// hypothesis needs both: "rookie" is a career-experience notion, and
// "below the actuals gate" is a season-sample notion, and 232 of 438
// starters sit below the gate -- a population that is rookies PLUS spot
// starters, openers, callups, post-injury returns and trade acquisitions.
// Separating those requires career data the DB does not otherwise have.
//
// career_ip / career_bf / career_gs are AS-OF-FETCH totals, i.e. they
// INCLUDE 2026. Any as-of-game-date use must subtract the 2026
// contribution on or after that date from pitcher_game_log -- using them
// raw is look-ahead, the exact error the ticket warns about for season BF.
// See scripts/build-rookie-cohorts.js, which does the subtraction.
try { db.exec(`CREATE TABLE IF NOT EXISTS pitcher_debut (
  pitcher_mlb_id INTEGER PRIMARY KEY,
  pitcher_name   TEXT,
  mlb_debut_date TEXT,
  career_ip      REAL,
  career_bf      INTEGER,
  career_gs      INTEGER,
  fetched_at     TEXT NOT NULL DEFAULT (datetime('now'))
)`); } catch(e) {}
//
// HISTORICAL NOTE (2026-08-23): 762 totals rows previously carried a
// closing_line that was FABRICATED, not observed -- GET /backtest ran
// `UPDATE bet_signals SET closing_line = market_line` on every request,
// so the "closing" line was a copy of the emit line. Those 762 were
// NULLED deliberately on 2026-08-23, not lost: each is preserved in
// bet_signal_audit with action='null_fabricated_closing' and the old
// value. A totals row with closing_line set but closing_price NULL should
// not exist after that date; if one appears, something is writing a
// closing line without capturing the price. See
// docs/get-mutations-audit-2026-08-23.md.

try { db.exec("ALTER TABLE game_log ADD COLUMN roof_status TEXT DEFAULT NULL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN roof_confidence TEXT DEFAULT 'estimated'"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN game_time TEXT"); } catch(e) {}try { db.exec("ALTER TABLE game_log ADD COLUMN odds_locked_at TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN over_price INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN lineup_status TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN away_lineup_status TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN home_lineup_status TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN proj_model_away_ml INTEGER"); } catch(e) {}
  try { db.exec("ALTER TABLE game_log ADD COLUMN proj_market_away_ml INTEGER"); } catch(e) {}
  try { db.exec("ALTER TABLE game_log ADD COLUMN proj_market_home_ml INTEGER"); } catch(e) {}
  try { db.exec("ALTER TABLE game_log ADD COLUMN proj_market_total REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN proj_model_home_ml INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN proj_model_total REAL"); } catch(e) {}
  try { db.exec("ALTER TABLE game_log ADD COLUMN proj_market_away_ml INTEGER"); } catch(e) {}
  try { db.exec("ALTER TABLE game_log ADD COLUMN proj_market_home_ml INTEGER"); } catch(e) {}
  try { db.exec("ALTER TABLE game_log ADD COLUMN proj_market_total REAL"); } catch(e) {}
try { db.exec("ALTER TABLE bet_signals ADD COLUMN bet_line INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE bet_signals ADD COLUMN bet_locked_at TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE bet_signals ADD COLUMN closing_line INTEGER"); } catch(e) {}
try { db.exec("ALTER TABLE bet_signals ADD COLUMN clv REAL"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN under_price INTEGER"); } catch(e) {}

// Real first pitch, as a proper UTC timestamp. (2026-08-22)
//
// game_log.game_time is a DISPLAY STRING ("2:10 PM ET"). It cannot be
// compared to anything, it carries no date, and it is the SCHEDULED time
// -- it does not move when a game is delayed. Every attempt to ask "was
// this price captured before or after the game started" using that column
// is a string comparison that silently succeeds and means nothing; that
// exact mistake produced a bogus 100%-after result on 2026-08-22 before it
// was caught.
//
// These three columns are the machine-readable replacement. game_time is
// deliberately left alone: it is what the UI renders, and rewriting it
// would be a display change riding along with a data fix.
//
//   scheduled_start_utc -- statsapi gameData.datetime.dateTime. What the
//                          schedule says. Fixed once published.
//   first_pitch_utc     -- statsapi gameData.gameInfo.firstPitch. When the
//                          game ACTUALLY started. Absent until the game
//                          begins, and REFLECTS DELAYS: a 16:35 scheduled
//                          game that starts at 18:52 reports 18:52 here.
//   game_status         -- statsapi status.detailedState (Scheduled,
//                          Pre-Game, In Progress, Final, Postponed, ...).
//                          The authority on whether a game is live right
//                          now, for the case where first_pitch_utc has not
//                          been written yet.
//
// Consumers must prefer first_pitch_utc and fall back to
// scheduled_start_utc + a buffer, never to game_time.
try { db.exec("ALTER TABLE game_log ADD COLUMN scheduled_start_utc TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN first_pitch_utc TEXT"); } catch(e) {}
try { db.exec("ALTER TABLE game_log ADD COLUMN game_status TEXT"); } catch(e) {}
try { db.exec("CREATE INDEX IF NOT EXISTS idx_game_log_first_pitch ON game_log(first_pitch_utc)"); } catch(e) {}

// empirical_spread_outcomes — feat/empirical-spread-plus-run upgrade.
// Existing deploys created the table under the prior commit's schema
// without `side` / `pair_id` and with a PK that didn't include side.
// SQLite can't ALTER a PRIMARY KEY in-place, so this block detects an
// old shape (column `side` missing) and does a one-time rename →
// recreate → copy. New deploys hit the CREATE TABLE IF NOT EXISTS
// above directly and skip this block entirely.
//
// Old rows materialize as side='lay' (the only kind the prior code
// produced) with pair_id=NULL. Backfilling pair_id retroactively
// would require re-joining game_log + kalshi_spread_markets per row;
// not worth it because pair_id is only consumed by NEW signal
// generation downstream — the historical rows that were already
// graded don't need pairing.
try {
  const cols = db.prepare("PRAGMA table_info(empirical_spread_outcomes)").all();
  const hasSide = cols.some(c => c.name === 'side');
  if (cols.length && !hasSide) {
    db.exec(`
      ALTER TABLE empirical_spread_outcomes RENAME TO empirical_spread_outcomes_old;
      CREATE TABLE empirical_spread_outcomes (
        game_date TEXT NOT NULL,
        game_id TEXT NOT NULL,
        spread_team TEXT NOT NULL,
        spread_line REAL NOT NULL,
        side TEXT NOT NULL DEFAULT 'lay',
        pair_id TEXT,
        yes_ask_ml INTEGER NOT NULL,
        edge_pp REAL NOT NULL,
        cell_sample_size INTEGER NOT NULL,
        generated_at TEXT NOT NULL,
        actual_margin INTEGER,
        outcome TEXT,
        pnl_per_100 REAL,
        graded_at TEXT,
        PRIMARY KEY (game_date, game_id, spread_team, spread_line, side, generated_at)
      );
      INSERT INTO empirical_spread_outcomes
        (game_date, game_id, spread_team, spread_line, side, pair_id,
         yes_ask_ml, edge_pp, cell_sample_size, generated_at,
         actual_margin, outcome, pnl_per_100, graded_at)
      SELECT
         game_date, game_id, spread_team, spread_line, 'lay', NULL,
         yes_ask_ml, edge_pp, cell_sample_size, generated_at,
         actual_margin, outcome, pnl_per_100, graded_at
        FROM empirical_spread_outcomes_old;
      DROP TABLE empirical_spread_outcomes_old;
      CREATE INDEX IF NOT EXISTS idx_emp_outcome_date     ON empirical_spread_outcomes (game_date);
      CREATE INDEX IF NOT EXISTS idx_emp_outcome_ungraded ON empirical_spread_outcomes (game_date) WHERE outcome IS NULL;
      CREATE INDEX IF NOT EXISTS idx_emp_outcome_pair     ON empirical_spread_outcomes (pair_id);
    `);
    console.log('[schema] migrated empirical_spread_outcomes to side/pair_id PK shape');
  }
} catch(e) { console.error('[schema] empirical_spread_outcomes migration failed:', e.message); }

// pair_id index. Created here (after the migration block) so it works
// uniformly on fresh deploys (table created with pair_id by the main
// CREATE TABLE block) AND on upgraded deploys (table migrated above).
try { db.exec("CREATE INDEX IF NOT EXISTS idx_emp_outcome_pair ON empirical_spread_outcomes (pair_id)"); } catch(e) {}

// empirical_spread_signals + empirical_spread_outcomes —
// feat/empirical-spread-projected-track upgrade. Adds capture_track
// to both tables and extends each PK to include it, so a 'morning'
// and 'gametime' row for the same game/line/side coexist without
// collision. Existing rows default to 'gametime'.
//
// Same rename → recreate → copy pattern as the side/pair_id
// migration above (SQLite can't ALTER a PK). Fresh deploys skip
// both blocks since the CREATE TABLE statements at the top of the
// file already include capture_track.
try {
  const sigCols = db.prepare("PRAGMA table_info(empirical_spread_signals)").all();
  const sigHas = sigCols.some(c => c.name === 'capture_track');
  if (sigCols.length && !sigHas) {
    db.exec(`
      ALTER TABLE empirical_spread_signals RENAME TO empirical_spread_signals_old;
      CREATE TABLE empirical_spread_signals (
        game_date TEXT NOT NULL,
        game_id TEXT NOT NULL,
        generated_at TEXT NOT NULL DEFAULT (datetime('now')),
        capture_track TEXT NOT NULL DEFAULT 'gametime',
        model_total REAL,
        model_no_vig_home_prob REAL,
        cell_label TEXT,
        cell_sample_size INTEGER,
        predictions_json TEXT,
        top_edge_team TEXT,
        top_edge_line REAL,
        top_edge_yes_ask_ml INTEGER,
        top_edge_pp REAL,
        PRIMARY KEY (game_date, game_id, capture_track, generated_at)
      );
      INSERT INTO empirical_spread_signals
        (game_date, game_id, generated_at, capture_track,
         model_total, model_no_vig_home_prob, cell_label, cell_sample_size,
         predictions_json, top_edge_team, top_edge_line,
         top_edge_yes_ask_ml, top_edge_pp)
      SELECT
         game_date, game_id, generated_at, 'gametime',
         model_total, model_no_vig_home_prob, cell_label, cell_sample_size,
         predictions_json, top_edge_team, top_edge_line,
         top_edge_yes_ask_ml, top_edge_pp
        FROM empirical_spread_signals_old;
      DROP TABLE empirical_spread_signals_old;
      CREATE INDEX IF NOT EXISTS idx_emp_spread_date ON empirical_spread_signals (game_date);
      CREATE INDEX IF NOT EXISTS idx_emp_spread_edge ON empirical_spread_signals (top_edge_pp DESC);
    `);
    console.log('[schema] migrated empirical_spread_signals to capture_track PK shape');
  }
} catch(e) { console.error('[schema] empirical_spread_signals capture_track migration failed:', e.message); }

try {
  const outCols = db.prepare("PRAGMA table_info(empirical_spread_outcomes)").all();
  const outHas = outCols.some(c => c.name === 'capture_track');
  if (outCols.length && !outHas) {
    db.exec(`
      ALTER TABLE empirical_spread_outcomes RENAME TO empirical_spread_outcomes_old2;
      CREATE TABLE empirical_spread_outcomes (
        game_date TEXT NOT NULL,
        game_id TEXT NOT NULL,
        spread_team TEXT NOT NULL,
        spread_line REAL NOT NULL,
        side TEXT NOT NULL DEFAULT 'lay',
        capture_track TEXT NOT NULL DEFAULT 'gametime',
        pair_id TEXT,
        yes_ask_ml INTEGER NOT NULL,
        edge_pp REAL NOT NULL,
        cell_sample_size INTEGER NOT NULL,
        generated_at TEXT NOT NULL,
        actual_margin INTEGER,
        outcome TEXT,
        pnl_per_100 REAL,
        graded_at TEXT,
        PRIMARY KEY (game_date, game_id, spread_team, spread_line, side, capture_track, generated_at)
      );
      INSERT INTO empirical_spread_outcomes
        (game_date, game_id, spread_team, spread_line, side, capture_track,
         pair_id, yes_ask_ml, edge_pp, cell_sample_size, generated_at,
         actual_margin, outcome, pnl_per_100, graded_at)
      SELECT
         game_date, game_id, spread_team, spread_line, side, 'gametime',
         pair_id, yes_ask_ml, edge_pp, cell_sample_size, generated_at,
         actual_margin, outcome, pnl_per_100, graded_at
        FROM empirical_spread_outcomes_old2;
      DROP TABLE empirical_spread_outcomes_old2;
      CREATE INDEX IF NOT EXISTS idx_emp_outcome_date     ON empirical_spread_outcomes (game_date);
      CREATE INDEX IF NOT EXISTS idx_emp_outcome_ungraded ON empirical_spread_outcomes (game_date) WHERE outcome IS NULL;
      CREATE INDEX IF NOT EXISTS idx_emp_outcome_pair     ON empirical_spread_outcomes (pair_id);
    `);
    console.log('[schema] migrated empirical_spread_outcomes to capture_track PK shape');
  }
} catch(e) { console.error('[schema] empirical_spread_outcomes capture_track migration failed:', e.message); }

// morning_capture_state. Idempotent for fresh deploys via the main
// CREATE TABLE block; an explicit ensure here is harmless and keeps
// the table guaranteed-present even if an old migration ever truncated
// the main block on partial upgrade.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS morning_capture_state (
    game_date TEXT PRIMARY KEY,
    opened_at TEXT NOT NULL
  )`);
} catch(e) {}

// venue_comparison_snapshot (feat/venue-freeze-and-labels). Idempotent
// runtime create so old deploys pick up the table before the route reads
// or writes it; matches the morning_capture_state pattern above.
try {
  db.exec(`CREATE TABLE IF NOT EXISTS venue_comparison_snapshot (
    game_date   TEXT NOT NULL,
    game_id     TEXT NOT NULL,
    snapshot_at TEXT NOT NULL,
    snapshot_json TEXT NOT NULL,
    PRIMARY KEY (game_date, game_id)
  )`);
} catch(e) {}

// One-shot TZ-cutover cleanup for fix/morning-capture-tz-anchor.
//
// Before this fix, morning_capture_state.opened_at and
// empirical_spread_signals/_outcomes.generated_at were stored as UTC
// via new Date().toISOString().slice(...) instead of PT. After the
// fix, all new writes are PT-anchored via services/jobs.js nowPtIso().
//
// Two pieces of cleanup must run exactly once after this fix lands:
//
//   1. DELETE morning_capture_state for 2026-06-08. The single row
//      was UTC-stamped (~21:02 instead of 14:02 PT). Removing it lets
//      the next morning-capture invocation re-set opened_at PT-clean
//      via its existing INSERT OR IGNORE.
//
//   2. DELETE today's (2026-06-08) capture_track='gametime' rows from
//      both empirical tables. Today's UTC-stamped gametime rows for
//      game_date='2026-06-08' have generated_at strings like
//      "2026-06-08 18:00:XX" (= 11AM PT). The slate's
//      MAX(generated_at) comparator would let those UTC strings OUT-
//      SORT post-fix PT writes at 3PM/5PM PT ("2026-06-08 15:00:XX"
//      and "2026-06-08 17:00:XX"), so the slate would freeze on the
//      11AM PT capture for the rest of today's slate window. Dropping
//      them lets the 3PM/5PM PT-stamped gametime rows surface cleanly.
//
// Morning rows for 2026-06-09 (the locked first-eligible from the
// 14:02 PT manual trigger today) are PRESERVED — they have correct
// prices, the lock semantics are unaffected by the timestamp format
// (existsMorningSignalForGame ignores generated_at), and rewriting
// PK-component generated_at values is the precise risk we're avoiding.
//
// Idempotent via the app_settings flag. The condition checks for the
// table existing first so a fresh deploy that's never seen the old
// schema doesn't trip on the morning_capture_state lookup.
try {
  const flag = db.prepare("SELECT value FROM app_settings WHERE key='tz_cutover_2026_06_08'").get();
  if (!flag) {
    let deletedState = 0, deletedSig = 0, deletedOut = 0;
    try {
      deletedState = db.prepare("DELETE FROM morning_capture_state WHERE game_date='2026-06-08'").run().changes;
    } catch(e) { console.warn('[migration] tz cutover state DELETE skipped:', e.message); }
    try {
      deletedSig = db.prepare("DELETE FROM empirical_spread_signals WHERE game_date='2026-06-08' AND capture_track='gametime'").run().changes;
    } catch(e) { console.warn('[migration] tz cutover signals DELETE skipped:', e.message); }
    try {
      deletedOut = db.prepare("DELETE FROM empirical_spread_outcomes WHERE game_date='2026-06-08' AND capture_track='gametime'").run().changes;
    } catch(e) { console.warn('[migration] tz cutover outcomes DELETE skipped:', e.message); }
    db.prepare("INSERT INTO app_settings (key, value) VALUES ('tz_cutover_2026_06_08', datetime('now'))").run();
    console.log('[migration] tz cutover cleanup: morning_state=' + deletedState
      + ', gametime sigs=' + deletedSig + ', gametime outcomes=' + deletedOut
      + ' (game_date=2026-06-08); morning rows preserved');
  }
} catch (e) {
  console.warn('[migration] tz cutover cleanup failed (non-fatal): ' + e.message);
}

// One-shot CLV backfill: every CLV value written before
// fix/clv-formula-correct used the buggy American-cents formula. Some are
// double-wrong (cross-sign cases where lock and close had opposite signs),
// some have right magnitude / wrong sign. Easiest correct migration is to
// nullify all ML CLV values and recompute from existing bet_line/closing_line
// pairs using the new implied-probability math (see services/clv.js).
// Total signals stay clv=NULL — bet_line on a Total is a runs total, not a
// price, and implied-prob doesn't apply.
// Idempotent via the app_settings flag at the bottom; runs once on first
// boot after this migration lands, then skipped on subsequent boots.
try {
  const flag = db.prepare("SELECT value FROM app_settings WHERE key='clv_backfill_2026_04_26'").get();
  if (!flag) {
    const nulled = db.prepare("UPDATE bet_signals SET clv=NULL WHERE signal_type='ML'").run();
    const recompute = db.prepare(`UPDATE bet_signals SET clv = ROUND(
      ((CASE WHEN closing_line < 0 THEN ABS(closing_line)*1.0/(ABS(closing_line)+100)
                                   ELSE 100.0/(closing_line+100) END)
       -
       (CASE WHEN bet_line < 0     THEN ABS(bet_line)*1.0/(ABS(bet_line)+100)
                                   ELSE 100.0/(bet_line+100)     END)
      ) * 1000) / 10.0
      WHERE signal_type='ML' AND bet_line IS NOT NULL AND closing_line IS NOT NULL`).run();
    db.prepare("INSERT INTO app_settings (key, value) VALUES ('clv_backfill_2026_04_26', datetime('now'))").run();
    console.log('[migration] CLV backfill: nulled ' + nulled.changes + ' ML signals, recomputed ' + recompute.changes + ' from bet_line/closing_line pairs');
  }
} catch (e) {
  console.warn('[migration] CLV backfill failed (non-fatal): ' + e.message);
}

// One-shot phantom HOU@BAL Game 2 cleanup (2026-04-30). statsapi reported a
// real doubleheader Game 2 (gamePk 824850, makeup of postponed 4/29) but
// emitted a placeholder gameDate within 5 minutes of Game 1 (16:35Z vs
// 16:40Z) — bootstrap then materialized a row whose first-pitch column
// landed at 9:40 AM PT, well before any plausible MLB start time.
// Removes the phantom row + non-locked bet_signals + audit entries; the
// fetchSchedule sanity filters added in this branch keep it from
// re-bootstrapping. Idempotent via the app_settings flag. Skipped if the
// user has manually locked a bet on the row so manual state isn't lost.
try {
  const flag = db.prepare("SELECT value FROM app_settings WHERE key='phantom_hou_bal_g2_cleanup_2026_04_30'").get();
  if (!flag) {
    const PD = '2026-04-30', GID = 'hou-bal-g2';
    const locked = db.prepare(
      "SELECT 1 FROM bet_signals WHERE game_date=? AND game_id=? AND bet_line IS NOT NULL LIMIT 1"
    ).get(PD, GID);
    if (locked) {
      console.warn('[migration] phantom hou-bal-g2 cleanup SKIPPED: locked bet_line found — investigate manually');
    } else {
      const sigs   = db.prepare("DELETE FROM bet_signals      WHERE game_date=? AND game_id=? AND bet_line IS NULL").run(PD, GID);
      const audits = db.prepare("DELETE FROM bet_signal_audit WHERE game_date=? AND game_id=?").run(PD, GID);
      const games  = db.prepare("DELETE FROM game_log         WHERE game_date=? AND game_id=?").run(PD, GID);
      console.log('[migration] phantom hou-bal-g2 cleanup: removed ' + games.changes + ' game_log row, ' + sigs.changes + ' signal(s), ' + audits.changes + ' audit row(s)');
    }
    db.prepare("INSERT INTO app_settings (key, value) VALUES (?, datetime('now'))").run('phantom_hou_bal_g2_cleanup_2026_04_30');
  }
} catch (e) {
  console.warn('[migration] phantom hou-bal-g2 cleanup failed (non-fatal): ' + e.message);
}

const q = {
  upsertWoba: db.prepare(`
    INSERT INTO woba_data (data_key, player_name, woba, sample_size, uploaded_at, fg_player_id, mlbam_id)
    VALUES (?, ?, ?, ?, datetime('now'), ?, ?)
    ON CONFLICT(data_key, player_name) DO UPDATE SET
      woba = excluded.woba, sample_size = excluded.sample_size, uploaded_at = excluded.uploaded_at,
      fg_player_id = excluded.fg_player_id, mlbam_id = excluded.mlbam_id
  `),
  getWobaByKey: db.prepare(`SELECT player_name, woba, sample_size FROM woba_data WHERE data_key = ?`),
  clearWobaKey: db.prepare(`DELETE FROM woba_data WHERE data_key = ?`),
  wobaKeySummary: db.prepare(`SELECT data_key, COUNT(*) as row_count, MAX(uploaded_at) as uploaded_at FROM woba_data GROUP BY data_key`),
  logUpload: db.prepare(`INSERT INTO upload_log (data_key, filename, row_count) VALUES (?, ?, ?)`),
  upsertGame: db.prepare(`
    INSERT INTO game_log (
      game_date, game_id, away_team, home_team, game_time,
      away_sp, away_sp_hand, home_sp, home_sp_hand,
      away_sp_id, home_sp_id,
      statsapi_away_sp, statsapi_home_sp,
      rotowire_away_sp, rotowire_home_sp,
      bulk_guy_away_announced, bulk_guy_home_announced,
      away_sp_proj_ip, home_sp_proj_ip,
      away_sp_forecast_ip, home_sp_forecast_ip,
      away_sp_forecast_n_priors, home_sp_forecast_n_priors,
      away_bulk_forecast_ip, home_bulk_forecast_ip,
      away_opener_forecast_ip, home_opener_forecast_ip,
      market_away_ml, market_home_ml, market_total, park_factor, park_factor_source,
      model_away_ml, model_home_ml, model_total, lineup_source,
      venue_id, venue_name, game_number, game_pk, updated_at
    ) VALUES (
      @game_date, @game_id, @away_team, @home_team, @game_time,
      @away_sp, @away_sp_hand, @home_sp, @home_sp_hand,
      @away_sp_id, @home_sp_id,
      @statsapi_away_sp, @statsapi_home_sp,
      @rotowire_away_sp, @rotowire_home_sp,
      @bulk_guy_away_announced, @bulk_guy_home_announced,
      @away_sp_proj_ip, @home_sp_proj_ip,
      @away_sp_forecast_ip, @home_sp_forecast_ip,
      @away_sp_forecast_n_priors, @home_sp_forecast_n_priors,
      @away_bulk_forecast_ip, @home_bulk_forecast_ip,
      @away_opener_forecast_ip, @home_opener_forecast_ip,
      @market_away_ml, @market_home_ml, @market_total, @park_factor, @park_factor_source,
      @model_away_ml, @model_home_ml, @model_total, @lineup_source,
      @venue_id, @venue_name, COALESCE(@game_number, 1), @game_pk, datetime('now')
    )
    ON CONFLICT(game_date, game_id) DO UPDATE SET
      -- COALESCE SP fields so a later upsert with null SP (e.g. RotoWire
      -- supplying lineup_json only) doesn't wipe statsapi-bootstrapped
      -- probable pitchers. Non-null values still overwrite — RotoWire's
      -- confirmed SP, when provided, supersedes the statsapi probable.
      away_sp = COALESCE(excluded.away_sp, game_log.away_sp),
      away_sp_hand = COALESCE(excluded.away_sp_hand, game_log.away_sp_hand),
      home_sp = COALESCE(excluded.home_sp, game_log.home_sp),
      home_sp_hand = COALESCE(excluded.home_sp_hand, game_log.home_sp_hand),
      -- THE ID MUST NEVER OUTLIVE THE NAME IT BELONGS TO.
      -- A plain COALESCE would keep a stale id: the RotoWire enrichment
      -- writes a CONFIRMED away_sp name and carries no id, so after a
      -- late scratch the row would hold the new pitcher in away_sp and
      -- the old one in away_sp_id -- a join key silently describing a
      -- different pitcher than the display name. So: a supplied id
      -- wins; otherwise, if this upsert supplies a DIFFERENT name, the
      -- id is cleared and the name fallback takes over; otherwise the
      -- existing id is kept.
      away_sp_id = CASE
        WHEN excluded.away_sp_id IS NOT NULL THEN excluded.away_sp_id
        WHEN excluded.away_sp IS NOT NULL AND excluded.away_sp <> game_log.away_sp THEN NULL
        ELSE game_log.away_sp_id END,
      home_sp_id = CASE
        WHEN excluded.home_sp_id IS NOT NULL THEN excluded.home_sp_id
        WHEN excluded.home_sp IS NOT NULL AND excluded.home_sp <> game_log.home_sp THEN NULL
        ELSE game_log.home_sp_id END,
      -- Per-source SP capture. Each source-owned column COALESCEs against
      -- itself so the writer for the OTHER source (passing null here) does
      -- not wipe a previously-captured value. Bootstrap writes statsapi_*;
      -- RotoWire enrichment writes rotowire_*; neither touches the other.
      statsapi_away_sp = COALESCE(excluded.statsapi_away_sp, game_log.statsapi_away_sp),
      statsapi_home_sp = COALESCE(excluded.statsapi_home_sp, game_log.statsapi_home_sp),
      rotowire_away_sp = COALESCE(excluded.rotowire_away_sp, game_log.rotowire_away_sp),
      rotowire_home_sp = COALESCE(excluded.rotowire_home_sp, game_log.rotowire_home_sp),
      -- COALESCE bulk_guy_*_announced so a RotoWire upsert without a PRIM
      -- tag doesn't wipe a previously-captured announced bulk. RotoWire is
      -- the only writer of these fields; statsapi never sets them.
      bulk_guy_away_announced = COALESCE(excluded.bulk_guy_away_announced, game_log.bulk_guy_away_announced),
      bulk_guy_home_announced = COALESCE(excluded.bulk_guy_home_announced, game_log.bulk_guy_home_announced),
      -- COALESCE proj_ip so a non-lineup upsert (statsapi bootstrap) doesn't
      -- wipe the value the lineup-job already captured. The lineup-job is
      -- the only path that looks these up; everyone else passes null.
      away_sp_proj_ip = COALESCE(excluded.away_sp_proj_ip, game_log.away_sp_proj_ip),
      home_sp_proj_ip = COALESCE(excluded.home_sp_proj_ip, game_log.home_sp_proj_ip),
      -- COALESCE forecast_ip for the same reason as proj_ip: only the
      -- lineup-job computes these. A statsapi-bootstrap upsert passes
      -- null and must not wipe the lineup-job's value.
      away_sp_forecast_ip = COALESCE(excluded.away_sp_forecast_ip, game_log.away_sp_forecast_ip),
      home_sp_forecast_ip = COALESCE(excluded.home_sp_forecast_ip, game_log.home_sp_forecast_ip),
      away_sp_forecast_n_priors = COALESCE(excluded.away_sp_forecast_n_priors, game_log.away_sp_forecast_n_priors),
      home_sp_forecast_n_priors = COALESCE(excluded.home_sp_forecast_n_priors, game_log.home_sp_forecast_n_priors),
      away_bulk_forecast_ip = COALESCE(excluded.away_bulk_forecast_ip, game_log.away_bulk_forecast_ip),
      home_bulk_forecast_ip = COALESCE(excluded.home_bulk_forecast_ip, game_log.home_bulk_forecast_ip),
      -- Opener forecasts: same COALESCE pattern. Populated only by
      -- lineup-job when an opener game is detected (bulk_guy announced).
      away_opener_forecast_ip = COALESCE(excluded.away_opener_forecast_ip, game_log.away_opener_forecast_ip),
      home_opener_forecast_ip = COALESCE(excluded.home_opener_forecast_ip, game_log.home_opener_forecast_ip),
      game_time = COALESCE(excluded.game_time, game_log.game_time),
      market_away_ml = excluded.market_away_ml, market_home_ml = excluded.market_home_ml,
      market_total = excluded.market_total, park_factor = excluded.park_factor,
      park_factor_source = COALESCE(excluded.park_factor_source, game_log.park_factor_source),
      model_away_ml = excluded.model_away_ml, model_home_ml = excluded.model_home_ml,
      model_total = excluded.model_total, lineup_source = excluded.lineup_source,
      -- COALESCE venue fields so a RotoWire-only upsert (which doesn't
      -- carry venue from statsapi) doesn't wipe a bootstrapped venue_id.
      venue_id = COALESCE(excluded.venue_id, game_log.venue_id),
      venue_name = COALESCE(excluded.venue_name, game_log.venue_name),
      -- COALESCE game_number/game_pk so a RotoWire-only upsert (no statsapi
      -- doubleheader markers) doesn't wipe the gameNumber/gamePk the
      -- statsapi bootstrap already wrote.
      game_number = COALESCE(excluded.game_number, game_log.game_number),
      game_pk = COALESCE(excluded.game_pk, game_log.game_pk),
      updated_at = datetime('now')
  `),
  updateScores: db.prepare(`
    UPDATE game_log SET
      away_score = @away_score, home_score = @home_score,
      actual_total = @away_score + @home_score,
      scores_source = @scores_source,
      scores_quality = 'fresh', scores_quality_at = datetime('now'),
      updated_at = datetime('now')
    WHERE game_date = @game_date AND game_id = @game_id
  `),
  // Recomputed each lineup-job pass: compares statsapi_*_sp vs
  // rotowire_*_sp (after both sources have written their raw values)
  // and persists the result. Caller owns the comparison + normalization;
  // this statement just writes the boolean flag + note. Note text is
  // null when flag is 0 (cleared on every pass so a resolved conflict
  // doesn't leave a stale note behind).
  updateSpSourceConflict: db.prepare(`
    UPDATE game_log SET
      sp_source_conflict = @sp_source_conflict,
      sp_source_conflict_note = @sp_source_conflict_note,
      updated_at = datetime('now')
    WHERE game_date = @game_date AND game_id = @game_id
  `),
  // is_removed = 0 hides soft-deleted rows from every caller of this query
  // (the UI route, rerun, weather job, cron rerun). Forensic access goes
  // through GET /api/games/:date/removed instead. COALESCE guards against
  // pre-migration rows where the column may be NULL.
  getGamesByDate: db.prepare(`SELECT * FROM game_log
      WHERE game_date = ? AND COALESCE(is_removed, 0) = 0
      ORDER BY
        CASE
          WHEN game_time IS NULL THEN 9999
          WHEN game_time LIKE '%AM%' THEN
            (CAST(SUBSTR(game_time,1,INSTR(game_time,':')-1) AS INT)%12)*60 +
            CAST(TRIM(SUBSTR(game_time,INSTR(game_time,':')+1,2)) AS INT)
          ELSE
            ((CAST(SUBSTR(game_time,1,INSTR(game_time,':')-1) AS INT)%12)+12)*60 +
            CAST(TRIM(SUBSTR(game_time,INSTR(game_time,':')+1,2)) AS INT)
        END, game_id`),
  getGameById: db.prepare(`SELECT * FROM game_log WHERE game_date = ? AND game_id = ?`),
  getDates: db.prepare(`SELECT DISTINCT game_date FROM game_log ORDER BY game_date DESC LIMIT 60`),
  deleteSignalsForGame: db.prepare(`DELETE FROM bet_signals WHERE game_date = ? AND game_id = ?`),
  // Edge-sanity cap column (feat/edge-sanity-cap). Migrated here — not
  // in the later batch of ALTER TABLE statements — because insertSignal
  // below binds @edge_suspect and prepare() fails if the column doesn't
  // exist yet. Also runs before any other insertSignal-preparing block.
  _edgeSuspectColumnMigration: (() => {
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN edge_suspect INTEGER NOT NULL DEFAULT 0").run(); } catch(e) {}
    return true;
  })(),
  // Venue-aware signal columns (feat/venue-aware-signals). Same pattern as
  // edge_suspect: run BEFORE insertSignal's prepare() so the columns exist
  // when the statement compiles. price_venue records which venue supplied
  // the market baseline for edge computation ('poly'|'kalshi'); venue_stale
  // marks rows that fell back to Kalshi-only because the venue comparison
  // was unavailable or the winner failed the fillable-at-stake guard.
  _venueColumnsMigration: (() => {
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN price_venue TEXT").run(); } catch(e) {}
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN venue_stale INTEGER NOT NULL DEFAULT 0").run(); } catch(e) {}
    return true;
  })(),
  // Refresh-on-cron plumbing (feat/upsert-signal-refresh, 2026-07-08).
  //
  //   updated_at — advances every UPSERT-refresh pass. Distinct from
  //   created_at (which stays pinned to the row's first emission) so the
  //   UI can render "last refreshed at" without losing "first seen at".
  //
  //   uq_bet_signals_key — unique index on (game_date, game_id,
  //   signal_type, signal_side). Required for the ON CONFLICT clause the
  //   UPSERT statement uses. Data was already de-facto unique on this
  //   tuple after the 2026-07-07 dedupe migration; the constraint just
  //   makes it enforceable.
  //
  //   Both must exist BEFORE upsertSignal.prepare() runs — same
  //   ordering discipline as the columns above.
  _upsertRefreshMigration: (() => {
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN updated_at TEXT").run(); } catch(e) {}
    try { db.prepare("CREATE UNIQUE INDEX IF NOT EXISTS uq_bet_signals_key ON bet_signals (game_date, game_id, signal_type, signal_side)").run(); } catch(e) {
      // If a UNIQUE index fails to create, there are stale duplicates. Log
      // and fall back to the legacy INSERT path. Rerun after the dedupe
      // migration to enable the UPSERT semantics.
      console.warn('[upsert-refresh] UNIQUE index creation failed — duplicates remain: ' + e.message);
    }
    return true;
  })(),
  // Lineup content hash (fix/venue-lazy-fetch-and-content-guard, 2026-07-10).
  // Populated at UPSERT time from the game_log lineup JSON + statuses.
  // Consumed by refreshSignalBaselines' staleness guard so we skip the
  // refresh ONLY when the lineup content changed (not just when RotoWire
  // re-served the same lineup and bumped lineups_quality_at). Backfills
  // land on next processGameSignals pass; NULL is treated as "unknown,
  // don't skip" (fail-open — err on refreshing rather than freezing).
  _lineupHashMigration: (() => {
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN lineup_hash TEXT").run(); } catch(e) {}
    return true;
  })(),
  // Emit-time model context (feat/emit-time-model-snapshot, 2026-08-11).
  // Captures WHICH model drove the emit and BOTH model outputs at the
  // moment the current baseline (market_line / model_line / edge_pct)
  // was written. Rewritten on every unlocked re-emit alongside the
  // baseline; frozen once bet_locked_at is set (upsertSignal's WHERE
  // guard covers the whole DO UPDATE, so these columns are protected
  // by the same lock).
  //
  // Why: game_log.model_* and game_log.opener_model_* are rewritten
  // every processGameSignals cycle (jobs.js:966-978). They reflect
  // CURRENT snapshot state, not emit-time state. Any retrospective
  // analysis correlating those columns with historical bet outcomes
  // is measuring "current model vs outcome," not "emit-time model vs
  // outcome" — the exact issue that inflated an earlier opener-Under
  // finding from a strict +1.6% to an apparent +12.28% headline (see
  // fix/manual-bet-modal-use-eff-model audit notes).
  //
  //   model_line_source          — 'std' | 'opener' | 'suppressed'
  //   model_total_at_emit        — stdModel.estTot at emit time
  //   opener_model_total_at_emit — openerModel.estTot at emit; NULL when
  //                                the game wasn't opener-flagged or
  //                                openerModel wasn't computed.
  //   model_home_ml_at_emit      — stdModel.hML at emit (American odds).
  //   model_away_ml_at_emit      — stdModel.aML at emit (American odds).
  //     ↑ home/away ML pair is what pins the spread-edge cell
  //     classification (via noVigHomeProb); without both, the cell
  //     that scored a spread play is not reconstructable post-emit.
  //     Measured cell-migration rate on unpinned games: ~11% overall
  //     with 82% of flips at the 0.575 wp boundary (2026-08-11 audit;
  //     tmp/quantify-spread-cell-drift.js).
  //
  // NOTE: manual-log inserts (routes/api.js POST /signals/manual) do
  // NOT populate these columns — a manual log wasn't an auto emit, so
  // NULL is the correct semantics.
  _emitTimeSnapshotMigration: (() => {
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN model_line_source TEXT").run(); } catch(e) {}
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN model_total_at_emit REAL").run(); } catch(e) {}
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN opener_model_total_at_emit REAL").run(); } catch(e) {}
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN model_home_ml_at_emit INTEGER").run(); } catch(e) {}
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN model_away_ml_at_emit INTEGER").run(); } catch(e) {}
    return true;
  })(),
  // Moneyline price provenance AT SIGNAL TIME (#484, 2026-10-02). Visibility
  // only: nothing reads these to decide a signal or a price.
  //   ml_price_source   venue the signal's moneyline price came from
  //                     ('kalshi' | 'polymarket'), at emit / last baseline
  //   ml_xcheck_status  the game's cross-check then: 'cross-checked' |
  //                     'single-source' | 'no-market'
  //   ml_xcheck_source  the second venue when cross-checked
  //   ml_depth_usd      dollars of asks at or better than the price the $100
  //                     fill reached, on ml_price_source's book
  //   ml_depth_reason   why ml_depth_usd is NULL
  // All NULL on rows created before this change: shown as "not recorded",
  // never backfilled. Like price_venue, they refresh with the baseline while
  // the bet is unlocked and freeze with it at bet_locked_at.
  _priceSourceColumnsMigration: (() => {
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN ml_price_source TEXT").run(); } catch(e) {}
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN ml_xcheck_status TEXT").run(); } catch(e) {}
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN ml_xcheck_source TEXT").run(); } catch(e) {}
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN ml_depth_usd REAL").run(); } catch(e) {}
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN ml_depth_reason TEXT").run(); } catch(e) {}
    return true;
  })(),
  // How far a closing line can be trusted (#525, 2026-10-27).
  //   'verified'    locked from a confirmed pre-start row, re-derived from
  //                 captures, or corrected by POST /api/admin/clv-repair
  //   'unverified'  no surviving pre-start price: an assumed close
  //                 (closing_line = market_line), a close the lock withheld,
  //                 or a historical close nothing can confirm
  //   NULL          not classified (rows from before this column, and closes
  //                 entered by hand)
  // The CLV tab and the logged-bet CLV block count only 'verified' unless
  // asked to include the rest (services/clv-stats.js). Never backfilled
  // here: historical rows are classified by the clv-repair route's fixed list.
  _closingQualityMigration: (() => {
    try { db.prepare("ALTER TABLE bet_signals ADD COLUMN closing_quality TEXT").run(); } catch(e) {}
    return true;
  })(),
  setMlCrossCheck: db.prepare(`UPDATE game_log SET ml_xcheck_status = ?, ml_xcheck_source = ? WHERE game_date = ? AND game_id = ?`),
  insertSignal: db.prepare(`
    INSERT INTO bet_signals (
      game_log_id, game_date, game_id, signal_type, signal_side, signal_label,
      category, market_line, model_line, edge_pct, outcome, pnl, cohort,
      companion_spread_line, companion_spread_price, companion_spread_outcome,
      companion_spread_pnl, companion_spread_src, edge_suspect,
      price_venue, venue_stale,
      model_line_source, model_total_at_emit, opener_model_total_at_emit,
      model_home_ml_at_emit, model_away_ml_at_emit
    ) VALUES (
      @game_log_id, @game_date, @game_id, @signal_type, @signal_side, @signal_label,
      @category, @market_line, @model_line, @edge_pct, @outcome, @pnl, @cohort,
      @companion_spread_line, @companion_spread_price, @companion_spread_outcome,
      @companion_spread_pnl, @companion_spread_src, @edge_suspect,
      @price_venue, @venue_stale,
      @model_line_source, @model_total_at_emit, @opener_model_total_at_emit,
      @model_home_ml_at_emit, @model_away_ml_at_emit
    )
  `),
  // Refresh-aware UPSERT (feat/upsert-signal-refresh, 2026-07-08).
  //
  // ON CONFLICT(game_date, game_id, signal_type, signal_side) — the
  // unique tuple that identifies a signal. Behavior split by lock state:
  //
  //   1. Row exists and bet_locked_at IS NULL (unlocked):
  //      UPDATE the baseline (market_line, model_line, edge_pct,
  //      price_venue, venue_stale, category, edge_suspect, is_active,
  //      outcome, pnl, updated_at). Keeps created_at pinned to the
  //      row's first emission. Refreshes the row against fresh venue-
  //      winner net and current model output.
  //
  //   2. Row exists and bet_locked_at IS NOT NULL (locked):
  //      The WHERE clause on the DO UPDATE skips it. Locked rows are
  //      immutable per the owner's ruling — market_line/edge_pct/CLV
  //      anchor to the price at lock time and never move.
  //
  //   3. Row does not exist: INSERT with all values, created_at and
  //      updated_at both DEFAULT (datetime('now')).
  //
  // Locked rows can still be graded (outcome/pnl UPDATEd separately by
  // the game-final grader) — the WHERE guard here only applies to the
  // baseline-refresh path.
  upsertSignal: db.prepare(`
    INSERT INTO bet_signals (
      game_log_id, game_date, game_id, signal_type, signal_side, signal_label,
      category, market_line, model_line, edge_pct, outcome, pnl, cohort,
      companion_spread_line, companion_spread_price, companion_spread_outcome,
      companion_spread_pnl, companion_spread_src, edge_suspect,
      price_venue, venue_stale, lineup_hash,
      model_line_source, model_total_at_emit, opener_model_total_at_emit,
      model_home_ml_at_emit, model_away_ml_at_emit,
      ml_price_source, ml_xcheck_status, ml_xcheck_source, ml_depth_usd, ml_depth_reason,
      updated_at
    ) VALUES (
      @game_log_id, @game_date, @game_id, @signal_type, @signal_side, @signal_label,
      @category, @market_line, @model_line, @edge_pct, @outcome, @pnl, @cohort,
      @companion_spread_line, @companion_spread_price, @companion_spread_outcome,
      @companion_spread_pnl, @companion_spread_src, @edge_suspect,
      @price_venue, @venue_stale, @lineup_hash,
      @model_line_source, @model_total_at_emit, @opener_model_total_at_emit,
      @model_home_ml_at_emit, @model_away_ml_at_emit,
      @ml_price_source, @ml_xcheck_status, @ml_xcheck_source, @ml_depth_usd, @ml_depth_reason,
      datetime('now')
    )
    ON CONFLICT(game_date, game_id, signal_type, signal_side) DO UPDATE SET
      market_line                = excluded.market_line,
      model_line                 = excluded.model_line,
      edge_pct                   = excluded.edge_pct,
      category                   = excluded.category,
      signal_label               = excluded.signal_label,
      price_venue                = excluded.price_venue,
      venue_stale                = excluded.venue_stale,
      edge_suspect               = excluded.edge_suspect,
      lineup_hash                = excluded.lineup_hash,
      -- Emit-time model snapshot refreshes with the baseline it drove.
      -- Unlocked re-emit → new baseline + new snapshot land together.
      -- Locked rows: the WHERE guard below skips the whole DO UPDATE, so
      -- the snapshot stays frozen alongside market_line / model_line /
      -- edge_pct at the values seen when the bet was locked.
      model_line_source          = excluded.model_line_source,
      model_total_at_emit        = excluded.model_total_at_emit,
      opener_model_total_at_emit = excluded.opener_model_total_at_emit,
      model_home_ml_at_emit      = excluded.model_home_ml_at_emit,
      model_away_ml_at_emit      = excluded.model_away_ml_at_emit,
      ml_price_source            = excluded.ml_price_source,
      ml_xcheck_status           = excluded.ml_xcheck_status,
      ml_xcheck_source           = excluded.ml_xcheck_source,
      ml_depth_usd               = excluded.ml_depth_usd,
      ml_depth_reason            = excluded.ml_depth_reason,
      outcome                    = CASE WHEN bet_signals.outcome IN ('win','loss','push') THEN bet_signals.outcome ELSE excluded.outcome END,
      pnl                        = CASE WHEN bet_signals.outcome IN ('win','loss','push') THEN bet_signals.pnl     ELSE excluded.pnl     END,
      is_active                  = 1,
      notes                      = NULL,
      updated_at                 = datetime('now')
    WHERE bet_signals.bet_locked_at IS NULL
  `),
  // Reactivate a LOCKED row whose signal is emitting again. (2026-08-30)
  //
  // upsertSignal sets is_active = 1, but that assignment lives inside its
  // `WHERE bet_signals.bet_locked_at IS NULL` guard, so it never reaches a
  // locked row. deactivateSignal has no such guard -- its own comment says
  // the lock freezes the BASELINE, not the is_active state. The two
  // disagreed in effect: for a locked bet, deactivation was a ONE-WAY DOOR.
  // It could go dark and never come back however good the edge got, and
  // `notes` was stuck behind the same guard so the card kept displaying the
  // explanation written at the moment it went dark.
  //
  // Observed 2026-08-30 on prod: cin-chc ML/away deactivated at 8.29pp (a
  // hard-cap suppression), then sat inactive at 5.81pp -- above the 1pp
  // floor, below the 6pp soft cap, i.e. a clean emit -- still showing the
  // 8.29pp note. 2 of 7 ML logged bets that day were stuck this way.
  //
  // THE SET LIST IS DELIBERATELY TWO COLUMNS PLUS updated_at. Everything the
  // lock exists to protect -- market_line, model_line, edge_pct, bet_line,
  // bet_locked_at, price_venue, closing_line, clv, the emit-time snapshot --
  // is absent by construction, not by a WHERE clause. That is the whole
  // point of doing this as a separate statement rather than loosening the
  // guard on upsertSignal: a re-priced locked bet corrupts CLV and grading,
  // and this statement cannot re-price anything because it names no price.
  reactivateLockedSignal: db.prepare(`
    UPDATE bet_signals SET
      is_active  = 1,
      notes      = NULL,
      updated_at = datetime('now')
    WHERE game_date = ? AND game_id = ? AND signal_type = ? AND signal_side = ?
      AND bet_locked_at IS NOT NULL
      AND is_active = 0
  `),
  // Deactivate a row whose signal no longer emits. Applies to BOTH locked
  // and unlocked rows — the lock semantically freezes the *baseline*
  // (market_line, edge_pct, price_venue) not the *is_active* state.
  // Locked rows keep their captured bet_line/bet_locked_at/closing_line/
  // clv intact; UI simply stops surfacing them on the Games tab while
  // backtest/CLV paths still see the row.
  //
  // NEVER A LOGGED BET. (2026-10-07, #519) `AND bet_line IS NULL` is the
  // backstop: a logged bet (bet_line IS NOT NULL, the codebase's definition --
  // utils/logged-bets.js, getLoggedInactiveByDate, backtest mode=logged) is
  // never deactivated automatically. The cleanup in processGameSignals skips
  // logged rows before it gets here and records noteLoggedBetNotEmitted instead.
  deactivateSignal: db.prepare(`
    UPDATE bet_signals SET
      is_active = 0,
      notes = ?,
      updated_at = datetime('now')
    WHERE game_date = ? AND game_id = ? AND signal_type = ? AND signal_side = ?
      AND bet_line IS NULL
  `),
  // A logged bet the model no longer emits: say why, change nothing else.
  // (2026-10-07, #519) Touches notes and updated_at only -- never is_active,
  // outcome, pnl, a price, a line or the lock.
  noteLoggedBetNotEmitted: db.prepare(`
    UPDATE bet_signals SET
      notes = ?,
      updated_at = datetime('now')
    WHERE id = ? AND bet_line IS NOT NULL
  `),
  // The same bet emitting again: clear that note (and only that note).
  clearLoggedBetNotEmittedNote: db.prepare(`
    UPDATE bet_signals SET
      notes = NULL,
      updated_at = datetime('now')
    WHERE id = ? AND bet_line IS NOT NULL AND notes LIKE 'Model no longer recommends:%'
  `),
  getSignalsByDate: db.prepare(`SELECT * FROM bet_signals WHERE game_date = ? AND is_active = 1 ORDER BY game_id`),
  // Logged bets the live signal query cannot see. (2026-08-30)
  //
  // getSignalsByDate filters is_active = 1, which is right for "what should
  // I bet now" and wrong for "what did I bet". When a line moves and the
  // signal stops clearing the emit floor, or the model gets suppressed, the
  // rerun sets is_active = 0 -- and the logged bet silently left the card.
  // 146 of 394 logged bets were invisible when this was found, including
  // pending ones on an upcoming slate.
  //
  // The row itself was never at risk: deactivateSignal touches is_active,
  // notes and updated_at only, so bet_line / bet_locked_at / closing_line /
  // clv survive a rerun and a reload. This was a display gap, not data loss.
  //
  // Returned as a SEPARATE list rather than by widening getSignalsByDate,
  // because `signals` gates live behaviour elsewhere (card visibility, the
  // totals-signal lookup) and a deactivated row appearing there would read
  // as actionable. The bet-log query at routes/api.js:1598 already carries
  // the same `OR bs.bet_line IS NOT NULL` escape; this makes the games page
  // agree with it.
  getLoggedInactiveByDate: db.prepare(
    `SELECT * FROM bet_signals
      WHERE game_date = ? AND bet_line IS NOT NULL AND is_active = 0
      ORDER BY game_id`),
  getSignalsForBacktest: db.prepare(`SELECT * FROM bet_signals WHERE game_date = ? ORDER BY game_id`),
  getSignalsByDateRange: db.prepare(`SELECT * FROM bet_signals WHERE game_date BETWEEN ? AND ? ORDER BY game_date, game_id`),
  getBacktestByDateRange: db.prepare(`SELECT * FROM bet_signals WHERE game_date BETWEEN ? AND ? ORDER BY game_date, game_id`),
  getBacktestByDateRange: db.prepare(`SELECT * FROM bet_signals WHERE game_date BETWEEN ? AND ? ORDER BY game_date, game_id`),
  // NOTE: the summary queries below hardcode a floor of 2026-04-09 — the
  // date the current model version was established. Signals from earlier
  // dates were generated by older model parameters and are excluded from
  // reported ROI/win% so historical noise can't mask current behavior.
  getSummaryByCategory: db.prepare(`
    SELECT category,
      COUNT(*) as plays,
      SUM(CASE WHEN outcome='win' THEN 1 ELSE 0 END) as wins,
      SUM(CASE WHEN outcome='loss' THEN 1 ELSE 0 END) as losses,
      SUM(CASE WHEN outcome='push' THEN 1 ELSE 0 END) as pushes,
      SUM(CASE WHEN outcome='pending' THEN 1 ELSE 0 END) as pending,
      ROUND(SUM(CASE WHEN outcome!='pending' THEN pnl ELSE 0 END), 2) as total_pnl,
      ROUND(SUM(CASE WHEN outcome!='pending' THEN pnl ELSE 0 END)
        / NULLIF(SUM(CASE WHEN outcome NOT IN ('pending','push') THEN 1 ELSE 0 END) * 100.0, 0) * 100, 2) as roi
    FROM bet_signals WHERE game_date BETWEEN ? AND ? AND game_date >= '2026-04-09' AND outcome != 'pending'
    GROUP BY category ORDER BY category
  `),
  getOverallSummary: db.prepare(`
    SELECT COUNT(*) as plays,
      SUM(CASE WHEN outcome='win' THEN 1 ELSE 0 END) as wins,
      SUM(CASE WHEN outcome='loss' THEN 1 ELSE 0 END) as losses,
      SUM(CASE WHEN outcome='push' THEN 1 ELSE 0 END) as pushes,
      ROUND(SUM(pnl), 2) as total_pnl,
      ROUND(SUM(CASE
        WHEN signal_type='ML' AND COALESCE(bet_line,market_line) > 0
          THEN ROUND(10000.0/COALESCE(bet_line,market_line),2)
        WHEN signal_type='ML'
          THEN ABS(COALESCE(bet_line,market_line))
        ELSE 110.0
      END), 2) as wagered,
      ROUND(SUM(pnl) / NULLIF(SUM(CASE
        WHEN signal_type='ML' AND COALESCE(bet_line,market_line) > 0
          THEN ROUND(10000.0/COALESCE(bet_line,market_line),2)
        WHEN signal_type='ML'
          THEN ABS(COALESCE(bet_line,market_line))
        ELSE 110.0
      END), 0) * 100, 2) as roi
    FROM bet_signals WHERE game_date BETWEEN ? AND ? AND game_date >= '2026-04-09' AND outcome NOT IN ('pending','push')
  `),
  logCron: db.prepare(`INSERT INTO cron_log (job_type, run_date, status, message, games_updated) VALUES (?, ?, ?, ?, ?)`),
  // Structured variant — populates the columns added in the cron_log
  // observability migration above. Use this when the job has more to say
  // than "n games updated, here's a string". runWeatherJob is the first
  // caller; future jobs can adopt the same form without forcing every
  // existing logCron call site to change.
  logCronStructured: db.prepare(
    "INSERT INTO cron_log (job_type, run_date, status, message, games_updated, games_skipped, games_skipped_ids, skip_reasons, duration_ms) " +
    "VALUES (@job_type, @run_date, @status, @message, @games_updated, @games_skipped, @games_skipped_ids, @skip_reasons, @duration_ms)"
  ),
  getRecentCronLogs: db.prepare(`SELECT * FROM cron_log ORDER BY ran_at DESC LIMIT 20`),
  getSetting: db.prepare(`SELECT value FROM app_settings WHERE key = ?`),
  setSetting: db.prepare(`INSERT OR REPLACE INTO app_settings (key, value) VALUES (?, ?)`),
  updateWindData: null, // initialized lazily after migrations
  getAllSettings: db.prepare(`SELECT key, value FROM app_settings`),
};
// Parameter-sweep run helpers (feat/totals-sweep-async). POST handler
// inserts a 'running' row, the background closure transitions it to
// 'done' (with results_json) or 'error' (with error column). All
// timestamps are PT via services/jobs.js nowPtIso() — matches the
// morning-capture / empirical-spread convention from
// fix/morning-capture-tz-anchor.
q.insertParameterSweepRun = db.prepare(
  "INSERT INTO parameter_sweep_runs (run_id, status, params_json, started_at) "
  + "VALUES (?, 'running', ?, ?)"
);
q.updateParameterSweepRunDone = db.prepare(
  "UPDATE parameter_sweep_runs SET status='done', results_json=?, finished_at=? WHERE run_id=?"
);
q.updateParameterSweepRunError = db.prepare(
  "UPDATE parameter_sweep_runs SET status='error', error=?, finished_at=? WHERE run_id=?"
);
q.getParameterSweepRun = db.prepare(
  "SELECT * FROM parameter_sweep_runs WHERE run_id=?"
);
q.getLatestParameterSweepRun = db.prepare(
  "SELECT * FROM parameter_sweep_runs ORDER BY started_at DESC LIMIT 1"
);
// In-flight dedupe + boot-time orphan cleanup. Only one sweep can run
// at a time on Render's single instance (event-loop contention pegs
// concurrent runs and was the likely cause of the HTTP 000 polls in
// fix/sweep-runaway-loop). At process boot, any row still marked
// 'running' is by definition an orphan from a prior crash/restart, so
// we mark it 'error' with an abandonment message before serving any
// /admin/parameter-sweep traffic.
q.getRunningParameterSweepRuns = db.prepare(
  "SELECT run_id, params_json, started_at FROM parameter_sweep_runs WHERE status='running'"
);
q.markParameterSweepRunAbandoned = db.prepare(
  "UPDATE parameter_sweep_runs SET status='error', error=?, finished_at=? WHERE run_id=? AND status='running'"
);

// Backfill-job helpers. Mirror the parameter-sweep pattern above.
q.insertBackfillJob = db.prepare(
  "INSERT INTO backfill_jobs (job_id, task, dry_run, status, params_json, started_at) "
  + "VALUES (?, ?, ?, 'running', ?, ?)"
);
q.updateBackfillJobProgress = db.prepare(
  "UPDATE backfill_jobs SET progress_json=? WHERE job_id=? AND status='running'"
);
q.updateBackfillJobDone = db.prepare(
  "UPDATE backfill_jobs SET status='done', results_json=?, progress_json=COALESCE(?, progress_json), finished_at=? WHERE job_id=?"
);
q.updateBackfillJobError = db.prepare(
  "UPDATE backfill_jobs SET status='error', error=?, finished_at=? WHERE job_id=?"
);
q.getBackfillJob = db.prepare(
  "SELECT * FROM backfill_jobs WHERE job_id=?"
);
q.listBackfillJobsByTask = db.prepare(
  "SELECT job_id, task, dry_run, status, started_at, finished_at, error "
  + "FROM backfill_jobs WHERE task=? ORDER BY started_at DESC LIMIT ?"
);
q.listRecentBackfillJobs = db.prepare(
  "SELECT job_id, task, dry_run, status, started_at, finished_at, error "
  + "FROM backfill_jobs ORDER BY started_at DESC LIMIT ?"
);
// In-flight lookup for live-run dedupe (dry runs stack freely — they
// don't write, so concurrent operator explorations are safe).
q.getRunningLiveBackfillJobs = db.prepare(
  "SELECT job_id, task, params_json, started_at FROM backfill_jobs "
  + "WHERE status='running' AND dry_run=0"
);
q.getRunningBackfillJobs = db.prepare(
  "SELECT job_id, task, dry_run, params_json, started_at FROM backfill_jobs WHERE status='running'"
);
q.markBackfillJobAbandoned = db.prepare(
  "UPDATE backfill_jobs SET status='error', error=?, finished_at=? WHERE job_id=? AND status='running'"
);

q.upsertRoster = db.prepare(`INSERT INTO team_rosters (team,player_name,mlb_id,role,hand,position,updated_at)
  VALUES (?,?,?,?,?,?,datetime('now'))
  ON CONFLICT(team,player_name) DO UPDATE SET
    mlb_id=excluded.mlb_id, role=excluded.role, hand=excluded.hand, position=excluded.position, updated_at=excluded.updated_at`);
q.clearRoster  = db.prepare("DELETE FROM team_rosters WHERE team=?");
q.getRoster    = db.prepare("SELECT player_name,role,hand FROM team_rosters WHERE team=?");
// Every rostered player with his team, for the ingest's stale-team-tag
// correction (routes/api.js rosterCorrectTeams). Read-only; 840 rows.
q.allRosterPlayers = db.prepare("SELECT player_name, team FROM team_rosters");

// Season roster (statsapi rosterType=fullSeason) — used by
// resolveBacktestMlbId only. Same writer/reader shape as the active
// roster so the resolver can match identically.
q.upsertSeasonRoster = db.prepare(`INSERT INTO team_rosters_season (team,player_name,mlb_id,role,hand,position,updated_at)
  VALUES (?,?,?,?,?,?,datetime('now'))
  ON CONFLICT(team,player_name) DO UPDATE SET
    mlb_id=excluded.mlb_id, role=excluded.role, hand=excluded.hand, position=excluded.position, updated_at=excluded.updated_at`);
q.clearSeasonRoster = db.prepare("DELETE FROM team_rosters_season WHERE team=?");
q.getSeasonPositionPlayers = db.prepare(
  "SELECT player_name, mlb_id, position FROM team_rosters_season WHERE team=? AND role='POS'"
);

// Catcher framing: upsert (for the Savant ingest, built later), point
// lookup by mlb_id, and a name→mlb_id bridge through team_rosters so a
// lineup catcher (RotoWire "First Last" name, no id) resolves to the
// Savant-keyed framing row. getFramingByCatcherName joins on team+name.
q.upsertCatcherFraming = db.prepare(
  "INSERT INTO catcher_framing (mlb_id,name,rv_tot,pitches,updated_at) " +
  "VALUES (?,?,?,?,datetime('now')) " +
  "ON CONFLICT(mlb_id) DO UPDATE SET " +
  "  name=excluded.name, rv_tot=excluded.rv_tot, pitches=excluded.pitches, updated_at=excluded.updated_at"
);
// updated_at is SELECTed because the READ path age-gates this row:
// a stale current-season rate must stop outranking the historical
// baseline. See utils/framing-rate.js. Dropping it from this SELECT
// silently reinstates the 2026-08-24 defect.
q.getCatcherFramingById = db.prepare("SELECT mlb_id,name,rv_tot,pitches,updated_at FROM catcher_framing WHERE mlb_id=?");
// Full scan of catcher_framing — used as a fallback in
// resolveCatcherMlbId when the team_rosters lookup misses. Small
// table (~60 rows / season) so the linear scan in JS is cheap; the
// SQL only needs to surface name + mlb_id.
q.getAllCatcherFramingNames = db.prepare("SELECT mlb_id, name FROM catcher_framing");
q.getAllCatcherFramingHistNames = db.prepare("SELECT mlb_id, name FROM catcher_framing_historical");
q.getFramingByCatcherName = db.prepare(
  "SELECT cf.mlb_id, cf.rv_tot, cf.pitches FROM team_rosters tr " +
  "JOIN catcher_framing cf ON cf.mlb_id = tr.mlb_id " +
  "WHERE tr.team=? AND tr.player_name=?"
);
// Prune a catcher who has fallen off the Savant leaderboard. (2026-08-24)
//
// runCatcherFramingJob upserts whatever the CSV returns and used to remove
// NOTHING, so a catcher who dropped off kept his last value forever. On
// 2026-08-24, seven of sixty-six rows were frozen -- five at 2026-06-03 and
// two at 2026-05-21 -- and they all still cleared the 750-pitch floor on
// their FROZEN pitch counts, so the model preferred a three-month-old
// partial-season rate to the three-year historical baseline. T. d'Arnaud
// started for LAA that day priced on a 2026-05-21 rate.
//
// Deleting here does not destroy the record. catcher_framing_snapshot
// archives every fetched row under its snapshot_date, so a pruned
// catcher's last observed value stays queryable at the date he was last
// on the leaderboard -- it simply stops being read as current.
//
// That is what makes DELETE the right verb rather than a tombstone column:
// a tombstone would have to be understood by five separate copies of
// computeFramingRvPerGame (frv-backtest, baserunning-backtest, two scripts,
// and the inline one in jobs.js), and four of them would keep reading the
// stale row. Removing it from the live table is enforced by construction.
// ---------------------------------------------------------------------
// park_factors (2026-08-25). Moved out of the object literal in
// services/scraper.js, which sat unrefreshed for 127 days carrying a
// comment that named a source it did not come from. A literal cannot be
// seen by the freshness registry; a table with pulled_at can.
//
// EVERY provenance field is required in practice, because the failure this
// replaces was not a wrong number -- it was a number nobody could trace.
db.exec(
  'CREATE TABLE IF NOT EXISTS park_factors (' +
  '  team TEXT PRIMARY KEY,' +
  '  factor REAL NOT NULL,' +
  '  source TEXT NOT NULL,' +          // 'baseball_savant_index_runs' | 'manual'
  '  source_url TEXT,' +
  '  source_params TEXT,' +           // verbatim query params of the pull
  '  year_range TEXT,' +              // e.g. '2024-2026'
  '  venue_id INTEGER,' +
  '  venue_name TEXT,' +
  '  n_pa INTEGER,' +                 // sample behind the factor
  '  manual_reason TEXT,' +           // required when source='manual'
  '  pulled_at TEXT NOT NULL' +       // UTC, datetime('now')
  ')'
);
// game_log.park_factor_source (2026-08-25). A REGIME MARKER, not a
// contamination tag -- same shape as the v6/v7 cohort column.
//
// park_factor is persisted at scrape time and post-lock immutable, so the
// 2026-08-25 switch to Savant index_runs does NOT reach existing rows.
// Any corpus-wide analysis therefore CROSSES A PARK-FACTOR REGIME BOUNDARY,
// and without a marker the only way to know which side a row is on is to
// remember the date -- which is precisely the kind of remembered filter
// this repo keeps getting wrong.
//
// Values are classified by COMPARING the stored value against both tables,
// not by date. The comparison is directly observable; a date is a proxy
// for when the row was scraped, which is not recorded.
try { db.exec('ALTER TABLE game_log ADD COLUMN park_factor_source TEXT'); }
catch (e) { /* already present */ }

// Bullpen availability, persisted per side. (2026-08-29)
//
// The pool has always been filtered -- fatigue removed at least one arm
// from 28 of 30 teams on 2026-08-22 -- and nothing recorded it. The wOBA
// went into the model and the pool size was computed, returned, and thrown
// away at the call site. A game priced off 5 arms and a game priced off 9
// were indistinguishable afterwards, which makes a thin bullpen look like
// a bad model.
//
// _pool is the count that produced the wOBA, _excluded is the JSON list of
// {name, reasons}, _fallbacks is how many of the pool had no projection row
// (rostered callups carrying the unknown-wOBA default). All three are
// needed: pool size alone cannot distinguish "small roster" from "four arms
// unavailable", and a pool of 7 where 5 are fallbacks is not a real 7.
for (const c of ['away_bullpen_pool INTEGER', 'home_bullpen_pool INTEGER',
                 'away_bullpen_excluded TEXT', 'home_bullpen_excluded TEXT',
                 'away_bullpen_fallbacks INTEGER', 'home_bullpen_fallbacks INTEGER']) {
  try { db.exec('ALTER TABLE game_log ADD COLUMN ' + c); } catch (e) { /* already present */ }
}
q.updateBullpenAvailability = db.prepare(
  'UPDATE game_log SET away_bullpen_pool=?, home_bullpen_pool=?, '
  + 'away_bullpen_excluded=?, home_bullpen_excluded=?, '
  + 'away_bullpen_fallbacks=?, home_bullpen_fallbacks=? '
  + 'WHERE game_date=? AND game_id=?'
);
// wOBA-scale factor, as a SECOND COLUMN on the same row. (2026-08-30)
//
// Not a second table: it is the same park, the same pull, the same
// pulled_at and the same monthly cron. A separate table would need its own
// freshness entry, its own boot assertion and its own manual-override
// story, and would be free to drift out of step with the run factor for
// the same venue -- which is exactly how services/park-factors-woba.js
// ended up 8 weeks stale and unmonitored while the run table was rebuilt.
//
// Savant publishes index_woba in the SAME blob as index_runs; the parser
// simply never read it. Nullable because a park can be listed without it,
// and a null must stay null rather than silently borrowing the run factor
// -- the two scales differ by ~2x.
for (const c of ['woba_factor REAL', 'woba_manual_reason TEXT']) {
  try { db.exec('ALTER TABLE park_factors ADD COLUMN ' + c); } catch (e) { /* present */ }
}

q.upsertParkFactor = db.prepare(
  'INSERT INTO park_factors (team,factor,woba_factor,source,source_url,source_params,year_range,' +
  ' venue_id,venue_name,n_pa,manual_reason,woba_manual_reason,pulled_at) ' +
  "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,datetime('now')) " +
  'ON CONFLICT(team) DO UPDATE SET factor=excluded.factor, woba_factor=excluded.woba_factor, source=excluded.source,' +
  ' source_url=excluded.source_url, source_params=excluded.source_params,' +
  ' year_range=excluded.year_range, venue_id=excluded.venue_id,' +
  ' venue_name=excluded.venue_name, n_pa=excluded.n_pa,' +
  ' manual_reason=excluded.manual_reason, woba_manual_reason=excluded.woba_manual_reason, pulled_at=excluded.pulled_at'
);
q.listParkFactors = db.prepare('SELECT * FROM park_factors ORDER BY factor DESC');
q.getParkFactor = db.prepare('SELECT * FROM park_factors WHERE team=?');
q.countParkFactors = db.prepare('SELECT COUNT(*) c FROM park_factors').pluck();

// ---------------------------------------------------------------------
// lineup_captures (2026-08-26). Every lineup pull, at every horizon, kept.
//
// WHY A TABLE AND NOT MORE game_log COLUMNS. game_log's proj_* snapshot is
// written through COALESCE (services/jobs.js) so the FIRST non-empty
// projected write wins and everything after it is a no-op. The 8PM PT
// tomorrow-slate prefetch runs runLineupJob(tomorrow) and takes that slot,
// so the NINE same-day pulls the next day (8AM, noon-6PM hourly, 11PM PT)
// are fetched, parsed -- and discarded. Measured: 1586 of 1588 rows with
// proj_lineup_captured_at are next-day, exactly 2 are same-day.
//
// So same-day lineup data has been arriving all season and being dropped
// on the floor. This table is where it lands. It is append-only; the
// COALESCE behaviour on game_log is deliberate (post-lock snapshot) and is
// left exactly as it is.
//
// HORIZON IS STORED, NOT INFERRED. It is computed at fetch time from the
// requested date against the America/New_York calendar date, which is the
// only place that information exists uncorrupted. Deriving it later from
// capture_time vs game_date would be a guess: an 11PM PT same-day pull and
// a 1AM ET next-day pull land within hours of each other on opposite sides
// of the boundary, and DST moves the boundary twice a year.
//
// lead_minutes is stored ALONGSIDE horizon, not instead of it, because the
// two answer different questions -- horizon is which page was fetched,
// lead_minutes is how close to first pitch it was. A 6PM PT same-day pull
// for a 7PM ET game has a NEGATIVE lead; that is the post-start case and
// it is flagged, not silently averaged in.
//
// source is a column, not a convention, so a second provider slots in
// without a migration. Populated with one today: 'rotowire'.
// DDL lives in db/lineup-captures-ddl.js so schema.js and the test build
// the table from one string rather than two that can drift apart.
const { applyLineupCapturesDdl } = require('./lineup-captures-ddl');
applyLineupCapturesDdl(db);

// Polymarket top-traders card tables (2026-10-01, display only): wallet
// running totals, the daily qualified snapshot and the lean log. Wallet
// addresses are stored, never served. DDL in db/top-traders-ddl.js.
const { applyTopTradersDdl } = require('./top-traders-ddl');
applyTopTradersDdl(db);

q.insertLineupCapture = db.prepare(
  'INSERT OR IGNORE INTO lineup_captures (game_date,game_id,source,horizon,capture_time,side,' +
  ' lineup_json,lineup_status,sp_name,sp_hand,hand_source,n_slots,page_has_started,' +
  ' lead_minutes,first_pitch_utc) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)'
);
q.countLineupCaptures = db.prepare('SELECT COUNT(*) c FROM lineup_captures').pluck();
q.lineupCaptureFreshness = db.prepare(
  'SELECT horizon, MAX(capture_time) last_at, COUNT(*) n, ' +
  ' COUNT(DISTINCT game_date || game_id) games FROM lineup_captures GROUP BY horizon'
);
q.lineupCapturesForGame = db.prepare(
  'SELECT * FROM lineup_captures WHERE game_date=? AND game_id=? ORDER BY capture_time'
);

q.deleteCatcherFramingById = db.prepare("DELETE FROM catcher_framing WHERE mlb_id=?");
q.countCatcherFraming = db.prepare("SELECT COUNT(*) c FROM catcher_framing");
q.listCatcherFraming = db.prepare("SELECT mlb_id,name,rv_tot,pitches,updated_at FROM catcher_framing ORDER BY rv_tot DESC");
q.upsertCatcherFramingHist = db.prepare(
  "INSERT INTO catcher_framing_historical (mlb_id,name,rv_tot,pitches,season_start,season_end,updated_at) " +
  "VALUES (?,?,?,?,?,?,datetime('now')) " +
  "ON CONFLICT(mlb_id) DO UPDATE SET " +
  "  name=excluded.name, rv_tot=excluded.rv_tot, pitches=excluded.pitches, " +
  "  season_start=excluded.season_start, season_end=excluded.season_end, updated_at=excluded.updated_at"
);
q.getCatcherFramingHistById = db.prepare("SELECT mlb_id,name,rv_tot,pitches FROM catcher_framing_historical WHERE mlb_id=?");
q.listCatcherFramingHist = db.prepare("SELECT mlb_id,name,rv_tot,pitches,season_start,season_end,updated_at FROM catcher_framing_historical ORDER BY rv_tot DESC");
q.upsertFieldingFrv = db.prepare(
  "INSERT INTO fielding_frv (mlb_id,name,total_runs,outs_total,position,season_start,season_end,updated_at) " +
  "VALUES (?,?,?,?,?,?,?,datetime('now')) " +
  "ON CONFLICT(mlb_id,position) DO UPDATE SET " +
  "  name=excluded.name, total_runs=excluded.total_runs, outs_total=excluded.outs_total, " +
  "  season_start=excluded.season_start, season_end=excluded.season_end, updated_at=excluded.updated_at"
);
// THE SLOT LOOKUP (2026-09-12). Exact (player, position) is what the term
// should use: a left fielder's FRV at CF is not his FRV in left.
q.upsertPitcherBattedBall = db.prepare(
  "INSERT INTO pitcher_batted_ball (mlb_id,split,name,gb_pct,fb_pct,ld_pct,sample_tbf,updated_at) " +
  "VALUES (?,?,?,?,?,?,?,datetime('now')) " +
  "ON CONFLICT(mlb_id,split) DO UPDATE SET " +
  "  name=excluded.name, gb_pct=excluded.gb_pct, fb_pct=excluded.fb_pct, " +
  "  ld_pct=excluded.ld_pct, sample_tbf=excluded.sample_tbf, updated_at=excluded.updated_at"
);
q.getPitcherBattedBall = db.prepare(
  'SELECT mlb_id,split,name,gb_pct,fb_pct,ld_pct,sample_tbf FROM pitcher_batted_ball WHERE mlb_id=? AND split=?');
// AS-OF lookup: newest snapshot at or before a game date. This is the one
// the interaction measurement must use; the live table is current-state and
// carries hindsight for any past game.
q.getPitcherBattedBallAsOf = db.prepare(
  'SELECT mlb_id,split,name,gb_pct,fb_pct,ld_pct,sample_tbf,snapshot_date,source FROM pitcher_batted_ball_snapshot ' +
  'WHERE mlb_id=? AND split=? AND snapshot_date<=? ORDER BY snapshot_date DESC LIMIT 1');
q._pbbSnapClearDate = db.prepare('DELETE FROM pitcher_batted_ball_snapshot WHERE snapshot_date=?');
q._pbbSnapInsert = db.prepare(
  'INSERT INTO pitcher_batted_ball_snapshot (snapshot_date,mlb_id,split,name,gb_pct,fb_pct,ld_pct,sample_tbf,source) ' +
  'VALUES (?,?,?,?,?,?,?,?,?)');
// Replace-the-date, same shape as snapshotFieldingFrv: a re-run on the same
// day overwrites rather than duplicating or half-updating.
q.snapshotPitcherBattedBall = (snapshotDate, rows, source) => {
  const tx = db.transaction((d, rs) => {
    q._pbbSnapClearDate.run(d);
    for (const r of rs) {
      if (r == null || r.mlb_id == null || r.split == null) continue;
      q._pbbSnapInsert.run(d, r.mlb_id, r.split, r.name || null,
        r.gb_pct == null ? null : Number(r.gb_pct),
        r.fb_pct == null ? null : Number(r.fb_pct),
        r.ld_pct == null ? null : Number(r.ld_pct),
        r.sample_tbf == null ? null : Number(r.sample_tbf),
        r.source || source || 'live');
    }
  });
  tx(snapshotDate, rows || []);
  return (rows || []).length;
};
q.getFieldingFrvByIdPos = db.prepare(
  "SELECT mlb_id,name,total_runs,outs_total,position,season_start,season_end " +
  "FROM fielding_frv WHERE mlb_id=? AND position=?");
// THE FALLBACK. The player's biggest-sample row, used only when he has no
// row at tonight's position. Ordering by outs_total makes "primary" a
// measured property of the data rather than a stored label, which is what
// the old single-row schema had to guess at.
q.getFieldingFrvPrimary = db.prepare(
  "SELECT mlb_id,name,total_runs,outs_total,position,season_start,season_end " +
  "FROM fielding_frv WHERE mlb_id=? ORDER BY outs_total DESC LIMIT 1");
// Legacy name, kept so nothing outside the FRV term breaks; it now returns
// the biggest-sample row rather than THE row. New callers want one of the
// two above.
q.getFieldingFrvById = db.prepare(
  "SELECT mlb_id,name,total_runs,outs_total,position,season_start,season_end " +
  "FROM fielding_frv WHERE mlb_id=? ORDER BY outs_total DESC LIMIT 1");
// AS-OF FRV, for REPLAY ONLY. (2026-09-14)
//
// The two queries above read fielding_frv, which is CURRENT STATE. That is
// the correct value for tonight's game and the wrong one for a replay: a
// June game scored from the current table is priced with FRV that already
// knows how those fielders turned out. Measured hindsight horizon across
// the five windows of the 2026 season run: 96-116 days in W1, 1-23 in W5.
//
// Same shape as the pair above -- exact (mlb_id, position) first, then the
// biggest-sample row as the position fallback -- so the term's matching
// logic is identical and only the vintage of the numbers changes. The
// primary lookup pins the snapshot date FIRST and orders by outs_total
// WITHIN that date; ordering across dates would mix vintages and could
// return an older, larger-sample row than the as-of date had.
//
// FRV_MIN_OUTS still applies at the consumer, unchanged: the floor is the
// producer's and a replay path may not be looser than the live one.
q.getFieldingFrvAsOfIdPos = db.prepare(
  "SELECT mlb_id,name,total_runs,outs_total,position,season_start,season_end,snapshot_date " +
  "FROM fielding_frv_snapshot WHERE mlb_id=? AND position=? AND snapshot_date<=? " +
  "ORDER BY snapshot_date DESC LIMIT 1");
q.getFieldingFrvAsOfPrimary = db.prepare(
  "SELECT mlb_id,name,total_runs,outs_total,position,season_start,season_end,snapshot_date " +
  "FROM fielding_frv_snapshot WHERE mlb_id=? AND snapshot_date=(" +
  "  SELECT MAX(snapshot_date) FROM fielding_frv_snapshot WHERE mlb_id=? AND snapshot_date<=?" +
  ") ORDER BY outs_total DESC LIMIT 1");
q.listFieldingFrv = db.prepare("SELECT mlb_id,name,total_runs,outs_total,position,season_start,season_end,updated_at FROM fielding_frv ORDER BY total_runs DESC");
// Position players for a team (for the abbreviated-lineup-name → mlb_id
// resolver). Returns full names + ids; JS does accent-folded initial+last
// matching since SQLite LIKE won't fold accents reliably.
q.getPositionPlayers = db.prepare("SELECT player_name, mlb_id, position FROM team_rosters WHERE team=? AND role='POS'");

// THE PITCHER PICKER'S SOURCE. (2026-09-19)
//
// The counterpart to getPositionPlayers, feeding the card's pitcher
// dropdown (opener slot AND bulk slot) instead of a free-text box.
// role IN ('SP','RP','CL') -- 'CL' is included because
// services/fangraphs-roles.js can promote a closer out of 'RP', and a
// hand-maintained role list that silently drops an unrecognised value
// is the failure this repo has hit three times (see CLAUDE.md
// "a guard that fails open is not a guard").
//
// Two tiers, because the ACTIVE 26-man is not the whole truth.
// Measured over 688 SP slots 2026-08-20..09-14, matched on
// stripSfx(normName()):
//     absent from ACTIVE roster          42 / 688  = 6.1%
//     absent from ACTIVE UNION SEASON     1 / 688  = 0.1%
// So the active tier alone would refuse a legitimate starter about once
// per 16 slots -- IL returns, option recalls, same-day callups. The
// season tier (team_rosters_season, which deliberately keeps IL'd and
// traded players) closes all but one, and the free-text escape hatch in
// the UI covers that one with off_roster=1.
// Re-run: node scripts/test-pitcher-picker.js --coverage
q.getTeamPitchers = db.prepare(
  "SELECT player_name, mlb_id, hand, role FROM team_rosters " +
  "WHERE team=? AND role IN ('SP','RP','CL') " +
  "ORDER BY CASE role WHEN 'SP' THEN 0 WHEN 'CL' THEN 1 ELSE 2 END, player_name"
);
q.getTeamPitchersSeason = db.prepare(
  "SELECT player_name, mlb_id, hand, role FROM team_rosters_season " +
  "WHERE team=? AND role IN ('SP','RP','CL') " +
  "ORDER BY CASE role WHEN 'SP' THEN 0 WHEN 'CL' THEN 1 ELSE 2 END, player_name"
);

// pitcher_fg_role + pitcher_role_override prepared statements.
// source is now an explicit bind param (was hardcoded 'fangraphs' when the
// dead server-side scraper was the only writer). The FG Daily Sync
// bookmarklet passes 'rr_sync' so downstream readers can tell the two apart.
q.upsertPitcherFgRole = db.prepare(
  "INSERT INTO pitcher_fg_role (mlb_id, player_name, team, role, role_detail, role_at, source) " +
  "VALUES (?, ?, ?, ?, ?, datetime('now'), ?) " +
  "ON CONFLICT(mlb_id) DO UPDATE SET " +
  "  player_name=excluded.player_name, team=excluded.team, role=excluded.role, " +
  "  role_detail=excluded.role_detail, role_at=excluded.role_at, source=excluded.source"
);
q.getFgRoleByMlbId = db.prepare("SELECT * FROM pitcher_fg_role WHERE mlb_id=?");
q.getFgRolesByTeam = db.prepare("SELECT * FROM pitcher_fg_role WHERE team=?");
q.fgRoleFreshnessByTeam = db.prepare(
  "SELECT team, MAX(role_at) AS last_at, COUNT(*) AS n FROM pitcher_fg_role GROUP BY team"
);

q.setRoleOverride = db.prepare(
  "INSERT INTO pitcher_role_override (mlb_id, role, set_at, reason) " +
  "VALUES (?, ?, datetime('now'), ?) " +
  "ON CONFLICT(mlb_id) DO UPDATE SET " +
  "  role=excluded.role, set_at=excluded.set_at, reason=excluded.reason"
);
q.deleteRoleOverride = db.prepare("DELETE FROM pitcher_role_override WHERE mlb_id=?");
q.getRoleOverride    = db.prepare("SELECT * FROM pitcher_role_override WHERE mlb_id=?");
q.listRoleOverrides  = db.prepare("SELECT * FROM pitcher_role_override ORDER BY set_at DESC");

// Pitcher wOBA override CRUD. Used to patch obviously-wrong FG
// projections (e.g. stale RoS data the projection refresh hasn't
// fixed yet). Active overrides are applied inside getWobaIndex().
q.setWobaOverride = db.prepare(
  "INSERT INTO pitcher_woba_override (player_name, vs_hand, woba, set_at, reason) " +
  "VALUES (?, ?, ?, datetime('now'), ?) " +
  "ON CONFLICT(player_name, vs_hand) DO UPDATE SET " +
  "  woba=excluded.woba, set_at=excluded.set_at, reason=excluded.reason"
);
q.deleteWobaOverride = db.prepare("DELETE FROM pitcher_woba_override WHERE player_name=? AND vs_hand=?");
q.listWobaOverrides  = db.prepare("SELECT * FROM pitcher_woba_override ORDER BY set_at DESC");

// NAMED parameters, not positional. (2026-09-19)
//
// This grew from 9 columns to 15 with the roster picker, and the #407
// incident was a payload that omitted a key: better-sqlite3 throws
// "Missing named parameter bulk_guy_id" on a named statement, which is
// loud, whereas one missing POSITIONAL argument silently shifts every
// value after it -- a hand into planned_batters and an id into set_by.
// Six hand-maintained slots is where that stops being hypothetical.
//
// Overwrite, not COALESCE, on every column: clearing a bulk pitcher has
// to be expressible. The PARTIAL-update merge (edit the bulk slot
// without wiping a pinned opener_name) lives in the route handler,
// which reads the current row and fills the fields the body omitted --
// see routes/api.js POST /opener-override. Keeping the merge out of the
// SQL is what makes it testable.
q.setOpenerOverride = db.prepare(
  "INSERT INTO opener_override (game_date, game_id, side, is_opener, " +
  "  bulk_guy, bulk_guy_id, bulk_guy_hand, " +
  "  opener_name, opener_name_id, opener_name_hand, " +
  "  pick_source, off_roster, planned_batters, set_at, set_by, reason) " +
  "VALUES (@game_date, @game_id, @side, @is_opener, " +
  "  @bulk_guy, @bulk_guy_id, @bulk_guy_hand, " +
  "  @opener_name, @opener_name_id, @opener_name_hand, " +
  "  @pick_source, @off_roster, @planned_batters, datetime('now'), @set_by, @reason) " +
  "ON CONFLICT(game_date, game_id, side) DO UPDATE SET " +
  "  is_opener=excluded.is_opener, " +
  "  bulk_guy=excluded.bulk_guy, bulk_guy_id=excluded.bulk_guy_id, " +
  "  bulk_guy_hand=excluded.bulk_guy_hand, " +
  "  opener_name=excluded.opener_name, opener_name_id=excluded.opener_name_id, " +
  "  opener_name_hand=excluded.opener_name_hand, " +
  "  pick_source=excluded.pick_source, off_roster=excluded.off_roster, " +
  "  planned_batters=excluded.planned_batters, set_at=excluded.set_at, " +
  "  set_by=excluded.set_by, reason=excluded.reason"
);
q.deleteOpenerOverride = db.prepare(
  "DELETE FROM opener_override WHERE game_date=? AND game_id=? AND side=?"
);
q.getOpenerOverride = db.prepare(
  "SELECT * FROM opener_override WHERE game_date=? AND game_id=? AND side=?"
);
q.listOpenerOverridesByDate = db.prepare(
  "SELECT * FROM opener_override WHERE game_date=? ORDER BY game_id, side"
);

// Manual lineup override (feat/lineup-override-backend). Mirrors the
// opener_override CRUD shape — same key (game_date, game_id, side),
// same upsert/get/delete/list-by-date set. Applied at runLineupJob
// write time only while the side's incoming status is 'projected'.
q.setLineupOverride = db.prepare(
  "INSERT INTO lineup_override (game_date, game_id, side, lineup_json, set_at, set_by, reason) " +
  "VALUES (?, ?, ?, ?, datetime('now'), ?, ?) " +
  "ON CONFLICT(game_date, game_id, side) DO UPDATE SET " +
  "  lineup_json=excluded.lineup_json, set_at=excluded.set_at, " +
  "  set_by=excluded.set_by, reason=excluded.reason"
);
q.deleteLineupOverride = db.prepare(
  "DELETE FROM lineup_override WHERE game_date=? AND game_id=? AND side=?"
);
q.getLineupOverride = db.prepare(
  "SELECT * FROM lineup_override WHERE game_date=? AND game_id=? AND side=?"
);
q.listLineupOverridesByDate = db.prepare(
  "SELECT * FROM lineup_override WHERE game_date=? ORDER BY game_id, side"
);

// 10 positional args: game_date, team, pitcher_name, pitcher_mlb_id,
// pitches_thrown, innings_pitched, batters_faced, was_starter,
// outing_type, appeared. INSERT OR REPLACE on the (game_date, team,
// pitcher_name) unique index — re-running fetchPitcherUsage for a date
// overwrites any partial row cleanly.
// Doubleheader leg identity. (2026-08-29)
//
// pitcher_game_log carried no game identity, and a UNIQUE index on
// (game_date, team, pitcher_name) with INSERT OR REPLACE meant leg 2
// DESTROYED leg 1 for any pitcher who threw in both. Measured across all
// 14 corpus doubleheader dates -- 32 team-doubleheaders, 270 appearances --
// exactly 2 rows were lost that way (Chase Shugart 2026-04-30, Didier
// Fuentes 2026-07-29). Rare, but silent, and it also corrupted the
// pitch-count and 3in4 inputs to getFatiguedPitchers for those pitchers.
//
// The larger consequence is that "did this reliever throw in the EARLIER
// game today" was unanswerable at all, which is what the nightcap
// availability rule needs.
//
// The unique index is widened to include game_pk so the two legs coexist.
// Rows written before this carry NULL game_pk; COALESCE keeps them
// collapsing to a single slot exactly as before rather than duplicating.
for (const c of ['game_pk INTEGER', 'game_number INTEGER']) {
  try { db.exec('ALTER TABLE pitcher_game_log ADD COLUMN ' + c); } catch (e) { /* present */ }
}
// The narrow index is dropped, not merely superseded. It used to be created
// in the CREATE TABLE block above and that line is GONE -- leaving it there
// while dropping it here made the schema unloadable on the next boot: the
// create ran first, hit two-leg data, and threw UNIQUE constraint failed.
// A migration that fights an unconditional create is not a migration.
try {
  db.exec('DROP INDEX IF EXISTS idx_pgl_date_team_pitcher');
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_pgl_date_team_pitcher_game '
    + 'ON pitcher_game_log(game_date, team, pitcher_name, COALESCE(game_pk, 0))');
} catch (e) { console.warn('[schema] pitcher_game_log index migration: ' + (e && e.message)); }

// Retire the pre-game_pk row for a pitcher once a real leg row exists.
//
// The widened unique index lets legacy rows (game_pk NULL) coexist with the
// new per-leg rows, so a re-ingest DOUBLES every pitcher on that date --
// which would inflate appearance counts in getFatiguedPitchers and batters-
// faced accumulation in the cohort builder. Verified on 2026-07-29: TB went
// from 5 rows to 10.
//
// Deliberately NOT a blanket "delete NULL game_pk". A legacy row is dropped
// only where a replacement for the SAME (date, team, pitcher) now exists,
// so a date that has never been re-ingested keeps its history intact. Same
// criterion-based discipline as the FRV floor prune.
q.dropSupersededPitcherLogRows = db.prepare(
  'DELETE FROM pitcher_game_log WHERE game_date=? AND game_pk IS NULL AND EXISTS ('
  + '  SELECT 1 FROM pitcher_game_log p2 WHERE p2.game_date=pitcher_game_log.game_date'
  + '   AND p2.team=pitcher_game_log.team AND p2.pitcher_name=pitcher_game_log.pitcher_name'
  + '   AND p2.game_pk IS NOT NULL)'
);

q.upsertPitcherGameLog = db.prepare(
  `INSERT OR REPLACE INTO pitcher_game_log
   (game_date, team, pitcher_name, pitcher_mlb_id, pitches_thrown,
    innings_pitched, batters_faced, was_starter, outing_type,
    appeared, game_pk, game_number, created_at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))`
);

// Projected starter IP (from Steamer or manual override).
// Bulk uploads only update rows where is_override=0. Override writes are
// sticky and always win. Query by normalized player name.
q.upsertPitProjIPBulk = db.prepare(
  `INSERT INTO pit_proj_ip (player_name, player_name_norm, team, ip_per_start, season_ip, season_gs, is_override, uploaded_at)
   VALUES (?, ?, ?, ?, ?, ?, 0, datetime('now'))
   ON CONFLICT(player_name_norm) DO UPDATE SET
     player_name=excluded.player_name,
     team=excluded.team,
     ip_per_start=excluded.ip_per_start,
     season_ip=excluded.season_ip,
     season_gs=excluded.season_gs,
     uploaded_at=datetime('now')
   WHERE pit_proj_ip.is_override = 0`
);
q.upsertPitProjIPOverride = db.prepare(
  `INSERT INTO pit_proj_ip (player_name, player_name_norm, team, ip_per_start, is_override, uploaded_at)
   VALUES (?, ?, ?, ?, 1, datetime('now'))
   ON CONFLICT(player_name_norm) DO UPDATE SET
     player_name=excluded.player_name,
     team=excluded.team,
     ip_per_start=excluded.ip_per_start,
     is_override=1,
     uploaded_at=datetime('now')`
);
q.getAllPitProjIP = db.prepare(
  `SELECT player_name, player_name_norm, team, ip_per_start, season_ip, season_gs, is_override, uploaded_at
   FROM pit_proj_ip ORDER BY COALESCE(team,'zzz'), player_name`
);
q.getPitProjIPByNameNorm = db.prepare(
  `SELECT * FROM pit_proj_ip WHERE player_name_norm=?`
);

// Look up a pitcher's projected IP/start. Exact normalized match first,
// then last-name fallback (prefer is_override rows, then most recent).
// Returns a number or null.
q.getPitcherProjIP = (playerName) => {
  if (!playerName) return null;
  const norm = normName(playerName);
  if (!norm) return null;
  const exact = q.getPitProjIPByNameNorm.get(norm);
  if (exact) return exact.ip_per_start;
  const parts = norm.split(' ');
  const last = parts[parts.length - 1];
  if (!last || last.length < 3) return null;
  const row = db.prepare(
    "SELECT ip_per_start FROM pit_proj_ip " +
    "WHERE player_name_norm LIKE ? OR player_name_norm = ? " +
    "ORDER BY is_override DESC, uploaded_at DESC LIMIT 1"
  ).get('% ' + last, last);
  return row ? row.ip_per_start : null;
};
q.getPitcherLogForTeam = db.prepare(
  `SELECT game_date, pitcher_name, pitcher_mlb_id, pitches_thrown, appeared
   FROM pitcher_game_log
   WHERE team=? AND game_date >= ? AND game_date < ?
   ORDER BY game_date DESC`
);

// Returns an array of { pitcher_name, reasons[] } for pitchers who should
// be excluded from a team's bullpen pool on gameDate based on recent usage.
// Rules: pitched both yesterday AND the day before (2-consecutive),
// pitched 3 of last 4 days (3in4), threw >29 pitches yesterday (pitch-count).
q.getFatiguedPitchers = (teamAbbr, gameDate, gameNumber) => {
  if (!gameDate) return [];
  const teamU = (teamAbbr||'').toUpperCase();
  const base = new Date(gameDate + 'T00:00:00Z');
  const addDays = (n) => {
    const d = new Date(base); d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0,10);
  };
  const yesterday = addDays(-1);
  const dayBefore = addDays(-2);
  const fourDaysAgo = addDays(-4);
  const fiveDaysAgo = addDays(-5);
  const rows = q.getPitcherLogForTeam.all(teamU, fiveDaysAgo, gameDate);
  const byPitcher = {};
  for (const r of rows) {
    if (!r.appeared) continue;
    if (!byPitcher[r.pitcher_name]) byPitcher[r.pitcher_name] = [];
    byPitcher[r.pitcher_name].push(r);
  }
  const out = [];
  for (const [name, apps] of Object.entries(byPitcher)) {
    const dates = new Set(apps.map(a => a.game_date));
    const reasons = [];
    if (dates.has(yesterday) && dates.has(dayBefore)) reasons.push('2-consecutive');
    const last4 = apps.filter(a => a.game_date >= fourDaysAgo);
    if (last4.length >= 3) reasons.push('3in4');
    const yApp = apps.find(a => a.game_date === yesterday);
    if (yApp && (yApp.pitches_thrown||0) > 29) reasons.push('pitch-count');
    if (reasons.length) out.push({ pitcher_name: name, reasons });
  }

  // SAME-DAY: the doubleheader nightcap. (2026-08-29)
  //
  // Every rule above looks at game_date < gameDate, so none of them can
  // see an arm used in the FIRST leg of today's doubleheader -- the model
  // priced game 2 against the whole pen including the arms already spent,
  // and those are usually the high-leverage ones.
  //
  // Needs Phase 1's game_number: before it, both legs collapsed into one
  // row keyed on (date, team, pitcher) and "the earlier game" did not
  // exist as a question. Guarded on gameNumber > 1 so it is inert for the
  // ~99% of games that are not nightcaps, and on game_number NOT NULL so a
  // legacy row can never be mistaken for a leg-1 appearance.
  if (gameNumber && gameNumber > 1) {
    const earlier = db.prepare(
      'SELECT DISTINCT pitcher_name FROM pitcher_game_log '
      + 'WHERE team=? AND game_date=? AND appeared=1 '
      + '  AND game_number IS NOT NULL AND game_number < ?'
    ).all(teamU, gameDate, gameNumber);
    for (const r of earlier) {
      const existing = out.find(o => o.pitcher_name === r.pitcher_name);
      if (existing) { if (!existing.reasons.includes('dh-game1')) existing.reasons.push('dh-game1'); }
      else out.push({ pitcher_name: r.pitcher_name, reasons: ['dh-game1'] });
    }
  }
  return out;
};


// A DUPLICATE NAME IS NOW AN ERROR, NOT AN OVERWRITE. (2026-09-22)
//
// upsertWoba is ON CONFLICT(data_key, player_name) DO UPDATE, which for
// an ingest means "the last row wins, quietly". That is what hid the
// per-season actuals collapse from April to September: FG was asked for
// strGroup:'season' over a two-year window, returned ~1.5 rows per
// player, and each player's first season was overwritten by the second.
// Nothing logged, nothing failed, and the stored sample was one season
// while services/fangraphs.js documented it as a two-year cumulative
// figure the MIN_BF/MIN_PA gates were calibrated against.
//
// The pull now asks for strGroup:'career', so a duplicate should be
// impossible. This makes that assumption FAIL LOUDLY rather than
// silently degrade if FG ever changes shape again. Expansion does not
// trip it: the bare / name+team / stripped+team forms are DIFFERENT
// player_name values by construction.
//
// THE CLEAR MOVED INSIDE THE TRANSACTION. It used to run in
// routes/api.js before this call, so a throw here left the key EMPTY --
// an ingest failure that wiped the previous good upload. Clearing and
// inserting in one transaction means a rejected batch rolls back to the
// last good data instead.
// TWO PLAYERS, ONE NAME: NEVER MERGED. (#473, 2026-10-02)
//
// Runs BEFORE upsertWobaBatch's collision / period-split classification and
// leaves it untouched. Rows sharing a stored name but carrying DIFFERENT ids
// are different players, not a duplicate and not a period split: the id with
// the largest sample keeps the plain name (what a name lookup got before);
// every other id is stored under "Name #<id> TEAM", reachable by id. Rows
// without an id keep the plain name and the old rule, since a stored name is
// all they have. -> { rows, separated: [stored names moved] }
function separateByIdentity(rows) {
  const byName = new Map();
  for (const r of rows) {
    const id = idOf(r);
    if (!id) continue;
    if (!byName.has(r.name)) byName.set(r.name, new Map());
    const ids = byName.get(r.name);
    ids.set(id, Math.max(ids.get(id) || 0, r.sample || 0));
  }
  const keep = new Map();                                      // name -> the id that keeps the plain name
  for (const [name, ids] of byName) {
    if (ids.size < 2) continue;
    let best = null, bestS = -1;
    for (const [id, s] of ids) if (s > bestS) { best = id; bestS = s; }
    keep.set(name, best);
  }
  if (!keep.size) return { rows, separated: [] };
  const separated = [];
  const out = rows.map(r => {
    const id = idOf(r);
    if (!id || !keep.has(r.name) || keep.get(r.name) === id) return r;
    const name = markName(r.name, id, r.team);
    if (!separated.includes(name)) separated.push(name);
    return Object.assign({}, r, { name });
  });
  return { rows: out, separated };
}

q.upsertWobaBatch = (key, rows) => {
  const tx = db.transaction((k, rs0) => {
    db.prepare('DELETE FROM woba_data WHERE data_key = ?').run(k);
    const { rows: rs, separated } = separateByIdentity(rs0);
    // TWO KINDS OF DUPLICATE, TOLD APART STRUCTURALLY. (2026-09-22)
    //
    //   PERIOD SPLIT   the source returned one row per period for one
    //                  player. Overwriting stores a subset; summing
    //                  without knowing the denominator fabricates. This
    //                  is the defect the guard exists for -> THROW.
    //
    //   NAME COLLISION two different players share a name the key cannot
    //                  separate. Nothing is recoverable by failing the
    //                  whole upload, and rejecting means the other ~6000
    //                  rows never land -> keep one deterministically and
    //                  REPORT.
    //
    // The discriminator is the SOURCE'S OWN PERIOD LABEL (r.period, from
    // parseCSV), never the sample values. FanGraphs writes 'Total' under
    // strGroup:'career' and a year under 'season'; projection CSVs carry
    // no period column at all. So:
    //
    //   labels differ               -> period split  -> throw
    //   labels equal, or no label   -> collision     -> keep larger
    //   label present but missing   -> treat as differing -> throw
    //
    // Deciding from the numbers was the alternative and is rejected on
    // purpose: a heuristic that merges two rows because they "look like
    // halves" is exactly how the original collapse stayed invisible for
    // six months. Ambiguity fails toward throwing.
    //
    // After the actuals team-tagging fix the actuals collisions are gone
    // at the source, so in practice this branch now serves the
    // projection keys, where FG genuinely emits the same name+team twice
    // (16 rows on each pit-proj-*, 4 on each bat-proj-*).
    const first = new Map();
    const splits = [];
    const collisions = [];
    for (const r of rs) {
      const prev = first.get(r.name);
      if (!prev) { first.set(r.name, r); continue; }
      const a = prev.period == null ? null : String(prev.period);
      const b = r.period == null ? null : String(r.period);
      const bothUnlabelled = a === null && b === null;
      const sameLabel = a !== null && b !== null && a === b && a !== '';
      if (bothUnlabelled || sameLabel) {
        collisions.push(r.name);
        // Keep the LARGER sample, deterministically. Ties keep the first
        // seen, so a re-run of the same input produces the same row.
        if ((r.sample || 0) > (prev.sample || 0)) first.set(r.name, r);
      } else {
        splits.push(r.name + ' [' + (a === null ? 'unlabelled' : a || 'empty')
          + ' vs ' + (b === null ? 'unlabelled' : b || 'empty') + ']');
      }
    }
    if (splits.length) {
      throw new Error('woba ingest ' + k + ': ' + splits.length + ' player(s) returned as a'
        + ' PERIOD SPLIT -- refusing to write. The source labelled two rows for the same player'
        + ' with different periods, so whichever landed would be a subset of the real total.'
        + ' Check services/fangraphs.js strGroup (expect career, which labels every row Total).'
        + ' Offenders: ' + splits.slice(0, 5).join('; '));
    }
    for (const r of first.values()) q.upsertWoba.run(k, r.name, r.woba, r.sample || 0, cleanFgId(r.fg_player_id), cleanMlbam(r.mlbam_id));
    if (separated.length) {
      console.warn('[woba-ingest] ' + k + ': ' + separated.length + ' different player(s) sharing a name kept'
        + ' separately by id: ' + separated.slice(0, 10).join(', '));
    }
    if (collisions.length) {
      // Reported, not thrown -- but never silent. The silence is what
      // hid the original defect.
      console.warn('[woba-ingest] ' + k + ': ' + collisions.length
        + ' duplicate name(s) kept by LARGEST sample (same-period or unlabelled source,'
        + ' i.e. a name collision rather than a split): '
        + [...new Set(collisions)].slice(0, 10).join(', '));
    }
    // kept: the deduped rows, so the daily snapshot writes the SAME row
    // the live table got. Passing expandedRows there would let
    // INSERT OR REPLACE pick last-write-wins on a collided name while
    // woba_data holds the larger sample -- a live/backtest divergence
    // that could not exist while duplicates threw.
    return { collisions: [...new Set(collisions)], separated, kept: [...first.values()] };
  });
  // Returned so the upload result can surface the collision list.
  return tx(key, rows);
};

// Daily wOBA snapshot helpers (date-accurate backtest support).
q._snapClearKeyDate = db.prepare("DELETE FROM woba_data_snapshot WHERE snapshot_date=? AND data_key=?");
q._snapInsert = db.prepare(
  "INSERT OR REPLACE INTO woba_data_snapshot (snapshot_date, data_key, player_name, woba, sample_size, fg_player_id, mlbam_id) VALUES (?,?,?,?,?,?,?)"
);
// Snapshot one key's rows for a given date. Clears any existing rows for
// (date,key) first so a same-day re-refresh replaces rather than appends.
// rows are the same expandedRows passed to upsertWobaBatch (name/woba/sample).
q.snapshotWobaKey = (snapshotDate, key, rows) => {
  const tx = db.transaction((d, k, rs) => {
    q._snapClearKeyDate.run(d, k);
    for (const r of rs) q._snapInsert.run(d, k, r.name, r.woba, r.sample || 0, cleanFgId(r.fg_player_id), cleanMlbam(r.mlbam_id));
  });
  tx(snapshotDate, key, rows);
};
// List distinct snapshot dates (descending). For diagnostics / coverage checks.
q.getSnapshotDates = db.prepare(
  "SELECT snapshot_date, COUNT(DISTINCT data_key) AS keys, COUNT(*) AS rows " +
  "FROM woba_data_snapshot GROUP BY snapshot_date ORDER BY snapshot_date DESC"
);
// Resolve the latest snapshot_date that is on or before the requested date.
q.getSnapshotDateAsOf = db.prepare(
  "SELECT MAX(snapshot_date) AS d FROM woba_data_snapshot WHERE snapshot_date <= ?"
);
// Load all rows for a specific snapshot_date.
q.loadSnapshotRows = db.prepare(
  "SELECT data_key, player_name, woba, sample_size, fg_player_id, mlbam_id FROM woba_data_snapshot WHERE snapshot_date=?"
);

// ------------------------------------------------------------------
// Daily catcher_framing snapshot helpers. Mirror the wOBA pattern:
// DELETE the (snapshot_date) bucket first so a same-day re-run starts
// clean — this matters when rows DROP from the source between runs
// (a player removed from the leaderboard). Then INSERT OR REPLACE
// every current row keyed by (snapshot_date, mlb_id).
q._snapFramingClearDate = db.prepare(
  "DELETE FROM catcher_framing_snapshot WHERE snapshot_date=?"
);
q._snapFramingInsert = db.prepare(
  "INSERT OR REPLACE INTO catcher_framing_snapshot "
  + "(snapshot_date, mlb_id, name, rv_tot, pitches) VALUES (?,?,?,?,?)"
);
// rows are catcher_framing rows ({mlb_id, name, rv_tot, pitches}).
// Wrapped in a single transaction so the snapshot is all-or-nothing.
q.snapshotCatcherFraming = (snapshotDate, rows) => {
  const tx = db.transaction((d, rs) => {
    q._snapFramingClearDate.run(d);
    for (const r of rs) {
      if (r == null || r.mlb_id == null) continue;
      q._snapFramingInsert.run(d, r.mlb_id, r.name || null,
        r.rv_tot == null ? null : Number(r.rv_tot),
        r.pitches == null ? null : Number(r.pitches));
    }
  });
  tx(snapshotDate, rows);
};

// ------------------------------------------------------------------
// Daily fielding_frv snapshot helpers. PK is (date, mlb_id, position)
// because a multi-position player carries multiple source rows. Same
// delete-then-insert idempotency model as the framing helper.
q._snapFrvClearDate = db.prepare(
  "DELETE FROM fielding_frv_snapshot WHERE snapshot_date=?"
);
q._snapFrvInsert = db.prepare(
  "INSERT OR REPLACE INTO fielding_frv_snapshot "
  + "(snapshot_date, mlb_id, name, total_runs, outs_total, position, season_start, season_end) "
  + "VALUES (?,?,?,?,?,?,?,?)"
);
// rows are fielding_frv rows ({mlb_id, name, total_runs, outs_total,
// position, season_start, season_end}). position is required for PK;
// rows missing it are skipped (they couldn't satisfy the constraint).
q.snapshotFieldingFrv = (snapshotDate, rows) => {
  const tx = db.transaction((d, rs) => {
    q._snapFrvClearDate.run(d);
    for (const r of rs) {
      if (r == null || r.mlb_id == null || r.position == null) continue;
      q._snapFrvInsert.run(d, r.mlb_id, r.name || null,
        r.total_runs == null ? null : Number(r.total_runs),
        r.outs_total == null ? null : Number(r.outs_total),
        r.position,
        r.season_start == null ? null : String(r.season_start),
        r.season_end == null ? null : String(r.season_end));
    }
  });
  tx(snapshotDate, rows);
};

// ------------------------------------------------------------------
// Team baserunning helpers. team_baserunning is the live snapshot
// (one row per (season, team), latest values), team_baserunning_snapshot
// preserves daily history keyed by snapshot_date for forward-honest
// backtests. Same delete-then-insert idempotency on the snapshot side
// as framing/FRV.
q._upsertTeamBaserunning = db.prepare(
  "INSERT INTO team_baserunning "
  + "(season, team, bsr, ubr, wsb, wgdp, sb, cs, g, refreshed_at) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?) "
  + "ON CONFLICT(season, team) DO UPDATE SET "
  + "bsr=excluded.bsr, ubr=excluded.ubr, wsb=excluded.wsb, wgdp=excluded.wgdp, "
  + "sb=excluded.sb, cs=excluded.cs, g=excluded.g, refreshed_at=excluded.refreshed_at"
);
// rows are [{team, bsr, ubr, wsb, wgdp, sb, cs, g}]. Skip rows
// without a team identifier (PK violation otherwise).
q.upsertTeamBaserunning = (season, rows, refreshedAt) => {
  const tx = db.transaction((s, rs, t) => {
    for (const r of rs) {
      if (r == null || !r.team) continue;
      q._upsertTeamBaserunning.run(
        Number(s), String(r.team),
        r.bsr  == null ? null : Number(r.bsr),
        r.ubr  == null ? null : Number(r.ubr),
        r.wsb  == null ? null : Number(r.wsb),
        r.wgdp == null ? null : Number(r.wgdp),
        r.sb   == null ? null : Math.round(Number(r.sb)),
        r.cs   == null ? null : Math.round(Number(r.cs)),
        r.g    == null ? null : Math.round(Number(r.g)),
        t);
    }
  });
  tx(season, rows, refreshedAt);
};
q._snapTeamBaserunningClearDate = db.prepare(
  "DELETE FROM team_baserunning_snapshot WHERE snapshot_date=?"
);
q._snapTeamBaserunningInsert = db.prepare(
  "INSERT OR REPLACE INTO team_baserunning_snapshot "
  + "(snapshot_date, season, team, bsr, ubr, wsb, wgdp, sb, cs, g) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?)"
);
q.snapshotTeamBaserunning = (snapshotDate, season, rows) => {
  const tx = db.transaction((d, s, rs) => {
    q._snapTeamBaserunningClearDate.run(d);
    for (const r of rs) {
      if (r == null || !r.team) continue;
      q._snapTeamBaserunningInsert.run(d, Number(s), String(r.team),
        r.bsr  == null ? null : Number(r.bsr),
        r.ubr  == null ? null : Number(r.ubr),
        r.wsb  == null ? null : Number(r.wsb),
        r.wgdp == null ? null : Number(r.wgdp),
        r.sb   == null ? null : Math.round(Number(r.sb)),
        r.cs   == null ? null : Math.round(Number(r.cs)),
        r.g    == null ? null : Math.round(Number(r.g)));
    }
  });
  tx(snapshotDate, season, rows);
};
// Read helpers — live and snapshot. The "as-of" variant pulls the
// latest snapshot at or before a date (used by forward-honest path
// once enough snapshot history accumulates).
q.getTeamBaserunning = db.prepare(
  "SELECT season, team, bsr, ubr, wsb, wgdp, sb, cs, g, refreshed_at "
  + "FROM team_baserunning WHERE season=?"
);
q.getTeamBaserunningAsOf = db.prepare(
  "SELECT season, team, bsr, ubr, wsb, wgdp, sb, cs, g "
  + "FROM team_baserunning_snapshot "
  + "WHERE season=? AND snapshot_date = ( "
  + "  SELECT MAX(snapshot_date) FROM team_baserunning_snapshot "
  + "  WHERE season=? AND snapshot_date <= ?)"
);

// Player-level baserunning helpers. Same delete-then-insert pattern
// on the snapshot side; the live table is upserted by season+mlbam_id
// so a partial re-run doesn't lose rows. Aggregation across trade-
// window FG splits happens BEFORE this writer — the caller hands us
// already-aggregated rows.
q._upsertPlayerBaserunning = db.prepare(
  "INSERT INTO player_baserunning "
  + "(season, mlbam_id, name, bsr, ubr, wsb, wgdp, sb, cs, g, refreshed_at) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?,?) "
  + "ON CONFLICT(season, mlbam_id) DO UPDATE SET "
  + "name=excluded.name, bsr=excluded.bsr, ubr=excluded.ubr, wsb=excluded.wsb, "
  + "wgdp=excluded.wgdp, sb=excluded.sb, cs=excluded.cs, g=excluded.g, "
  + "refreshed_at=excluded.refreshed_at"
);
q.upsertPlayerBaserunning = (season, rows, refreshedAt) => {
  const tx = db.transaction((s, rs, t) => {
    for (const r of rs) {
      if (r == null || r.mlbam_id == null) continue;
      q._upsertPlayerBaserunning.run(
        Number(s),
        Math.round(Number(r.mlbam_id)),
        r.name || null,
        r.bsr  == null ? null : Number(r.bsr),
        r.ubr  == null ? null : Number(r.ubr),
        r.wsb  == null ? null : Number(r.wsb),
        r.wgdp == null ? null : Number(r.wgdp),
        r.sb   == null ? null : Math.round(Number(r.sb)),
        r.cs   == null ? null : Math.round(Number(r.cs)),
        r.g    == null ? null : Math.round(Number(r.g)),
        t);
    }
  });
  tx(season, rows, refreshedAt);
};
q._snapPlayerBaserunningClearDate = db.prepare(
  "DELETE FROM player_baserunning_snapshot WHERE snapshot_date=?"
);
q._snapPlayerBaserunningInsert = db.prepare(
  "INSERT OR REPLACE INTO player_baserunning_snapshot "
  + "(snapshot_date, season, mlbam_id, name, bsr, ubr, wsb, wgdp, sb, cs, g) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?,?)"
);
q.snapshotPlayerBaserunning = (snapshotDate, season, rows) => {
  const tx = db.transaction((d, s, rs) => {
    q._snapPlayerBaserunningClearDate.run(d);
    for (const r of rs) {
      if (r == null || r.mlbam_id == null) continue;
      q._snapPlayerBaserunningInsert.run(d, Number(s),
        Math.round(Number(r.mlbam_id)),
        r.name || null,
        r.bsr  == null ? null : Number(r.bsr),
        r.ubr  == null ? null : Number(r.ubr),
        r.wsb  == null ? null : Number(r.wsb),
        r.wgdp == null ? null : Number(r.wgdp),
        r.sb   == null ? null : Math.round(Number(r.sb)),
        r.cs   == null ? null : Math.round(Number(r.cs)),
        r.g    == null ? null : Math.round(Number(r.g)));
    }
  });
  tx(snapshotDate, season, rows);
};
q.getPlayerBaserunning = db.prepare(
  "SELECT season, mlbam_id, name, bsr, ubr, wsb, wgdp, sb, cs, g, refreshed_at "
  + "FROM player_baserunning WHERE season=?"
);

// Trailing-window player BsR. Single rolling window at a time;
// runPlayerBaserunningTrailingJob clears the table then re-inserts.
q._clearPlayerBaserunningTrailing = db.prepare("DELETE FROM player_baserunning_trailing");
q._insertPlayerBaserunningTrailing = db.prepare(
  "INSERT OR REPLACE INTO player_baserunning_trailing "
  + "(mlbam_id, name, bsr, ubr, wsb, wgdp, sb, cs, g, pa, ab, stint_count, "
  + " window_startdate, window_enddate, refreshed_at) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
);
q.replacePlayerBaserunningTrailing = (rows, startdate, enddate, refreshedAt) => {
  const tx = db.transaction((rs, sd, ed, t) => {
    q._clearPlayerBaserunningTrailing.run();
    for (const r of rs) {
      if (r == null || r.mlbam_id == null) continue;
      q._insertPlayerBaserunningTrailing.run(
        Math.round(Number(r.mlbam_id)),
        r.name || null,
        r.bsr  == null ? null : Number(r.bsr),
        r.ubr  == null ? null : Number(r.ubr),
        r.wsb  == null ? null : Number(r.wsb),
        r.wgdp == null ? null : Number(r.wgdp),
        r.sb   == null ? null : Math.round(Number(r.sb)),
        r.cs   == null ? null : Math.round(Number(r.cs)),
        r.g    == null ? null : Math.round(Number(r.g)),
        r.pa   == null ? null : Math.round(Number(r.pa)),
        r.ab   == null ? null : Math.round(Number(r.ab)),
        r.stint_count == null ? null : Math.round(Number(r.stint_count)),
        sd, ed, t);
    }
  });
  tx(rows, startdate, enddate, refreshedAt);
};
q.getPlayerBaserunningTrailing = db.prepare(
  "SELECT mlbam_id, name, bsr, ubr, wsb, wgdp, sb, cs, g, pa, ab, stint_count, "
  + "       window_startdate, window_enddate, refreshed_at "
  + "FROM player_baserunning_trailing"
);
q.getPlayerBaserunningTrailingWindow = db.prepare(
  "SELECT window_startdate, window_enddate, MAX(refreshed_at) AS refreshed_at, "
  + "       COUNT(*) AS n_rows, "
  + "       SUM(CASE WHEN bsr IS NOT NULL THEN 1 ELSE 0 END) AS n_with_bsr, "
  + "       SUM(CASE WHEN pa IS NOT NULL AND pa > 0 THEN 1 ELSE 0 END) AS n_with_pa, "
  + "       SUM(CASE WHEN stint_count > 1 THEN 1 ELSE 0 END) AS n_multi_team "
  + "FROM player_baserunning_trailing"
);

// Trailing-1yr player BsR snapshot helpers. Mirrors
// player_baserunning_snapshot: delete-then-insert per snapshot_date
// inside a single transaction so a same-day re-run starts clean. The
// caller hands the current player_baserunning_trailing rows in
// (already aggregated across trade splits by the trailing job).
q._snapPlayerBaserunningTrailingClearDate = db.prepare(
  "DELETE FROM player_baserunning_trailing_snapshot WHERE snapshot_date=?"
);
q._snapPlayerBaserunningTrailingInsert = db.prepare(
  "INSERT OR REPLACE INTO player_baserunning_trailing_snapshot "
  + "(snapshot_date, mlbam_id, name, bsr, ubr, wsb, wgdp, sb, cs, g, pa, ab, "
  + " window_startdate, window_enddate) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
);
q.snapshotPlayerBaserunningTrailing = (snapshotDate, rows, windowStart, windowEnd) => {
  const tx = db.transaction((d, rs, ws, we) => {
    q._snapPlayerBaserunningTrailingClearDate.run(d);
    for (const r of rs) {
      if (r == null || r.mlbam_id == null) continue;
      q._snapPlayerBaserunningTrailingInsert.run(d,
        Math.round(Number(r.mlbam_id)),
        r.name || null,
        r.bsr  == null ? null : Number(r.bsr),
        r.ubr  == null ? null : Number(r.ubr),
        r.wsb  == null ? null : Number(r.wsb),
        r.wgdp == null ? null : Number(r.wgdp),
        r.sb   == null ? null : Math.round(Number(r.sb)),
        r.cs   == null ? null : Math.round(Number(r.cs)),
        r.g    == null ? null : Math.round(Number(r.g)),
        r.pa   == null ? null : Math.round(Number(r.pa)),
        r.ab   == null ? null : Math.round(Number(r.ab)),
        ws || null, we || null);
    }
  });
  tx(snapshotDate, rows, windowStart, windowEnd);
};
// Read helpers — as-of and coverage diagnostics. The "as-of" variant
// pulls the latest snapshot at or before a date so the forward backtest
// reads point-in-time BsR for a past game_date without leaking future
// data. Returns one row per (mlbam_id) — the per-player BsR that was
// known at end-of-day on snapshot_date.
q.getPlayerBaserunningTrailingAsOf = db.prepare(
  "SELECT mlbam_id, name, bsr, ubr, wsb, wgdp, sb, cs, g, pa, ab, "
  + "       window_startdate, window_enddate, snapshot_date "
  + "FROM player_baserunning_trailing_snapshot "
  + "WHERE snapshot_date = ( "
  + "  SELECT MAX(snapshot_date) FROM player_baserunning_trailing_snapshot "
  + "  WHERE snapshot_date <= ?)"
);
q.getPlayerBaserunningTrailingSnapshotDates = db.prepare(
  "SELECT snapshot_date, COUNT(*) AS n_rows, "
  + "       SUM(CASE WHEN bsr IS NOT NULL THEN 1 ELSE 0 END) AS n_with_bsr, "
  + "       MIN(window_startdate) AS window_startdate, "
  + "       MAX(window_enddate)   AS window_enddate "
  + "FROM player_baserunning_trailing_snapshot "
  + "GROUP BY snapshot_date ORDER BY snapshot_date"
);
// The BsR term's denominator: every game completed STRICTLY BEFORE the date,
// one row per game (utils/bsr-term.js explodes it to both teams). Strictly
// before, because the price for a game must not count games that finish
// after it is priced.
q.getCompletedGameIdsBefore = db.prepare(
  "SELECT game_id FROM game_log "
  + "WHERE game_date < ? AND away_score IS NOT NULL AND home_score IS NOT NULL"
);
q.getPlayerBaserunningTrailingSnapshotCoverage = db.prepare(
  "SELECT COUNT(DISTINCT snapshot_date) AS n_snapshot_days, "
  + "       MIN(snapshot_date) AS first_snapshot_date, "
  + "       MAX(snapshot_date) AS last_snapshot_date "
  + "FROM player_baserunning_trailing_snapshot"
);

// captured_at is REQUIRED, and validated rather than defaulted.
//
// A default would silently collapse every pass of a day onto one key
// again -- the exact failure these tables exist to undo -- and it would
// do it quietly, which is the shape CLAUDE.md records three times under
// "a guard that fails open is not a guard". So: throw.
//
// PT, 'YYYY-MM-DD HH:MM:SS', from services/jobs.js nowPtIso(). The
// format check is deliberately narrow: a UTC value would order wrongly
// against snapshot_date and every other PT column in this schema, and a
// Date object or an ISO string with a 'T' would sort differently as
// text.
function _requireCapturedAt(capturedAt, fnName) {
  if (typeof capturedAt !== 'string'
      || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(capturedAt)) {
    throw new Error(fnName + ' needs capturedAt as PT "YYYY-MM-DD HH:MM:SS" '
      + '(services/jobs.js nowPtIso()); got ' + JSON.stringify(capturedAt)
      + '. Defaulting it would re-collapse every pass onto one row.');
  }
  return capturedAt;
}

// ------------------------------------------------------------------
// Daily kalshi_spread_markets snapshot. Same delete-then-insert
// pattern as the framing/FRV helpers. Rows are upserted spread-
// market objects ({game_date, game_id, spread_team, spread_line,
// yes_ask_dollars, yes_bid_dollars, no_ask_dollars, no_bid_dollars,
// yes_ask_ml, no_ask_ml, volume_24h}). Rows missing any PK component
// (game_date, game_id, spread_team, spread_line) are skipped.
// SCOPED TO (snapshot_date, game_date). (2026-09-21)
//
// This used to be "DELETE ... WHERE snapshot_date=?" alone. The 8PM and
// 11PM PT passes price TOMORROW's slate under TODAY's PT snapshot_date,
// so the unscoped clear deleted the game-day rows an earlier pass had
// written and replaced them with next-day rows under the same key.
// Same-day presence was 14 of 1125 rows on totals as a result --
// services/empirical-spread-roi.js wants exactly those rows and found
// 84 of 7602 on spreads.
//
// Scoping costs nothing: the PK already carries game_date, so one
// snapshot_date holding both slates cannot collide.
q._snapKalshiSpreadsClearDate = db.prepare(
  "DELETE FROM kalshi_spread_markets_snapshot WHERE snapshot_date=? AND game_date=?"
);
q._snapKalshiSpreadsInsert = db.prepare(
  "INSERT OR REPLACE INTO kalshi_spread_markets_snapshot "
  + "(snapshot_date, game_date, game_id, spread_team, spread_line, "
  + " yes_ask_dollars, yes_bid_dollars, no_ask_dollars, no_bid_dollars, "
  + " yes_ask_ml, no_ask_ml, volume_24h) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?)"
);
q._snapKalshiSpreadsLogInsert = db.prepare(
  "INSERT OR REPLACE INTO kalshi_spread_markets_log "
  + "(game_date, game_id, captured_at, snapshot_date, spread_team, spread_line, "
  + " yes_ask_dollars, yes_bid_dollars, no_ask_dollars, no_bid_dollars, "
  + " yes_ask_ml, no_ask_ml, volume_24h) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)"
);
// Writes BOTH the per-day snapshot (unchanged shape, existing readers)
// and the per-pass log, in one transaction, so the two can never
// disagree about what a pass saw.
q.snapshotKalshiSpreads = (snapshotDate, capturedAt, rows) => {
  _requireCapturedAt(capturedAt, 'snapshotKalshiSpreads');
  const tx = db.transaction((d, at, rs) => {
    const dates = new Set();
    for (const r of rs) if (r && r.game_date != null) dates.add(r.game_date);
    for (const gd of dates) q._snapKalshiSpreadsClearDate.run(d, gd);
    for (const r of rs) {
      if (r == null || r.game_date == null || r.game_id == null
          || r.spread_team == null || r.spread_line == null) continue;
      q._snapKalshiSpreadsLogInsert.run(
        r.game_date, r.game_id, at, d, r.spread_team, Number(r.spread_line),
        r.yes_ask_dollars == null ? null : Number(r.yes_ask_dollars),
        r.yes_bid_dollars == null ? null : Number(r.yes_bid_dollars),
        r.no_ask_dollars  == null ? null : Number(r.no_ask_dollars),
        r.no_bid_dollars  == null ? null : Number(r.no_bid_dollars),
        r.yes_ask_ml == null ? null : Number(r.yes_ask_ml),
        r.no_ask_ml  == null ? null : Number(r.no_ask_ml),
        r.volume_24h == null ? null : Number(r.volume_24h));
      q._snapKalshiSpreadsInsert.run(d,
        r.game_date, r.game_id, r.spread_team, Number(r.spread_line),
        r.yes_ask_dollars == null ? null : Number(r.yes_ask_dollars),
        r.yes_bid_dollars == null ? null : Number(r.yes_bid_dollars),
        r.no_ask_dollars  == null ? null : Number(r.no_ask_dollars),
        r.no_bid_dollars  == null ? null : Number(r.no_bid_dollars),
        r.yes_ask_ml == null ? null : Number(r.yes_ask_ml),
        r.no_ask_ml  == null ? null : Number(r.no_ask_ml),
        r.volume_24h == null ? null : Number(r.volume_24h));
    }
  });
  tx(snapshotDate, capturedAt, rows);
};

// Daily kalshi_ml_markets snapshot. Same delete-then-insert pattern
// as the spreads writer. Rows: [{game_date, game_id, away_ask_dollars,
// home_ask_dollars, away_ask_ml, home_ask_ml, volume_24h_away,
// volume_24h_home}]. Rows missing any PK component skipped.
q._snapKalshiMlClearDate = db.prepare(
  "DELETE FROM kalshi_ml_markets_snapshot WHERE snapshot_date=? AND game_date=?"
);
q._snapKalshiMlInsert = db.prepare(
  "INSERT OR REPLACE INTO kalshi_ml_markets_snapshot "
  + "(snapshot_date, game_date, game_id, "
  + " away_ask_dollars, home_ask_dollars, away_ask_ml, home_ask_ml, "
  + " volume_24h_away, volume_24h_home) "
  + "VALUES (?,?,?,?,?,?,?,?,?)"
);
q._snapKalshiMlLogInsert = db.prepare(
  "INSERT OR REPLACE INTO kalshi_ml_markets_log "
  + "(game_date, game_id, captured_at, snapshot_date, "
  + " away_ask_dollars, home_ask_dollars, away_ask_ml, home_ask_ml, "
  + " volume_24h_away, volume_24h_home) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?)"
);
q.snapshotKalshiMlMarkets = (snapshotDate, capturedAt, rows) => {
  _requireCapturedAt(capturedAt, 'snapshotKalshiMlMarkets');
  const tx = db.transaction((d, at, rs) => {
    const dates = new Set();
    for (const r of rs) if (r && r.game_date != null) dates.add(r.game_date);
    for (const gd of dates) q._snapKalshiMlClearDate.run(d, gd);
    for (const r of rs) {
      if (r == null || r.game_date == null || r.game_id == null) continue;
      q._snapKalshiMlLogInsert.run(
        r.game_date, r.game_id, at, d,
        r.away_ask_dollars == null ? null : Number(r.away_ask_dollars),
        r.home_ask_dollars == null ? null : Number(r.home_ask_dollars),
        r.away_ask_ml == null ? null : Number(r.away_ask_ml),
        r.home_ask_ml == null ? null : Number(r.home_ask_ml),
        r.volume_24h_away == null ? null : Number(r.volume_24h_away),
        r.volume_24h_home == null ? null : Number(r.volume_24h_home));
      q._snapKalshiMlInsert.run(d,
        r.game_date, r.game_id,
        r.away_ask_dollars == null ? null : Number(r.away_ask_dollars),
        r.home_ask_dollars == null ? null : Number(r.home_ask_dollars),
        r.away_ask_ml == null ? null : Number(r.away_ask_ml),
        r.home_ask_ml == null ? null : Number(r.home_ask_ml),
        r.volume_24h_away == null ? null : Number(r.volume_24h_away),
        r.volume_24h_home == null ? null : Number(r.volume_24h_home));
    }
  });
  tx(snapshotDate, capturedAt, rows);
};

// Daily kalshi_totals_markets snapshot. Same pattern. Rows:
// [{game_date, game_id, market_line, over_ask_dollars,
//   under_ask_dollars, over_price_ml, under_price_ml}].
q._snapKalshiTotalsClearDate = db.prepare(
  "DELETE FROM kalshi_totals_markets_snapshot WHERE snapshot_date=? AND game_date=?"
);
q._snapKalshiTotalsInsert = db.prepare(
  "INSERT OR REPLACE INTO kalshi_totals_markets_snapshot "
  + "(snapshot_date, game_date, game_id, market_line, "
  + " over_ask_dollars, under_ask_dollars, "
  + " over_price_ml, under_price_ml) "
  + "VALUES (?,?,?,?,?,?,?,?)"
);
q._snapKalshiTotalsLogInsert = db.prepare(
  "INSERT OR REPLACE INTO kalshi_totals_markets_log "
  + "(game_date, game_id, captured_at, snapshot_date, market_line, "
  + " over_ask_dollars, under_ask_dollars, over_price_ml, under_price_ml) "
  + "VALUES (?,?,?,?,?,?,?,?,?)"
);
q.snapshotKalshiTotalsMarkets = (snapshotDate, capturedAt, rows) => {
  _requireCapturedAt(capturedAt, 'snapshotKalshiTotalsMarkets');
  const tx = db.transaction((d, at, rs) => {
    const dates = new Set();
    for (const r of rs) if (r && r.game_date != null) dates.add(r.game_date);
    for (const gd of dates) q._snapKalshiTotalsClearDate.run(d, gd);
    for (const r of rs) {
      if (r == null || r.game_date == null || r.game_id == null) continue;
      q._snapKalshiTotalsLogInsert.run(
        r.game_date, r.game_id, at, d,
        r.market_line == null ? null : Number(r.market_line),
        r.over_ask_dollars == null ? null : Number(r.over_ask_dollars),
        r.under_ask_dollars == null ? null : Number(r.under_ask_dollars),
        r.over_price_ml == null ? null : Number(r.over_price_ml),
        r.under_price_ml == null ? null : Number(r.under_price_ml));
      q._snapKalshiTotalsInsert.run(d,
        r.game_date, r.game_id,
        r.market_line == null ? null : Number(r.market_line),
        r.over_ask_dollars == null ? null : Number(r.over_ask_dollars),
        r.under_ask_dollars == null ? null : Number(r.under_ask_dollars),
        r.over_price_ml == null ? null : Number(r.over_price_ml),
        r.under_price_ml == null ? null : Number(r.under_price_ml));
    }
  });
  tx(snapshotDate, capturedAt, rows);
};

// ------------------------------------------------------------------
// Empirical-spread signal helpers. Two parallel writes per game per
// odds-job: one row in empirical_spread_signals (the snapshot of the
// model context + the JSON pick list) and one row PER prediction in
// empirical_spread_outcomes (so each spread line is independently
// gradable). PK on (game_date, game_id, generated_at) means a re-run
// with the same datetime('now') would collide — runOddsJob naturally
// avoids this because each call gets a fresh second-resolution
// timestamp, but the INSERT OR REPLACE here keeps re-runs safe.
q.upsertEmpiricalSpreadSignal = db.prepare(
    "INSERT OR REPLACE INTO empirical_spread_signals "
  + "(game_date, game_id, generated_at, capture_track, "
  + " model_total, model_no_vig_home_prob, "
  + " cell_label, cell_sample_size, predictions_json, top_edge_team, "
  + " top_edge_line, top_edge_yes_ask_ml, top_edge_pp, "
  + " axis_total, axis_frozen, partition_version) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
);
q.upsertEmpiricalSpreadOutcome = db.prepare(
    "INSERT OR REPLACE INTO empirical_spread_outcomes "
  + "(game_date, game_id, spread_team, spread_line, side, capture_track, pair_id, "
  + " yes_ask_ml, edge_pp, cell_sample_size, generated_at, "
  + " actual_margin, outcome, pnl_per_100, graded_at) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)"
);
// Pending-grade pull. Only rows whose game is final (away/home_score
// non-null) AND whose outcome is still NULL come back. Joins game_log
// so the caller has the margin in hand without a second lookup. Returns
// side AND capture_track so the grading caller can key the UPDATE to
// the exact row — a morning lock and a gametime snapshot for the same
// spread coexist and grade independently against their own frozen prices.
q.getUngradedEmpiricalSpreads = db.prepare(
    "SELECT e.game_date, e.game_id, e.spread_team, e.spread_line, "
  + "       e.side, e.capture_track, e.yes_ask_ml, e.generated_at, "
  + "       g.away_team, g.home_team, g.away_score, g.home_score "
  + "FROM empirical_spread_outcomes e "
  + "JOIN game_log g ON g.game_date = e.game_date AND g.game_id = e.game_id "
  + "WHERE e.outcome IS NULL "
  + "  AND g.away_score IS NOT NULL AND g.home_score IS NOT NULL "
  + "ORDER BY e.game_date, e.game_id"
);
// graded_at takes a bind parameter (was datetime('now') = UTC) so the
// caller can supply a PT-anchored timestamp via services/jobs.js
// nowPtIso(). Matches the same PT convention used by generated_at
// going forward. [tz cutover: 2026-06-08] — rows graded before this
// fix carry UTC graded_at; rows graded after carry PT.
q.updateEmpiricalSpreadOutcome = db.prepare(
    "UPDATE empirical_spread_outcomes "
  + "SET actual_margin=?, outcome=?, pnl_per_100=?, graded_at=? "
  + "WHERE game_date=? AND game_id=? AND spread_team=? AND spread_line=? "
  + "  AND side=? AND capture_track=? AND generated_at=?"
);

// empirical_market_captures (feat/morning-capture-ml-totals)
// prepared statements. PK shape mirrors empirical_spread_outcomes;
// the writer uses INSERT OR IGNORE so re-invoking on a key that
// already has a row is a no-op (first-eligible-lock for the
// morning track). gametime captures use INSERT OR REPLACE — each
// odds-job pass writes a fresh snapshot under its own generated_at.
q.insertOrIgnoreMarketCapture = db.prepare(
    "INSERT OR IGNORE INTO empirical_market_captures "
  + "(game_date, game_id, market_type, capture_track, generated_at, "
  + " market_line, away_price_ml, home_price_ml, over_price_ml, under_price_ml, "
  + " signaled_side, signaled_edge_pp, signaled_price_ml) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)"
);
q.insertOrReplaceMarketCapture = db.prepare(
    "INSERT OR REPLACE INTO empirical_market_captures "
  + "(game_date, game_id, market_type, capture_track, generated_at, "
  + " market_line, away_price_ml, home_price_ml, over_price_ml, under_price_ml, "
  + " signaled_side, signaled_edge_pp, signaled_price_ml) "
  + "VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)"
);
q.existsMorningMarketCapture = db.prepare(
    "SELECT 1 FROM empirical_market_captures "
  + "WHERE game_date=? AND game_id=? AND market_type=? AND capture_track='morning' LIMIT 1"
);
q.getUngradedMarketCapturesByGame = db.prepare(
    "SELECT game_date, game_id, market_type, capture_track, generated_at, "
  + "       market_line, away_price_ml, home_price_ml, over_price_ml, under_price_ml, "
  + "       signaled_side, signaled_price_ml "
  + "FROM empirical_market_captures "
  + "WHERE game_date=? AND game_id=? AND outcome IS NULL"
);
q.updateMarketCaptureOutcome = db.prepare(
    "UPDATE empirical_market_captures "
  + "SET away_score=?, home_score=?, actual_total=?, "
  + "    outcome=?, pnl_per_100=?, graded_at=? "
  + "WHERE game_date=? AND game_id=? AND market_type=? "
  + "  AND capture_track=? AND generated_at=?"
);
// Cross-game-scan version of the ungraded pull. Used by the regrade
// backfill endpoint to walk every completed game with at least one
// ungraded market capture row. JOIN game_log so the caller has the
// scores in hand without a second lookup.
q.getUngradedMarketCaptures = db.prepare(
    "SELECT e.game_date, e.game_id, e.market_type, e.capture_track, e.generated_at, "
  + "       e.market_line, e.away_price_ml, e.home_price_ml, e.over_price_ml, e.under_price_ml, "
  + "       e.signaled_side, e.signaled_price_ml, "
  + "       g.away_team, g.home_team, g.away_score, g.home_score "
  + "FROM empirical_market_captures e "
  + "JOIN game_log g ON g.game_date = e.game_date AND g.game_id = e.game_id "
  + "WHERE e.outcome IS NULL "
  + "  AND g.away_score IS NOT NULL AND g.home_score IS NOT NULL "
  + "ORDER BY e.game_date, e.game_id, e.market_type, e.capture_track"
);
// Latest signal per game for a date — backs the slate API. Filtered to
// capture_track='gametime' so the slate keeps showing the CURRENT live
// line. Morning rows are for ROI tracking only; the slate UI must not
// display them as the "live" recommendation since by mid-afternoon
// the morning prices are typically stale.
q.getLatestEmpiricalSpreadSignalsByDate = db.prepare(
    "SELECT s.* FROM empirical_spread_signals s "
  + "WHERE s.game_date = ? AND s.capture_track = 'gametime' "
  + "  AND s.generated_at = ("
  + "  SELECT MAX(s2.generated_at) FROM empirical_spread_signals s2 "
  + "  WHERE s2.game_date = s.game_date AND s2.game_id = s.game_id "
  + "    AND s2.capture_track = 'gametime'"
  + ") "
  + "ORDER BY s.game_id"
);
// Morning-capture lock helpers. existsMorningSignalsForGame answers
// "has the first-eligible lock already fired for this (date, game_id)?"
// — true means the morning capture path MUST skip this game.
// upsertMorningCaptureState is the lock-window marker; it's
// INSERT-OR-IGNORE so multiple morning-cron / endpoint calls in a
// single day leave opened_at unchanged.
q.existsMorningSignalForGame = db.prepare(
    "SELECT 1 FROM empirical_spread_signals "
  + "WHERE game_date=? AND game_id=? AND capture_track='morning' LIMIT 1"
);
q.upsertMorningCaptureState = db.prepare(
    "INSERT OR IGNORE INTO morning_capture_state (game_date, opened_at) VALUES (?, ?)"
);
q.getMorningCaptureState = db.prepare(
    "SELECT * FROM morning_capture_state WHERE game_date=?"
);


// Initialize prepared statements that need new columns
try {
  // weather_inputs_valid=1: this write comes from runWeatherJob, which
  // resolves the park-local hour ISO and the venue-override coordinate
  // chain. A row written here is re-scoring-safe by construction. Keep
  // this in lockstep with the inline copy at services/jobs.js:4033 —
  // there are exactly two writers of these columns and both must set the
  // flag, or new rows land NULL and every `weather_inputs_valid = 1`
  // filter silently drops the current slate.
  q.updateWindData = db.prepare(`UPDATE game_log SET wind_speed=?,wind_dir=?,wind_factor=?,temp_f=?,temp_run_adj=?,roof_status=?,roof_confidence=?,weather_quality='fresh',weather_quality_at=datetime('now'),weather_inputs_valid=1 WHERE game_date=? AND game_id=?`);
} catch(e) { console.error('updateWindData init failed:', e.message); }


// Bullpen wOBA queries
q.getPitchersByTeam = (dataKey, teamAbbr) => {
  return db.prepare(
    "SELECT player_name, woba, sample_size FROM woba_data WHERE data_key=? AND player_name LIKE ? ORDER BY sample_size DESC"
  ).all(dataKey, '%'+teamAbbr);
};

// Cached prepared statement for the 60d start-BF fraction lookup. Falls back
// to `game_date < today` if no gameDate anchor is provided (backtest paths).
// Returns SUM(batters_faced WHERE was_starter=1) / SUM(batters_faced) for
// each pitcher_name in the last 60d ending on the anchor. Undefined pitchers
// (no game log rows) map to fraction=0 → weight=1 (no downweight applied).
q._bullpenStartFracStmt = null;
function _computeStartFracIndex(anchorDate) {
  if (!q._bullpenStartFracStmt) {
    try {
      q._bullpenStartFracStmt = db.prepare(
        "SELECT pitcher_name, "
      + "SUM(CASE WHEN was_starter=1 THEN batters_faced ELSE 0 END) AS start_bf, "
      + "SUM(batters_faced) AS total_bf "
      + "FROM pitcher_game_log "
      + "WHERE game_date >= ? AND game_date <= ? "
      + "GROUP BY pitcher_name"
      );
    } catch (e) { return {}; }
  }
  const anchor = anchorDate || new Date().toISOString().slice(0, 10);
  const cutoff = new Date(new Date(anchor).getTime() - 60 * 86400000)
    .toISOString().slice(0, 10);
  const rows = q._bullpenStartFracStmt.all(cutoff, anchor);
  const idx = {};
  for (const r of rows) {
    if (!r.total_bf || r.total_bf <= 0) continue;
    idx[normName(r.pitcher_name)] = r.start_bf / r.total_bf;
  }
  return idx;
}

q.getBullpenWoba = (teamAbbr, starterName, vsHand, wProj, wAct, gameDate, unknownWoba, minBF, downweightStarters, bullpenWProj, bullpenWAct, gameNumber, neutralizeFn) => {
  if (unknownWoba == null) unknownWoba = 0.335;
  const teamLower = teamAbbr.toLowerCase();
  const starterNorm = normName(starterName).split(' ').pop();
  const projKey = 'pit-proj-'+vsHand;
  const projRows = db.prepare(
    "SELECT player_name, woba, sample_size, fg_player_id, mlbam_id FROM woba_data WHERE data_key=? AND player_name LIKE ?"
  ).all(projKey, '% '+teamLower.toUpperCase());
  const rosterRows = db.prepare("SELECT player_name,role,mlb_id FROM team_rosters WHERE team=? AND role='RP'").all(teamAbbr.toUpperCase());
  const activeRPSet = new Set(rosterRows.map(r=>normName(r.player_name)));
  // Roster identity (#473): the RP ids, and which roster names carry one.
  const activeRPIds = new Set(rosterRows.map(r => cleanMlbam(r.mlb_id)).filter(Boolean));
  const rosterNameHasId = new Set(rosterRows.filter(r => cleanMlbam(r.mlb_id)).map(r => normName(r.player_name)));
  const hasRoster = activeRPSet.size > 0;
  if (!projRows.length && !hasRoster) return null;
  // Fatigue log stores full names from MLB Stats API — exact match only, no last-name fallback.
  const fatigued = q.getFatiguedPitchers(teamAbbr, gameDate, gameNumber);
  const fatiguedSet = new Set(fatigued.map(f => normName(f.pitcher_name)));
  // WHO WAS REMOVED, AND WHY. (2026-08-29)
  //
  // The pool has always been filtered here; nothing has ever recorded what
  // came out. Measured on 2026-08-22, fatigue removed at least one arm from
  // 28 of 30 teams, and every one of those games priced against a thinner
  // bullpen with no marker anywhere. A quietly-thinner pool is
  // indistinguishable from a bad model, which is the same lesson as the
  // sub-threshold FRV rows and the framing floor.
  //
  // Keyed by normalised name so the two filter passes below (projection
  // rows, then roster fallback injection) cannot double-count one pitcher.
  const excludedBy = new Map();
  const note = (name, reason) => {
    const k = normName(name);
    if (!k) return;
    if (!excludedBy.has(k)) excludedBy.set(k, { name: k, reasons: [] });
    const e = excludedBy.get(k);
    if (!e.reasons.includes(reason)) e.reasons.push(reason);
  };
  const reasonFor = pn => {
    const f = fatigued.find(x => normName(x.pitcher_name) === pn);
    return (f && f.reasons.length) ? f.reasons.join('+') : 'fatigued';
  };
  const bullpenProj = projRows.filter(r => {
    const nameClean = stripIdMark(r.player_name).replace(/ [A-Z]{2,3}$/, '');
    const pn = normName(nameClean);
    // The starter is not an exclusion worth reporting -- he is not a
    // reliever and was never in the pool. Recording him would bury the
    // availability signal in noise on every single game.
    if (starterNorm && pn.includes(starterNorm)) return false;
    if (fatiguedSet.has(pn)) { note(pn, reasonFor(pn)); return false; }
    if (hasRoster) {
      // EXACT NAME ONLY. (2026-08-30)
      //
      // This used to fall back to a SURNAME match:
      //   || [...activeRPSet].some(n => n.endsWith(' '+last))
      // which never checked the first name, so any projection row sharing a
      // surname with a rostered RP was admitted as a pool candidate.
      //
      // MEASURED 2026-08-30, all 30 teams (scripts/measure-roster-match-rules.js):
      //   EXACT   admits 249 -- which is ALL 249 rostered RPs, 1:1
      //   SURNAME admits 271 -- the extra 22 are all non-roster players
      //
      // So the fallback rescued NOTHING legitimate: every rostered reliever
      // already has an exactly-matching projection row. Its only effect was
      // the phantoms -- CWS/Shane Smith (admitted via Hagen Smith) reached a
      // PRICED pool carrying actuals that are not even this season's.
      //
      // A first-initial rule was measured too and is NOT enough: it still
      // admits SF/Darien Smith off the roster's Dylan Smith.
      //
      // Matching on mlb_id is not available here -- projection rows carry
      // only a 'Name TEAM' string with no id -- and is unnecessary at 249/249.
      //
      // SAFE AGAINST NAME-FORMAT DRIFT: a rostered arm that loses its exact
      // projection match is not silently dropped. It falls through to the
      // roster-fallback injection below and surfaces in `fallbacks`.
      // BY ID FIRST. (#473, 2026-10-02) A projection row carrying an MLBAM id
      // is admitted when that id is on the RP roster; when the roster has this
      // NAME under a different id, it is a different player who only shares
      // the name, and stays out. Rows without an id use the exact-name rule.
      const _mid = cleanMlbam(r.mlbam_id);
      if (_mid && activeRPIds.size) {
        if (activeRPIds.has(_mid)) return true;
        if (rosterNameHasId.has(pn)) return false;
      }
      return activeRPSet.has(pn);
    }
    return r.sample_size >= 5;
  });
  // ONE PITCHER, ONE POOL ENTRY. (#473) Two stored rows of the same player --
  // one FanGraphs row saved under two spellings -- used to count twice.
  // Same player = same id, or, with no ids, same normalized name AND the same
  // numbers (utils/player-identity.js). Different players are never merged.
  const _seenIdent = new Set();
  const bullpenProjUnique = bullpenProj.filter(r => {
    const k = identityKey(r, stripIdMark(r.player_name).replace(/ [A-Z]{2,3}$/, ''));
    if (_seenIdent.has(k)) return false;
    _seenIdent.add(k);
    return true;
  });
  const actKey = 'pit-act-'+vsHand;
  const actRows = db.prepare(
    "SELECT player_name, woba, sample_size, fg_player_id, mlbam_id FROM woba_data WHERE data_key=?"
  ).all(actKey);
  // Actuals by id first, then by name (#473). A name slot shared by two
  // different ids keeps the larger sample instead of the last row; a row
  // without ids is filed exactly as before.
  const actIdx = {}, actById = {};
  for (const r of actRows) {
    const id = idOf(r);
    if (id && !actById[id]) actById[id] = r;
    if (hasIdMark(r.player_name)) continue;
    const nk = normName(r.player_name), prev = actIdx[nk];
    if (prev && idOf(prev) && id && idOf(prev) !== id) {
      if ((r.sample_size || 0) > (prev.sample_size || 0)) actIdx[nk] = r;
      continue;
    }
    actIdx[nk] = r;
  }

  const W_PROJ = (wProj != null) ? wProj : 0.65;
  const W_ACT = (wAct != null) ? wAct : 0.35;
  // Bullpen-specific blend weights (Path B, 2026-07-07). Distinct from the
  // global W_PROJ/W_ACT so the SP and batter paths stay on 0.45/0.55 while
  // the bullpen path tilts to actuals-heavy (default 0.25/0.75). Rationale:
  // RP actuals over the sample threshold are a stronger signal than the
  // corresponding SP actuals since Steamer's RP projections regress hard
  // to league-mean. Null → fall back to the global W_PROJ/W_ACT so legacy
  // callers and untouched settings stay byte-identical.
  const BP_W_PROJ = (bullpenWProj != null) ? bullpenWProj : W_PROJ;
  const BP_W_ACT  = (bullpenWAct  != null) ? bullpenWAct  : W_ACT;
  // Gate actuals at minBF — matches the gate in services/model.js blendWoba
  // (used for SPs and bulk pitchers). Below threshold, actuals don't have
  // enough signal to override projection. Defaults to 100 inline so
  // standalone callers (scripts/) that don't thread minBF still get the
  // same behavior as getPitcherWoba's default.
  const minSample = (minBF != null) ? minBF : 100;
  const pitchers = bullpenProjUnique.map(proj => {
    const pName = normName(stripIdMark(proj.player_name).replace(/ [A-Z]+$/, ''));
    // The pitcher's own actuals: by id when the projection row has one; a
    // name match is used only when it cannot be a different player (#473).
    const _pid = idOf(proj);
    let actMatch = _pid ? (actById[_pid] || null) : null;
    if (!actMatch) {
      const byName = fuzzyLookup(actIdx, pName, teamAbbr);
      actMatch = (byName && _pid && idOf(byName) && idOf(byName) !== _pid) ? null : byName;
    }
    const useAct = actMatch && actMatch.woba && actMatch.sample_size >= minSample;
    // PARK-NEUTRALIZE THE ACTUALS TERM, exactly as getBatterWoba and
    // getPitcherWoba do. (2026-08-31)
    //
    // Actuals only: the Steamer projection is already park-neutral by
    // construction, so dividing it too is the double-count the 2026-07-02
    // audit found and the actuals-only fix removed.
    //
    // The factor arrives as a RESOLVER passed in by the caller rather than
    // being looked up here. db/schema.js cannot require
    // services/park-factors-woba -- that module requires db/schema for the
    // park_factors table, so the dependency would be circular. Handing in a
    // function keeps the direction one-way AND reuses model.js's
    // resolveNeutralizationFactor verbatim, including its PA/TBF stint
    // weighting for traded relievers, instead of a second copy that could
    // drift.
    //
    // A null resolver, a null factor, or a factor of 1.0 all leave the term
    // untouched, so the un-neutralized path stays byte-identical.
    let actWoba = useAct ? actMatch.woba : null;
    if (useAct && typeof neutralizeFn === 'function') {
      // NON-FATAL, like every other enrichment on this path. The resolver
      // reaches into the stint cache and the park table; if either is
      // unavailable the pool must still price, degrading to the raw
      // actuals rather than taking the game down. A neutralization
      // failure is a worse number, not a missing one.
      let nv = null;
      try { nv = neutralizeFn(pName, actMatch.woba); } catch (e) { nv = null; }
      if (nv != null && isFinite(nv)) actWoba = nv;
    }
    const woba = useAct
      ? BP_W_PROJ * proj.woba + BP_W_ACT * actWoba
      : proj.woba;
    // The PRE-BLEND components travel with the blended value. (2026-08-31)
    //
    // They are all in scope right here and were being discarded, the same
    // way pool size and the exclusion list were before Phase 0. The bullpen
    // REPORT needs them to render its per-pitcher table, and the only
    // reason it had a parallel implementation is that this function kept
    // them to itself. Returning them is what lets the mirror be deleted
    // rather than kept in sync.
    return {
      name: pName, woba, sample: proj.sample_size, fallback: false,
      proj_woba: proj.woba,
      act_woba: actMatch ? actMatch.woba : null,
      act_sample: actMatch ? actMatch.sample_size : null,
      used_act: !!useAct,
      // The raw actuals value before neutralization, so a reader can see
      // what the park adjustment did rather than only its result.
      act_woba_raw: useAct ? actMatch.woba : null,
      act_woba_neutralized: useAct ? actWoba : null,
    };
  });

  // Inject fallback entries for active RPs who have no proj row (injury
  // callups, recent trades, etc). Skip the SP and any fatigued pitchers.
  //
  // THE SURNAME COLLISION SKIP WAS REMOVED HERE TOO. (2026-08-30)
  // It read `if (rLast && representedLast.has(rLast)) continue;` -- i.e.
  // 'someone with this surname is already in the pool, so this must be the
  // same person'. That is the same identity assumption as the filter bug
  // above, and it fails the same way: it would drop a genuinely rostered
  // reliever because an unrelated namesake was already present, silently,
  // with no note() recording it. Now that admission is exact-name, a roster
  // RP who is not already represented genuinely has no projection row and
  // belongs in the fallback list where he is visible as such.
  if (hasRoster) {
    const representedFull = new Set(pitchers.map(p => p.name));
    const representedIds = new Set(bullpenProjUnique.map(p => cleanMlbam(p.mlbam_id)).filter(Boolean));
    for (const r of rosterRows) {
      const rName = normName(r.player_name);
      if (!rName) continue;
      if (representedFull.has(rName)) continue;
      if (cleanMlbam(r.mlb_id) && representedIds.has(cleanMlbam(r.mlb_id))) continue;
      if (starterNorm && rName.includes(starterNorm)) continue;
      if (fatiguedSet.has(rName)) { note(rName, reasonFor(rName)); continue; }
      pitchers.push({ name: rName, woba: unknownWoba, sample: 0, fallback: true,
        proj_woba: null, act_woba: null, act_sample: null, used_act: false,
        act_woba_raw: null, act_woba_neutralized: null });
    }
  }

  if (!pitchers.length) return { woba: null, pitchers: 0, fallbacks: 0, excluded: [...excludedBy.values()] };
  const fallbackList = pitchers.filter(p => p.fallback);
  const projPitchers = pitchers.filter(p => !p.fallback);
  const qualifiedProj = projPitchers.filter(p => p.sample >= 5);
  // Primary pool: qualified proj if enough; otherwise take up to 8 proj rows.
  const primary = qualifiedProj.length >= 3 ? qualifiedProj : projPitchers.slice(0, 8);
  // Always include fallback entries — a rostered callup will throw innings.
  const pool = primary.concat(fallbackList);
  if (!pool.length) return { woba: null, pitchers: 0, fallbacks: 0, excluded: [...excludedBy.values()] };
  // Weighted aggregation across the pool. Each rostered RP (whether
  // established, partial-projection, or fallback callup) contributes to the
  // team's bullpen wOBA average with weight = (1 − start_BF_fraction over
  // the last 60d) when downweightStarters is on; else weight = 1 (byte-
  // identical to legacy equal-weight mean). The 70/30 actuals blend per
  // pitcher is preserved above — that gating happens BEFORE aggregation, so
  // a pitcher with meaningful actuals still blends his projection and
  // actuals into a single per-pitcher value before this pool-level mean.
  // A pitcher who threw 60% of his BF as an opener/bulk (Tanner Gordon,
  // Shane Drohan) contributes 0.40 units to the pool instead of 1.0 —
  // removing his opener-inflated projection from the pure-relief mean.
  const startFracIdx = downweightStarters ? _computeStartFracIndex(gameDate) : null;
  let sumW = 0, sumWoba = 0;
  for (const p of pool) {
    const frac = startFracIdx ? (startFracIdx[p.name] || 0) : 0;
    // Fallback callups (no proj row) also fall through with frac=0 → w=1
    // — they have no start history to downweight against.
    const w = 1 - frac;
    sumW += w;
    sumWoba += w * p.woba;
  }
  // Guard: if every pitcher in the pool is 100% starter (sumW → 0), the
  // downweight collapses the mean. Fall back to equal-weight in that
  // edge case — a bullpen with only failed openers is still a bullpen.
  const woba = sumW > 0.01 ? sumWoba / sumW : pool.reduce((s,p)=>s+p.woba, 0) / pool.length;
  // MEMBERS, with an honest in_pool flag on every candidate.
  //
  // Not just the survivors: the report exists to show WHO is excluded and
  // why, so a shorter list of survivors would remove most of its value.
  // `pitchers` is every candidate (projection-matched plus rostered
  // fallbacks); `pool` is the subset the qualified>=3 / slice(0,8) rule
  // actually averages. A candidate outside the pool is a real state the
  // report has never been able to show, because it did not know the rule.
  const inPool = new Set(pool.map(p => p.name));
  const members = pitchers.map(p => Object.assign({}, p, { in_pool: inPool.has(p.name) }));
  return { woba: parseFloat(woba.toFixed(4)), pitchers: pool.length, fallbacks: fallbackList.length,
           members, excluded: [...excludedBy.values()] };
};

q.getBullpenWobaBlended = (teamAbbr, starterName, lineup, bpStrongWtR, bpWeakWtR, bpStrongWtL, bpWeakWtL, wProj, wAct, gameDate, unknownWoba, minBF, downweightStarters, bullpenWProj, bullpenWAct, gameNumber, neutralizeFn) => {
  // Blend the team's bullpen-allowed wOBA using per-handedness strong/weak
  // manager-assumption weights. For each batter in the opposing lineup the
  // manager is assumed to deploy `strongWt` share of the better-matched
  // reliever (min wOBA) and `weakWt` share of the worse-matched one, with
  // the R/L split tuned separately because righty vs lefty matchup leverage
  // differs in practice. Fallback (no lineup) averages R and L weights.
  // lineup = [{hand:'R'|'L'|'S'}] — the batting lineup the bullpen will face
  const rhb = q.getBullpenWoba(teamAbbr, starterName, 'rhb', wProj, wAct, gameDate, unknownWoba, minBF, downweightStarters, bullpenWProj, bullpenWAct, gameNumber, neutralizeFn);
  const lhb = q.getBullpenWoba(teamAbbr, starterName, 'lhb', wProj, wAct, gameDate, unknownWoba, minBF, downweightStarters, bullpenWProj, bullpenWAct, gameNumber, neutralizeFn);
  const vsRHB = rhb?.woba || null;
  const vsLHB = lhb?.woba || null;
  // Pool metrics travel WITH the wOBA, so a caller cannot use the number
  // without being able to see how many arms produced it. The rhb and lhb
  // passes filter the same roster, so their exclusion lists agree; merged
  // by name rather than concatenated so a pitcher is never counted twice.
  const exMap = new Map();
  for (const side of [rhb, lhb]) {
    for (const e of (side && side.excluded) || []) {
      if (!exMap.has(e.name)) exMap.set(e.name, { name: e.name, reasons: [...e.reasons] });
      else { const t = exMap.get(e.name); for (const r of e.reasons) if (!t.reasons.includes(r)) t.reasons.push(r); }
    }
  }
  // Merge the two per-hand member lists into one row per pitcher, so the
  // report renders a single table rather than two. A pitcher can be in the
  // pool for one hand and not the other (the qualified>=3 rule is applied
  // per hand), so in_pool is kept per hand AND as an OR -- hiding that
  // distinction would be a new mirror of exactly the kind being deleted.
  const memberBy = new Map();
  const takeSide = (side, key) => {
    for (const m of (side && side.members) || []) {
      if (!memberBy.has(m.name)) memberBy.set(m.name, { name: m.name, fallback: m.fallback });
      const t = memberBy.get(m.name);
      t[key] = {
        blended: m.woba, proj: m.proj_woba, act: m.act_woba, act_sample: m.act_sample,
        used_act: m.used_act, act_raw: m.act_woba_raw, act_neutralized: m.act_woba_neutralized,
        in_pool: m.in_pool,
      };
    }
  };
  takeSide(rhb, 'vs_rhb');
  takeSide(lhb, 'vs_lhb');
  for (const t of memberBy.values()) {
    t.in_pool = !!((t.vs_rhb && t.vs_rhb.in_pool) || (t.vs_lhb && t.vs_lhb.in_pool));
  }

  const meta = {
    pitchers: Math.max((rhb && rhb.pitchers) || 0, (lhb && lhb.pitchers) || 0),
    fallbacks: Math.max((rhb && rhb.fallbacks) || 0, (lhb && lhb.fallbacks) || 0),
    excluded: [...exMap.values()],
    members: [...memberBy.values()],
  };
  // Even with no usable wOBA the caller needs the exclusions -- a pool
  // emptied BY exclusions must not look the same as a team with no data.
  if (!vsRHB && !vsLHB) return Object.assign({ woba: null, vsRHB: null, vsLHB: null, source: 'empty' }, meta);
  // Defaults mirror the seed values so standalone callers (scripts/) still
  // produce sane results if they forget to pass weights.
  const sR = (bpStrongWtR != null) ? bpStrongWtR : 0.55;
  const wR = (bpWeakWtR   != null) ? bpWeakWtR   : 0.45;
  const sL = (bpStrongWtL != null) ? bpStrongWtL : 0.35;
  const wL = (bpWeakWtL   != null) ? bpWeakWtL   : 0.65;
  if (vsRHB && vsLHB && lineup && lineup.length > 0) {
    const strongWoba = Math.min(vsRHB, vsLHB);
    const weakWoba   = Math.max(vsRHB, vsLHB);
    let sum = 0;
    for (const b of lineup) {
      let sW, wW;
      if (b.hand === 'R')      { sW = sR;            wW = wR;            }
      else if (b.hand === 'L') { sW = sL;            wW = wL;            }
      else                     { sW = (sR + sL) / 2; wW = (wR + wL) / 2; }
      sum += sW * strongWoba + wW * weakWoba;
    }
    const blended = parseFloat((sum / lineup.length).toFixed(4));
    return Object.assign({ woba: blended, vsRHB, vsLHB, strongWoba, weakWoba, source: 'strong-weak-by-hand' }, meta);
  }
  // No lineup: average the two handedness weight pairs.
  if (vsRHB && vsLHB) {
    const strongWoba = Math.min(vsRHB, vsLHB);
    const weakWoba   = Math.max(vsRHB, vsLHB);
    const avgStrong = (sR + sL) / 2;
    const avgWeak   = (wR + wL) / 2;
    const blended = parseFloat((avgStrong * strongWoba + avgWeak * weakWoba).toFixed(4));
    return Object.assign({ woba: blended, vsRHB, vsLHB, source: 'strong-weak-fallback' }, meta);
  }
  return Object.assign({ woba: vsRHB || vsLHB, vsRHB, vsLHB, source: 'single-side' }, meta);
};

// Add is_active and notes columns if not present
  try { db.prepare("ALTER TABLE bet_signals ADD COLUMN is_active INTEGER NOT NULL DEFAULT 1").run(); } catch(e) {}
  try { db.prepare("ALTER TABLE bet_signals ADD COLUMN notes TEXT").run(); } catch(e) {}
  // (edge_suspect column migration lives near the insertSignal prepared
  // statement above so it runs BEFORE prepare() sees @edge_suspect.)

// ============================================================
// feat/continuous-edge-score migrations
// ============================================================
// 1. Drop NOT NULL on bet_signals.signal_label so post-cutover
//    continuous-edge rows can be inserted with label=NULL. SQLite
//    has no ALTER COLUMN; the standard procedure is to recreate
//    the table with the desired schema and copy rows over. Guarded
//    by sqlite_master inspection so subsequent boots are a no-op.
// 2. DELETE the six legacy tier-threshold rows from app_settings.
//    Idempotent — re-running just produces a 0-row delete.
// 3. INSERT OR IGNORE the five new continuous-edge settings. Also
//    idempotent.
(function migrateContinuousEdge() {
  try {
    const tblRow = db.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='bet_signals'"
    ).get();
    if (tblRow && /signal_label\s+TEXT\s+NOT\s+NULL/i.test(tblRow.sql)) {
      console.log('[migrate:continuous-edge] dropping NOT NULL on bet_signals.signal_label');
      const cols = db.prepare("PRAGMA table_info('bet_signals')").all();
      // Build a faithful CREATE TABLE from the live shape, stripping
      // NOT NULL only on signal_label. Preserve PK / AUTOINCREMENT /
      // type / default on every other column so the row data round-trips
      // unchanged.
      const colSpecs = cols.map(c => {
        let spec = '"' + c.name + '"';
        if (c.type) spec += ' ' + c.type;
        if (c.pk === 1) spec += ' PRIMARY KEY AUTOINCREMENT';
        if (c.notnull === 1 && c.name !== 'signal_label' && c.pk !== 1) spec += ' NOT NULL';
        if (c.dflt_value !== null) {
          // SQLite requires function-call defaults like datetime('now')
          // to be parenthesized; literals like 0 or 'v1' don't strictly
          // need parens but tolerate them. Always wrap to keep it safe.
          const raw = String(c.dflt_value);
          const wrapped = raw.includes('(') ? '(' + raw + ')' : raw;
          spec += ' DEFAULT ' + wrapped;
        }
        return spec;
      });
      const ddl = 'CREATE TABLE bet_signals_new ('
        + colSpecs.join(', ')
        + ', FOREIGN KEY (game_log_id) REFERENCES game_log(id))';
      const colList = cols.map(c => '"' + c.name + '"').join(', ');
      // PRAGMA foreign_keys must be toggled OUTSIDE the transaction
      // per SQLite docs. Inside the tx: create + copy + drop + rename.
      db.exec('PRAGMA foreign_keys = OFF');
      const tx = db.transaction(() => {
        db.exec(ddl);
        db.exec('INSERT INTO bet_signals_new (' + colList + ') SELECT ' + colList + ' FROM bet_signals');
        db.exec('DROP TABLE bet_signals');
        db.exec('ALTER TABLE bet_signals_new RENAME TO bet_signals');
        db.exec('CREATE INDEX IF NOT EXISTS idx_signals_date ON bet_signals(game_date)');
        db.exec('CREATE INDEX IF NOT EXISTS idx_signals_category ON bet_signals(category)');
      });
      tx();
      db.exec('PRAGMA foreign_keys = ON');
      console.log('[migrate:continuous-edge] bet_signals.signal_label NOT NULL dropped');
    }
  } catch (e) {
    console.error('[migrate:continuous-edge] table recreate FAILED:', e.message);
    // Re-enable FKs even on failure so we don't leave the DB in a
    // weakened state.
    try { db.exec('PRAGMA foreign_keys = ON'); } catch (_) {}
    throw e;
  }

  // app_settings cleanup. Idempotent on both directions: DELETE of a
  // non-existent key is a no-op; INSERT OR IGNORE of an existing key
  // is a no-op.
  db.exec(
    "DELETE FROM app_settings WHERE key IN ('ml_lean_edge','ml_value_edge','ml_3star_edge','tot_lean_edge','tot_value_edge','tot_3star_edge'); " +
    "INSERT OR IGNORE INTO app_settings VALUES ('signal_emit_floor_pp', '0.01'); " +
    "INSERT OR IGNORE INTO app_settings VALUES ('ui_highlight_ml_fav_min_pp', '0.02'); " +
    "INSERT OR IGNORE INTO app_settings VALUES ('ui_highlight_ml_dog_min_pp', '0.045'); " +
    "INSERT OR IGNORE INTO app_settings VALUES ('ui_highlight_tot_under_min_pp', '0.07'); " +
    "INSERT OR IGNORE INTO app_settings VALUES ('ui_highlight_tot_overs_enabled', 'false');"
  );
})();

const _insertAuditStmt = db.prepare(
  "INSERT INTO bet_signal_audit (signal_id, game_date, game_id, signal_type, signal_side, action, bet_line, closing_line, clv, source, detail) " +
  "VALUES (@signal_id, @game_date, @game_id, @signal_type, @signal_side, @action, @bet_line, @closing_line, @clv, @source, @detail)"
);
q.insertBetSignalAudit = (row) => {
  _insertAuditStmt.run({
    signal_id: row.signal_id != null ? row.signal_id : null,
    game_date: row.game_date || null,
    game_id: row.game_id || null,
    signal_type: row.signal_type || null,
    signal_side: row.signal_side || null,
    action: row.action || null,
    bet_line: row.bet_line != null ? row.bet_line : null,
    closing_line: row.closing_line != null ? row.closing_line : null,
    clv: row.clv != null ? row.clv : null,
    source: row.source || null,
    detail: row.detail || null,
  });
};

module.exports = { db, q, DB_PATH };
