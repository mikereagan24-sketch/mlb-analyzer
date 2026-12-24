#!/usr/bin/env node
'use strict';
/**
 * Historical CLV correction (#525, 2026-10-27): POST /api/admin/clv-repair,
 * services/clv-repair.js, bet_signals.closing_quality, and the CLV figures'
 * verified-only default. On a throwaway database seeded with the 641 listed
 * logged bets at production's current values, plus decoys.
 *
 *   a. diff writes nothing; apply writes exactly closing_line, closing_price,
 *      clv and closing_quality on exactly the listed ids, one audit row each; a
 *      second apply writes nothing; a row that changed is skipped, not written.
 *   b. closing_quality is set by the route (verified / unverified per the
 *      list) and by new locks (real lockGameOdds): 'verified' when the row's
 *      last odds write came before first pitch, 'unverified' when after or
 *      unknown, 'unverified' with no close when withheld; the ML backfill marks
 *      its assumed closes 'unverified'; a hand-entered close is unclassified.
 *   c. the CLV tab's stats (buildClvStats) and the logged-bet CLV block
 *      (buildLoggedBetClv) count verified closes only by default; the toggle
 *      includes the rest; the excluded count is right; the page sends the
 *      toggle and states the basis.
 *   d. outcome, pnl, bet_line, bet_price and every lock untouched; no grading,
 *      model or signal code reached (spied); X-Admin-Token required; mounted
 *      before routes/api.js and its POST /upload/:key? catch-all.
 *
 *   node scripts/test-clv-repair.js
 */
const path = require('path');
const fs = require('fs');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const R = path.join(__dirname, '..');
const TMP_DB = path.join(os.tmpdir(), '__clv_repair_' + process.pid + '.db');
process.env.MLB_DB_PATH = TMP_DB;                                // NEVER data/mlb.db: set before db/schema can load
const TOKEN = 'test-token-' + crypto.randomBytes(8).toString('hex');
process.env.DB_DOWNLOAD_TOKEN = TOKEN;
const read = (p) => fs.readFileSync(path.join(R, p), 'utf8');

let failures = 0;
function ok(label, cond, detail) {
  if (!cond) failures++;
  console.log('  ' + (cond ? 'PASS' : 'FAIL') + '  ' + label + (detail != null ? '   ' + detail : ''));
}

// No network: nothing here should need it.
let net = 0;
const block = () => { net++; throw new Error('network blocked in test'); };
globalThis.fetch = async () => block();
for (const m of ['https']) { const mod = require(m); mod.request = block; mod.get = block; }

const repair = require(path.join(R, 'services/clv-repair'));
const FIXES = repair.FIXES;
const IDS = FIXES.map(f => f.id);
const same = (a, b) => (a == null && b == null) || (a != null && b != null && Number(a) === Number(b));
const valuesChange = (f) => ['closing_line', 'closing_price', 'clv'].some(k => !same(f.expected[k], f.target[k]));

// ---------------------------------------------------------------- the throwaway database
const schema = require(path.join(R, 'db/schema'));
const base = schema.db;
const glIdOf = {};
const insGl = base.prepare(`INSERT INTO game_log (game_date, game_id, away_team, home_team, game_status, market_away_ml, market_home_ml,
  market_total, over_price, under_price, odds_quality_at, scheduled_start_utc, game_time, first_pitch_utc, odds_locked_at)
  VALUES (@d, @g, @a, @h, @st, @aml, @hml, @tot, @op, @up, @q, @start, @gt, @fp, @lk)`);
const insSig = base.prepare(`INSERT INTO bet_signals (id, game_log_id, game_date, game_id, signal_type, signal_side, category, market_line, model_line,
  edge_pct, outcome, pnl, bet_line, bet_price, bet_locked_at, closing_line, closing_price, clv, is_active, cohort, created_at)
  VALUES (@id, @gl, @d, @g, @type, @side, 'x', @mkt, 0, 0.03, @outcome, @pnl, @bl, @bp, '2026-04-01 12:00:00', @close, @cp, @clv, 1, 'v7', '2026-04-01 11:00:00')`);
function gl(d, g, o) {
  const k = d + '|' + g;
  if (glIdOf[k]) return glIdOf[k];
  const [aw, hm] = g.replace(/-g\d$/, '').split('-');
  insGl.run(Object.assign({ d, g, a: aw.toUpperCase(), h: hm.toUpperCase(), st: 'Final', aml: 110, hml: -130, tot: 8.5, op: -110, up: -110,
    q: d + ' 15:00:00', start: d + 'T23:00:00Z', gt: '7:00 PM ET', fp: null, lk: d + ' 22:50:00' }, o || {}));
  return (glIdOf[k] = base.prepare('SELECT id FROM game_log WHERE game_date = ? AND game_id = ?').get(d, g).id);
}
// The 641 listed bets, as production holds them now (expected values), graded.
for (const f of FIXES) {
  insSig.run({ id: f.id, gl: gl(f.game_date, f.game_id), d: f.game_date, g: f.game_id, type: f.signal_type, side: f.signal_side,
    mkt: f.check.bet_line, outcome: 'win', pnl: 100, bl: f.check.bet_line, bp: f.check.bet_price,
    close: f.expected.closing_line, cp: f.expected.closing_price, clv: f.expected.clv });
}
// Decoys: a logged ML bet not on the list (close + clv, unclassified), an unlogged signal, a logged Total not on the list.
insSig.run({ id: 990001, gl: gl('2026-08-30', 'sea-tor'), d: '2026-08-30', g: 'sea-tor', type: 'ML', side: 'home', mkt: 105, outcome: 'win', pnl: 100, bl: 105, bp: null, close: 101, cp: null, clv: 1.0 });
insSig.run({ id: 990002, gl: gl('2026-08-30', 'zzz-yyy'), d: '2026-08-30', g: 'zzz-yyy', type: 'ML', side: 'away', mkt: -125, outcome: 'loss', pnl: 0, bl: null, bp: null, close: -143, cp: null, clv: null });
insSig.run({ id: 990003, gl: gl('2026-09-23', 'tor-bal'), d: '2026-09-23', g: 'tor-bal', type: 'Total', side: 'under', mkt: 7.5, outcome: 'win', pnl: 100, bl: 7.5, bp: -110, close: 7.5, cp: -112, clv: 0.5 });
base.pragma('journal_mode = DELETE');                              // a WAL-mode image cannot be opened from memory
const SNAP = base.serialize();
const Sqlite = require(path.join(R, 'node_modules/better-sqlite3'));
const fresh = () => new Sqlite(SNAP);
const hashOf = (db, sql) => crypto.createHash('sha256').update(JSON.stringify(db.prepare(sql).all())).digest('hex');
const sigCols = base.prepare('PRAGMA table_info(bet_signals)').all().map(c => c.name);
const LISTED = new Set(IDS);
// bet_signals with the four written columns of every listed id blanked out: must not move.
const outsideHash = (db) => crypto.createHash('sha256').update(JSON.stringify(db.prepare('SELECT * FROM bet_signals ORDER BY id').all()
  .map(r => sigCols.map(c => (LISTED.has(r.id) && repair.WRITE_COLS.includes(c)) ? '<listed>' : r[c])))).digest('hex');
const sig = (db, id) => db.prepare('SELECT * FROM bet_signals WHERE id = ?').get(id);

const N_VALUES = FIXES.filter(valuesChange).length;
const N_UNVERIFIED = FIXES.filter(f => f.target.closing_quality === 'unverified').length;

(async () => {
  // ---------------------------------------------------------------- a
  console.log('a. diff writes nothing; apply writes exactly the listed columns on the listed ids; a second apply writes nothing; a changed row is skipped');
  {
    ok('the list: 641 logged bets, 70 with corrected values, 124 unverified, 447 verified as they stand',
      FIXES.length === 641 && N_VALUES === 70 && N_UNVERIFIED === 124 && FIXES.length - N_VALUES - N_UNVERIFIED === 447
      && new Set(IDS).size === IDS.length, JSON.stringify({ n: FIXES.length, values: N_VALUES, unverified: N_UNVERIFIED }));
    ok('no listed close is corrected AND unverified (a corrected close is verified)', FIXES.filter(valuesChange).every(f => f.target.closing_quality === 'verified'));
    ok('an unverified close keeps its values', FIXES.filter(f => f.target.closing_quality === 'unverified').every(f => !valuesChange(f)));
    const t = (id) => FIXES.find(f => f.id === id).target;
    ok('the measured corrections: 150835 sea-tor 200 -> -143 (CLV 4.9); 144853 tb-det 268 -> -122 (1.3); 17709 tor-tb 223 -> 127 (2.0)',
      t(150835).closing_line === -143 && t(150835).clv === 4.9 && t(144853).closing_line === -122 && t(144853).clv === 1.3 && t(17709).closing_line === 127 && t(17709).clv === 2);
    ok('9/23 tor-bal Total 181233: 6.5 @ 99 -> 7.5 @ 108 (CLV -1.7), from the capture; 5/31 atl-cin 31686: 203 -> 106 (0.7)',
      t(181233).closing_line === 7.5 && t(181233).closing_price === 108 && t(181233).clv === -1.7 && /capture 2026-09-23 08:01:05 PT/.test(FIXES.find(f => f.id === 181233).per)
      && t(31686).closing_line === 106 && t(31686).clv === 0.7);
    ok('unverified: April backfills (5615), April unaudited (7137), the postponed 26810, fabricated total closes (5639)',
      ['unverified', 'unverified', 'unverified', 'unverified'].join() === [5615, 7137, 26810, 5639].map(id => t(id).closing_quality).join()
      && /postponed/.test(FIXES.find(f => f.id === 26810).per));
    ok('stale-start early locks (#528): 187357 (189 min early) unverified with values kept; 187721 (18 min early) verified',
      t(187357).closing_quality === 'unverified' && t(187357).closing_line === -116 && t(187357).clv === 2.2
      && /189 minutes early/.test(FIXES.find(f => f.id === 187357).per) && t(187721).closing_quality === 'verified');

    const db = fresh();
    const h0 = hashOf(db, 'SELECT * FROM bet_signals ORDER BY id'), a0 = hashOf(db, 'SELECT * FROM bet_signal_audit ORDER BY id');
    const tc0 = db.prepare('SELECT total_changes() c').get().c;
    const d = repair.run({}, { db });
    ok('diff (default mode): 641 would write, 0 skip, counts by kind', d.mode === 'diff' && d.ids === 641 && d.would_write === 641 && d.would_skip === 0
      && d.list.values_change === 70 && d.list.verified_only === 447 && d.list.unverified_only === 124, JSON.stringify({ w: d.would_write, s: d.would_skip, l: d.list }));
    ok('each item carries current, expected and target values, class and basis', d.items.every(i => i.current && i.expected && i.target && i.class && i.per && i.action === 'write'));
    ok('diff wrote nothing', db.prepare('SELECT total_changes() c').get().c === tc0
      && hashOf(db, 'SELECT * FROM bet_signals ORDER BY id') === h0 && hashOf(db, 'SELECT * FROM bet_signal_audit ORDER BY id') === a0);
    ok('an unknown mode is refused', /mode must be/.test(repair.run({ mode: 'grade' }, { db }).error || ''));

    const out0 = outsideHash(db), gl0 = hashOf(db, 'SELECT * FROM game_log ORDER BY id'), aud0 = db.prepare('SELECT MAX(id) m FROM bet_signal_audit').get().m || 0;
    const before = new Map(IDS.map(id => [id, sig(db, id)]));
    const a1 = repair.run({ mode: 'apply' }, { db });
    ok('apply: 641 written, 0 skipped', a1.written === 641 && a1.skipped === 0, JSON.stringify({ w: a1.written, s: a1.skipped, sk: a1.skipped_items.slice(0, 3) }));
    const bad = FIXES.filter(f => { const r = sig(db, f.id); return !repair.WRITE_COLS.every(k => k === 'closing_quality' ? r[k] === f.target[k] : same(r[k], f.target[k])); });
    ok('every listed id holds its target closing_line, closing_price, clv and closing_quality', bad.length === 0, bad.slice(0, 5).map(f => f.id).join(','));
    ok('outcome, pnl, bet_line, bet_price untouched on all 641 (no grading)', IDS.every(id => { const b = before.get(id), r = sig(db, id);
      return r.outcome === b.outcome && r.pnl === b.pnl && same(r.bet_line, b.bet_line) && same(r.bet_price, b.bet_price); }));
    ok('bet_signals outside the 4 written columns of the 641 is byte-identical (every other column, the decoys)', outsideHash(db) === out0);
    ok('game_log (odds_locked_at, prices) is byte-identical', hashOf(db, 'SELECT * FROM game_log ORDER BY id') === gl0);
    const aud = db.prepare('SELECT * FROM bet_signal_audit WHERE id > ? ORDER BY id').all(aud0);
    const d150835 = aud.find(r => r.signal_id === 150835);
    ok('one audit row per changed bet: action clv_repair, source admin_clv_repair, before/after and basis in detail',
      aud.length === 641 && aud.every(r => r.action === 'clv_repair' && r.source === 'admin_clv_repair')
      && new Set(aud.map(r => r.signal_id)).size === 641 && d150835 && d150835.closing_line === -143 && d150835.clv === 4.9
      && JSON.parse(d150835.detail).before.closing_line === 200 && JSON.parse(d150835.detail).after.closing_quality === 'verified'
      && /stored_row 2026-08-30 15:45:54 UTC/.test(JSON.parse(d150835.detail).per));
    ok('the decoys are untouched (unlisted logged bet keeps its unclassified close)', sig(db, 990001).closing_quality === null && sig(db, 990001).closing_line === 101
      && sig(db, 990003).closing_line === 7.5 && sig(db, 990003).closing_quality === null);
    const snapAfter = hashOf(db, 'SELECT * FROM bet_signals ORDER BY id'), audN = db.prepare('SELECT COUNT(*) n FROM bet_signal_audit').get().n;
    const a2 = repair.run({ mode: 'apply' }, { db });
    ok('a second apply writes nothing (641 skipped as already repaired, no audit rows)', a2.written === 0 && a2.skipped === 641
      && a2.skipped_items.every(s => /already repaired/.test(s.reason)) && hashOf(db, 'SELECT * FROM bet_signals ORDER BY id') === snapAfter
      && db.prepare('SELECT COUNT(*) n FROM bet_signal_audit').get().n === audN);
    ok('diff after apply: 0 would write', repair.run({}, { db }).would_write === 0);

    // A row that changed since the list was built is skipped, never overwritten.
    const db2 = fresh();
    db2.prepare('UPDATE bet_signals SET closing_line = -150, clv = 5.5 WHERE id = 150835').run();          // a close rewritten since
    db2.prepare("UPDATE bet_signals SET closing_quality = 'verified' WHERE id = 5615").run();             // already classified another way
    db2.prepare('UPDATE bet_signals SET bet_line = -120 WHERE id = 144853').run();                         // the bet itself changed
    db2.prepare("UPDATE bet_signals SET game_id = 'zzz-yyy' WHERE id = 17709").run();                     // not the expected bet
    db2.prepare('UPDATE bet_signals SET clv = 0.3 WHERE id = 7137').run();                                 // an unverified row's clv moved
    db2.prepare('DELETE FROM bet_signals WHERE id = 31686').run();                                         // gone
    const TAMPERED = [150835, 5615, 144853, 17709, 7137, 31686];
    const tb = new Map(TAMPERED.map(id => [id, sig(db2, id)]));
    const a3 = repair.run({ mode: 'apply' }, { db: db2 });
    ok('apply: 635 written, the 6 changed rows skipped and reported', a3.written === 635 && a3.skipped === 6
      && JSON.stringify(a3.skipped_items.map(s => s.id).sort((x, y) => x - y)) === JSON.stringify([...TAMPERED].sort((x, y) => x - y)), JSON.stringify(a3.skipped_items));
    ok('each skipped row is exactly as it was', TAMPERED.every(id => JSON.stringify(sig(db2, id)) === JSON.stringify(tb.get(id))));
    const rs = (id) => (a3.skipped_items.find(s => s.id === id) || {}).reason || '';
    ok('the reasons name what differs', /closing_line=-150 \(expected 200\)/.test(rs(150835)) && /closing_quality=verified \(expected null\)/.test(rs(5615))
      && /the bet changed: bet_line=-120/.test(rs(144853)) && /not the expected bet/.test(rs(17709)) && /clv=0.3 \(expected/.test(rs(7137)) && /no bet_signals row/.test(rs(31686)),
      JSON.stringify(TAMPERED.map(rs)));
  }

  // ---------------------------------------------------------------- b (real lockGameOdds and backfill, on the schema db)
  console.log('\nb. closing_quality from the route and from new locks');
  {
    const jobs = require(path.join(R, 'services/jobs'));
    const D = '2026-03-20';                                   // past (the locks below run after these starts), outside the stats window
    const mk = (g, o) => gl(D, g, Object.assign({ st: 'Scheduled', lk: null, aml: 120, hml: -140, tot: 7.5, op: -105, up: -115 }, o));
    const glPre = mk('aaa-bbb', { q: D + ' 22:30:00', start: D + 'T23:00:00Z', gt: '7:00 PM ET' });                         // last write before start
    const glPost = mk('ccc-ddd', { q: D + ' 23:20:00', start: D + 'T23:00:00Z', gt: '7:00 PM ET', fp: D + 'T23:05:00.000Z' }); // after first pitch
    const glWh = mk('eee-fff', { q: D + ' 23:20:00', start: D + 'T23:00:00Z', gt: '7:00 PM ET', fp: D + 'T23:05:00.000Z' });
    const glUnk = mk('ggg-hhh', { q: null });                                                                                   // no odds write stamp
    const glMoved = mk('iii-jjj', { q: D + ' 23:30:00', start: D + 'T23:00:00Z', gt: '8:00 PM ET' });                         // stored times disagree: the later decides
    const add = (id, glId, g, type, side, extra) => insSig.run(Object.assign({ id, gl: glId, d: D, g, type, side, mkt: type === 'ML' ? 120 : 7.5,
      outcome: 'pending', pnl: 0, bl: type === 'ML' ? 125 : 7.5, bp: type === 'ML' ? null : -110, close: null, cp: null, clv: null }, extra || {}));
    add(991001, glPre, 'aaa-bbb', 'ML', 'away'); add(991002, glPre, 'aaa-bbb', 'Total', 'over');
    add(991003, glPost, 'ccc-ddd', 'ML', 'away');
    add(991004, glWh, 'eee-fff', 'ML', 'away', { outcome: 'win', pnl: 100 });
    add(991005, glUnk, 'ggg-hhh', 'ML', 'away');
    add(991006, glMoved, 'iii-jjj', 'ML', 'away');
    const DF = '2099-10-28';                                  // a lock before the start: no stamp needed
    const glFut = gl(DF, 'kkk-lll', { st: 'Scheduled', lk: null, aml: 120, hml: -140, q: null, start: DF + 'T23:00:00Z', gt: '7:00 PM ET' });
    insSig.run({ id: 991008, gl: glFut, d: DF, g: 'kkk-lll', type: 'ML', side: 'away', mkt: 120, outcome: 'pending', pnl: 0, bl: 125, bp: null, close: null, cp: null, clv: null });
    jobs.lockGameOdds(D, 'aaa-bbb', 'test', 'test lock');
    jobs.lockGameOdds(D, 'ccc-ddd', 'test', 'test lock');
    jobs.lockGameOdds(D, 'eee-fff', 'test', 'test lock', { withholdCloses: 'written after first pitch' });
    jobs.lockGameOdds(D, 'ggg-hhh', 'test', 'test lock');
    jobs.lockGameOdds(D, 'iii-jjj', 'test', 'test lock');
    jobs.lockGameOdds(DF, 'kkk-lll', 'test', 'test lock');
    const s = (id) => sig(base, id);
    ok('a lock from a row written before first pitch: close set, closing_quality verified (ML and Total)',
      s(991001).closing_line === 120 && s(991001).closing_quality === 'verified' && s(991002).closing_line === 7.5 && s(991002).closing_price === -105
      && s(991002).closing_quality === 'verified', JSON.stringify([s(991001).closing_line, s(991001).closing_quality, s(991002).closing_quality]));
    ok('a lock from a row written after first pitch: close set as before, closing_quality unverified', s(991003).closing_line === 120 && s(991003).closing_quality === 'unverified');
    ok('a withheld close: no close, closing_quality unverified, the withheld audit row', s(991004).closing_line === null && s(991004).closing_quality === 'unverified'
      && base.prepare("SELECT COUNT(*) n FROM bet_signal_audit WHERE signal_id = 991004 AND action = 'withheld_closing_line'").get().n === 1);
    ok('no odds-write stamp and locked after the start: nothing confirms it, closing_quality unverified', s(991005).closing_line === 120 && s(991005).closing_quality === 'unverified');
    ok('no odds-write stamp but locked before the start: every price was written before now, verified', s(991008).closing_line === 120 && s(991008).closing_quality === 'verified');
    ok('stored times disagree (7 PM vs 8 PM ET), write at 7:30 PM: before the later start, verified', s(991006).closing_quality === 'verified');
    // The ML backfill: an assumed close is unverified; the withheld one stays empty.
    add(991007, glPre, 'aaa-bbb', 'ML', 'home', { outcome: 'loss', pnl: -100, mkt: -140, bl: -135 });
    base.prepare('UPDATE bet_signals SET closing_line = NULL WHERE id = 991007').run();
    jobs.backfillMlClosingLines();
    ok('the ML backfill: close = market_line, closing_quality unverified', s(991007).closing_line === -140 && s(991007).closing_quality === 'unverified');
    ok('the ML backfill leaves the withheld close empty (still unverified)', s(991004).closing_line === null && s(991004).closing_quality === 'unverified');
    const api = read('routes/api.js');
    ok('a hand-entered close (POST /signals/:id/closing-line, /signals/closing-lines) is unclassified (closing_quality NULL)',
      /SET closing_line=\?, closing_price=COALESCE\(\?, closing_price\), clv=\?, closing_quality=NULL WHERE id=\?/.test(api)
      && /SET closing_line=\?, closing_price=\?, clv=\?, closing_quality=NULL WHERE id=\?/.test(api));
    ok('POST /jobs/fix-signals marks its assumed closes unverified', /closing_line = market_line,\s*\r?\n\s*closing_quality = 'unverified'/.test(api));
    ok('the column exists, added by the migration', base.prepare("SELECT COUNT(*) n FROM pragma_table_info('bet_signals') WHERE name = 'closing_quality'").get().n === 1);
  }

  // ---------------------------------------------------------------- c (on the schema db: buildClvStats reads through it)
  console.log('\nc. the CLV tab and the logged-bet block default to verified closes, the toggle includes the rest, the excluded count is right');
  {
    const { buildClvStats, buildLoggedBetClv } = require(path.join(R, 'services/clv-stats'));
    const W = { from: '2026-04-01', to: '2026-10-27', includeSourceDetection: false };
    const withClv = FIXES.filter(f => f.expected.clv != null).length + 2;            // + the two decoys with clv (990001, 990003)
    const pre = buildClvStats(W);
    ok('before the repair nothing is classified: 0 counted by default, every bet with a close excluded as unclassified',
      pre.overall.n_with_clv === 0 && pre.closing_quality.excluded.total === withClv && pre.closing_quality.excluded.unclassified === withClv
      && pre.closing_quality.basis === 'verified closes only', JSON.stringify(pre.closing_quality));
    const preAll = buildClvStats(Object.assign({ includeUnverified: true }, W));
    ok('with the toggle, every close counts (as the tab did before)', preAll.overall.n_with_clv === withClv && preAll.closing_quality.excluded.total === 0
      && preAll.closing_quality.include_unverified === true);

    const ap = repair.run({ mode: 'apply' }, { db: base });
    ok('apply on the schema db: 641 written', ap.written === 641);
    const exp = (type, q) => { const v = FIXES.filter(f => f.signal_type === type && (!q || f.target.closing_quality === q) && f.target.clv != null).map(f => f.target.clv);
      return { n: v.length, avg: v.reduce((x, y) => x + y, 0) / v.length }; };
    const st = buildClvStats(W);
    const eML = exp('ML', 'verified'), eT = exp('Total', 'verified');
    ok('default: ML counts the verified closes only (' + eML.n + ', avg ' + eML.avg.toFixed(2) + ' pp)',
      st.by_market.ml.n_with_clv === eML.n && Math.abs(st.by_market.ml.avg_clv_pp - eML.avg) < 1e-3, JSON.stringify(st.by_market.ml));
    ok('default: Totals count the verified closes only (' + eT.n + ', avg ' + eT.avg.toFixed(2) + ' pp)',
      st.by_market.total.n_with_clv === eT.n && Math.abs(st.by_market.total.avg_clv_pp - eT.avg) < 1e-3, JSON.stringify(st.by_market.total));
    const nUnv = FIXES.filter(f => f.target.closing_quality === 'unverified' && f.target.clv != null).length;
    ok('the excluded count: ' + nUnv + ' unverified + 2 unclassified decoys', st.closing_quality.excluded.unverified === nUnv
      && st.closing_quality.excluded.unclassified === 2 && st.closing_quality.excluded.total === nUnv + 2
      && st.overall.n_with_clv + st.closing_quality.excluded.total === withClv, JSON.stringify(st.closing_quality));
    const all = buildClvStats(Object.assign({ includeUnverified: true }, W));
    ok('toggle on: every close counts again, nothing excluded, the split still reported', all.overall.n_with_clv === withClv
      && all.closing_quality.excluded.total === 0 && all.closing_quality.by_quality.unverified === nUnv && all.closing_quality.by_quality.unclassified === 2);

    // The backtest tab's logged-bet block, on the rows GET /backtest hands it.
    const rows = base.prepare("SELECT * FROM bet_signals WHERE bet_line IS NOT NULL AND game_date BETWEEN '2026-04-01' AND '2026-10-27'").all();
    const lb = buildLoggedBetClv(rows, { observedIds: new Set() });
    const lbAll = buildLoggedBetClv(rows, { observedIds: new Set(), includeUnverified: true });
    const mlWith = rows.filter(r => r.signal_type === 'ML' && r.clv != null && r.closing_line != null).length;
    ok('logged-bet block: verified ML closes only by default, the rest with the toggle, the excluded count reported',
      lb.overall.n === eML.n && lb.closing_quality.excluded.total === mlWith - eML.n && lbAll.overall.n === mlWith && lbAll.closing_quality.excluded.total === 0,
      JSON.stringify([lb.overall.n, lb.closing_quality.excluded, lbAll.overall.n]));
    ok('logged-bet block: a verified close counts as observed even with a backfill audit trail', lb.by_provenance.backfilled_from_market === null
      && lb.by_provenance.genuine_capture.n === eML.n);

    // The page: sends the toggle, states the basis, marks per-bet closes.
    const html = read('public/index.html');
    ok('CLV tab: an "include unverified closes" toggle that reloads the tab and sends include_unverified=1',
      /id="clv-include-unverified" onchange="loadClvTab\(\)"> include unverified closes/.test(html) && /incEl && incEl\.checked \? '&include_unverified=1' : ''/.test(html));
    ok('logged-bet block: its own toggle, sent to GET /backtest', /id="bt-clv-include-unverified"/.test(html) && /_btClvIncludeUnverified \? '&include_unverified=1' : ''/.test(html));
    const fnSrc = html.slice(html.indexOf('function _clvQualityLine(cq){'), html.indexOf('function renderClvTab(d){'));
    const fns = new Function(fnSrc + '; return { line: _clvQualityLine, tag: _clvQualityTag };')();
    const lineTxt = fns.line(st.closing_quality), lineAll = fns.line(all.closing_quality);
    ok('the tab states the basis and the excluded count, in neutral text', lineTxt.indexOf('Counting verified closes only. ' + (nUnv + 2) + ' bets with a close excluded (' + nUnv + ' unverified, 2 unclassified).') !== -1
      && /color:var\(--text2\)/.test(lineTxt) && !/--red|#e05|err/.test(lineTxt), lineTxt.replace(/<[^>]+>/g, ''));
    ok('with the toggle on it says every close counts', /Counting all closes: \d+ verified, \d+ unverified, 2 unclassified\./.test(lineAll));
    ok('renderClvTab and the logged-bet block both show the line', /\+ _clvQualityLine\(d\.closing_quality\)/.test(html) && /\+ _clvQualityLine\(c\.closing_quality\)/.test(html));
    ok('per-bet CLV: a verified close shows nothing extra, others are marked', fns.tag('verified') === '' && /unverified close/.test(fns.tag('unverified'))
      && /unclassified close/.test(fns.tag(null)) && (html.match(/_clvQualityTag\(s\.closing_quality,true\)/g) || []).length === 2
      && /_clvQualityTag\(sig\.closing_quality\)/.test(html));
    const apiSrc = read('routes/api.js');
    ok('GET /admin/clv-stats and GET /backtest read include_unverified', (apiSrc.match(/req\.query\.include_unverified === '1'/g) || []).length === 2);
  }

  // ---------------------------------------------------------------- d (the route, real jobs.js behind a spy)
  console.log('\nd. outcome and P&L untouched; no grading code; auth; mount order');
  {
    const src = read('services/clv-repair.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const reqs = [...src.matchAll(/require\(\s*['"]([^'"]+)['"]\s*\)/g)].map(m => m[1]);
    ok('the service requires only its data list (no model, grading, odds or signal code can run)', JSON.stringify(reqs) === '["./clv-repair-list"]', reqs.join(','));
    ok('the service names no grading or P&L function and writes no outcome / pnl / bet_line / bet_price / lock column',
      !/calcPnl|gradeBetSignals|calcRunlinePnl|toWin100|clvForSignal|processGameSignals|runModel|lockGameOdds/.test(src)
      && !/SET[^'"]*\b(outcome|pnl|bet_line|bet_price|odds_locked_at|bet_locked_at|is_active)\b\s*=/.test(src)
      && /UPDATE bet_signals SET closing_line = @t_line, closing_price = @t_price, clv = @t_clv, closing_quality = @t_q /.test(src));
    const list = read('services/clv-repair-list.js').replace(/\/\/.*$/gm, '');
    ok('the list module is data only', !/require\(|function|=>/.test(list));
    const jobsPath = require.resolve(path.join(R, 'services/jobs'));
    const realJobs = require(jobsPath);
    const modelPath = require.resolve(path.join(R, 'services/model'));
    const realModel = require(modelPath);
    const touched = new Set(), modelTouched = new Set();
    require.cache[jobsPath].exports = new Proxy(realJobs, { get(t, k) { if (typeof k === 'string') touched.add(k); return t[k]; } });
    require.cache[modelPath].exports = new Proxy(realModel, { get(t, k) { if (typeof k === 'string') modelTouched.add(k); return t[k]; } });
    const router = require(path.join(R, 'routes/clv-repair'));
    const db = fresh();
    router._setDeps({ db });                                               // the queue comes from (the spied) services/jobs.js
    const express = require(path.join(R, 'node_modules/express'));
    const app = express(); app.use('/api', router);
    const server = await new Promise(r => { const s = app.listen(0, '127.0.0.1', () => r(s)); });
    const post = (body, headers) => new Promise((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port: server.address().port, method: 'POST', path: '/api/admin/clv-repair',
        headers: Object.assign({ 'Content-Type': 'application/json' }, headers || {}) }, (res) => {
        let s = ''; res.setEncoding('utf8'); res.on('data', d => { s += d; }); res.on('end', () => { let j = null; try { j = JSON.parse(s); } catch (e) { /* */ } resolve({ code: res.statusCode, body: j }); });
      });
      rq.on('error', reject); rq.end(JSON.stringify(body));
    });
    const before = new Map(IDS.map(id => [id, sig(db, id)]));
    const tc0 = db.prepare('SELECT total_changes() c').get().c;
    const noTok = await post({ mode: 'apply' }), badTok = await post({ mode: 'apply' }, { 'X-Admin-Token': TOKEN + 'x' });
    ok('no token / wrong token -> 401, nothing written', noTok.code === 401 && badTok.code === 401 && db.prepare('SELECT total_changes() c').get().c === tc0);
    ok('an unknown mode -> 400', (await post({ mode: 'grade' }, { 'X-Admin-Token': TOKEN })).code === 400);
    const diff = await post({}, { 'X-Admin-Token': TOKEN });
    ok('diff (the default) through the route: 641 would write, nothing written', diff.code === 200 && diff.body.mode === 'diff' && diff.body.would_write === 641
      && db.prepare('SELECT total_changes() c').get().c === tc0);
    const ap = await post({ mode: 'apply' }, { 'X-Admin-Token': TOKEN });
    const ap2 = await post({ mode: 'apply' }, { 'X-Admin-Token': TOKEN });
    ok('apply through the route: 641 written, then 0', ap.code === 200 && ap.body.written === 641 && ap2.body.written === 0, JSON.stringify([ap.body.written, ap2.body.written]));
    ok('outcome and pnl untouched on every listed bet after the route\'s apply', IDS.every(id => { const b = before.get(id), r = sig(db, id); return r.outcome === b.outcome && r.pnl === b.pnl; }));
    ok('SPY: from services/jobs.js the route took exactly withMemLog (no grader, no model, odds, lock or signal function)',
      JSON.stringify([...touched].filter(k => !['__esModule', 'then', 'default'].includes(k)).sort()) === '["withMemLog"]', [...touched].join(','));
    ok('SPY: nothing in services/model.js (calcPnl, calcRunlinePnl, runModel) was touched', modelTouched.size === 0, [...modelTouched].join(','));
    await new Promise(r => server.close(r));
    require.cache[jobsPath].exports = realJobs;
    require.cache[modelPath].exports = realModel;
    const srv = read('server.js').replace(/\/\/.*$/gm, '');
    const iR = srv.indexOf("app.use('/api', require('./routes/clv-repair'));"), iApi = srv.indexOf("app.use('/api', require('./routes/api'));");
    ok('server.js mounts the router before routes/api.js (and its POST /upload/:key? catch-all)', iR > 0 && iApi > iR);
    ok('routes/api.js still holds the /upload/:key? catch-all this order protects against, and no route on this path',
      /router\.post\('\/upload\/:key\?'/.test(read('routes/api.js')) && !/clv-repair/.test(read('routes/api.js')));
    const routeSrc = read('routes/clv-repair.js').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    ok('the route is admin-gated and names only withMemLog from services/jobs.js',
      /router\.post\('\/admin\/clv-repair', requireAdminToken/.test(routeSrc)
      && JSON.stringify([...new Set([...routeSrc.matchAll(/jobs'\)\.(\w+)/g)].map(m => m[1]))]) === '["withMemLog"]');
  }

  ok('no network attempted', net === 0, String(net));
  try { base.close(); } catch (e) { /* closed */ }
  for (const f of [TMP_DB, TMP_DB + '-wal', TMP_DB + '-shm']) { try { fs.unlinkSync(f); } catch (e) { /* absent */ } }
  ok('the throwaway database was removed (data/mlb.db never opened)', !fs.existsSync(TMP_DB));
  console.log('\n' + (failures ? failures + ' FAILURE(S)' : 'all checks passed'));
  process.exit(failures ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
