'use strict';
// Historical closing-line correction for logged bets (#525, 2026-10-27).
// Used by POST /api/admin/clv-repair (routes/clv-repair.js).
//
// WHAT IS WRONG. Some logged bets' closing lines are not the last pre-start
// price, so their CLV is wrong (CLV measurement, 2026-10-08):
//   - the odds job's second lock site (before #529) wrote closes from odds
//     fetched after first pitch: in-game prices (8/26 tb-det ML +268 against
//     a stored pre-start -122);
//   - the morning ML backfill assumed close = market_line (the line did not
//     move) where a pre-start price survives and says otherwise;
//   - 9/23 tor-bal Total locked from a row written after first pitch;
//   - 5/31 atl-cin ML, a close with no audit, against a surviving pre-start row.
// And nothing tells a trustworthy close from an assumed one, so the CLV tab
// averages both.
//
// THE CORRECTION. A fixed list (services/clv-repair-list.js) covering every
// logged bet with a closing line, built from production's rows on 2026-10-27:
//   - a corrected close: closing_line, closing_price and clv set from the
//     last pre-start price (the stored game_log row when its last odds write
//     came before first pitch, else the last gametime capture before it),
//     closing_quality 'verified';
//   - a close that is already right: closing_quality 'verified' only;
//   - a close nothing can confirm (no surviving pre-start price, or a
//     fabricated total close): closing_quality 'unverified' only, values left.
// The CLV tab then counts only 'verified' closes by default.
//
// MODES
//   diff  (default)  per id: current, expected and target values, and whether
//                    apply would write or skip it. Writes NOTHING.
//   apply            compare-and-set, per row: writes only when the row is the
//                    expected bet (date, game, type, side, bet_line, bet_price)
//                    and still holds EXACTLY the expected closing values and a
//                    NULL closing_quality; otherwise skips it and says why. A
//                    row already at its target is skipped, so a second apply
//                    writes nothing.
//
// WRITES ONLY closing_line, closing_price, clv and closing_quality on the
// listed ids, plus one bet_signal_audit row per changed bet. It NEVER grades
// and never touches outcome, pnl, bet_line, bet_price or any lock. It
// requires nothing; the db is injected.

const LIST = require('./clv-repair-list');

const SOURCE = 'admin_clv_repair';
const ACTION = 'clv_repair';
const WRITE_COLS = ['closing_line', 'closing_price', 'clv', 'closing_quality'];

const CLASS_LABEL = {
  a: 'locked on time from the stored row',
  b: 'locked late, stored row confirmed pre-start',
  'b?': 'locked late, row written after first pitch',
  r: 're-derived from captures',
  c: 'second lock site, fetched odds',
  d: 'backfilled assumption (close = market_line)',
  f: 'close with no audit',
  z: 'fabricated total close (= market_line, clv null)',
};

const FIXES = LIST.map(([id, game_date, game_id, signal_type, signal_side, bet_line, bet_price,
  eLine, ePrice, eClv, tLine, tPrice, tClv, quality, cls, basis]) => ({
  id, game_date, game_id, signal_type, signal_side, cls,
  check: { bet_line, bet_price },
  expected: { closing_line: eLine, closing_price: ePrice, clv: eClv, closing_quality: null },
  target: { closing_line: tLine, closing_price: tPrice, clv: tClv, closing_quality: quality },
  per: CLASS_LABEL[cls] + (basis === 'postponed'
    ? '; postponed 5/24 -> 8/17, the game row now holds the makeup game'
    : basis === 'early-lock'
    ? '; locked 189 minutes early on a stale start (#528), so the close is not the last pre-start price'
    : basis ?'; pre-start price: ' + basis
    : quality === 'unverified' && cls !== 'z' ? '; no surviving pre-start price' : ''),
}));

const same = (a, b) => (a == null && b == null) || (a != null && b != null && Number(a) === Number(b));
const sameVal = (a, b) => (typeof a === 'string' || typeof b === 'string') ? (a == null ? null : a) === (b == null ? null : b) : same(a, b);
const pick = (row, keys) => Object.fromEntries(keys.map(k => [k, row[k] == null ? null : row[k]]));
const valuesChange = (f) => ['closing_line', 'closing_price', 'clv'].some(k => !same(f.expected[k], f.target[k]));

// -> { action: 'write' | 'skip', reason, current }
function classify(db, f) {
  const row = db.prepare('SELECT * FROM bet_signals WHERE id = ?').get(f.id);
  if (!row) return { action: 'skip', reason: 'no bet_signals row with this id', current: null };
  const current = Object.assign({ game_date: row.game_date, game_id: row.game_id, signal_type: row.signal_type, signal_side: row.signal_side },
    pick(row, ['bet_line', 'bet_price'].concat(WRITE_COLS)));
  if (row.game_date !== f.game_date || row.game_id !== f.game_id || row.signal_type !== f.signal_type || row.signal_side !== f.signal_side) {
    return { action: 'skip', reason: 'not the expected bet (' + [row.game_date, row.game_id, row.signal_type, row.signal_side].join(' ') + ')', current };
  }
  const offBet = Object.entries(f.check).filter(([k, v]) => !same(row[k], v)).map(([k, v]) => k + '=' + row[k] + ' (expected ' + v + ')');
  if (offBet.length) return { action: 'skip', reason: 'the bet changed: ' + offBet.join(', '), current };
  if (WRITE_COLS.every(k => sameVal(row[k], f.target[k]))) return { action: 'skip', reason: 'already repaired (holds the target values)', current };
  const off = WRITE_COLS.filter(k => !sameVal(row[k], f.expected[k])).map(k => k + '=' + row[k] + ' (expected ' + f.expected[k] + ')');
  if (off.length) return { action: 'skip', reason: 'current values differ from expected: ' + off.join(', '), current };
  return { action: 'write', reason: null, current };
}

function parseRequest(body) {
  const mode = (body && body.mode) || 'diff';
  if (!['diff', 'apply'].includes(mode)) return { error: 'mode must be diff or apply' };
  return { mode };
}

function counts(fixes) {
  const c = { total: fixes.length, values_change: 0, verified_only: 0, unverified_only: 0 };
  for (const f of fixes) {
    if (valuesChange(f)) c.values_change++;
    else if (f.target.closing_quality === 'verified') c.verified_only++;
    else c.unverified_only++;
  }
  return c;
}

// deps: { db }. Synchronous; the route runs it through the serial job queue.
function run(body, deps) {
  const p = parseRequest(body);
  if (p.error) return { error: p.error };
  const db = deps.db;
  const out = { mode: p.mode, ids: FIXES.length, list: counts(FIXES) };
  if (p.mode === 'diff') {
    const items = FIXES.map(f => Object.assign({ id: f.id, game_date: f.game_date, game_id: f.game_id, signal_type: f.signal_type,
      signal_side: f.signal_side, class: f.cls, per: f.per, expected: f.expected, target: f.target }, classify(db, f)));
    out.would_write = items.filter(i => i.action === 'write').length;
    out.would_skip = items.length - out.would_write;
    out.items = items;
    return out;
  }
  const written = [], skipped = [];
  const ins = db.prepare('INSERT INTO bet_signal_audit (signal_id, game_date, game_id, signal_type, signal_side, action, bet_line, closing_line, clv, source, detail) '
    + 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)');
  const tx = db.transaction(() => {
    for (const f of FIXES) {
      const c = classify(db, f);                                      // re-read inside the transaction
      if (c.action !== 'write') { skipped.push({ id: f.id, game_date: f.game_date, game_id: f.game_id, reason: c.reason }); continue; }
      // Compare-and-set in SQL too: the WHERE repeats the bet and every expected value.
      const r = db.prepare('UPDATE bet_signals SET closing_line = @t_line, closing_price = @t_price, clv = @t_clv, closing_quality = @t_q '
        + 'WHERE id = @id AND game_date = @date AND game_id = @game AND signal_type = @type AND signal_side = @side '
        + 'AND bet_line IS @bet_line AND bet_price IS @bet_price '
        + 'AND closing_line IS @e_line AND closing_price IS @e_price AND clv IS @e_clv AND closing_quality IS NULL').run({
        id: f.id, date: f.game_date, game: f.game_id, type: f.signal_type, side: f.signal_side,
        bet_line: f.check.bet_line, bet_price: f.check.bet_price,
        e_line: f.expected.closing_line, e_price: f.expected.closing_price, e_clv: f.expected.clv,
        t_line: f.target.closing_line, t_price: f.target.closing_price, t_clv: f.target.clv, t_q: f.target.closing_quality,
      });
      if (r.changes !== 1) { skipped.push({ id: f.id, game_date: f.game_date, game_id: f.game_id, reason: 'compare-and-set matched ' + r.changes + ' rows' }); continue; }
      const after = pick(db.prepare('SELECT * FROM bet_signals WHERE id = ?').get(f.id), WRITE_COLS);
      ins.run(f.id, f.game_date, f.game_id, f.signal_type, f.signal_side, ACTION, f.check.bet_line, after.closing_line, after.clv, SOURCE,
        JSON.stringify({ before: pick(c.current, WRITE_COLS), after, per: f.per }));
      written.push({ id: f.id, game_date: f.game_date, game_id: f.game_id, before: pick(c.current, WRITE_COLS), after });
    }
  });
  tx();
  out.written = written.length;
  out.skipped = skipped.length;
  out.written_items = written;
  out.skipped_items = skipped;
  return out;
}

module.exports = { run, parseRequest, FIXES, SOURCE, ACTION, WRITE_COLS };
