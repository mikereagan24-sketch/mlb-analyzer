'use strict';

// POST /api/admin/clv-repair -- correct the closing lines of logged bets
// whose close was not the last pre-start price, and classify every logged
// bet's close as verified or unverified (#525, 2026-10-27). Admin only
// (X-Admin-Token, utils/admin-auth.js).
//
// Body (JSON): { mode: 'diff' | 'apply' }
//   diff  (default) per id: current, expected and target values, and whether
//                   apply would write or skip. Writes nothing.
//   apply           compare-and-set on exactly the listed ids and columns
//                   (closing_line, closing_price, clv, closing_quality); one
//                   bet_signal_audit row per changed bet. Never grades.
// The list, the columns and the guarantees: services/clv-repair.js.
//
// Runs through the app's serial job queue (services/jobs.js _queued, exported
// as withMemLog), so it never overlaps another job.
//
// ITS OWN ROUTER, NOT routes/api.js. Mounted in server.js before routes/api.js
// (and its POST /upload/:key? catch-all).

const express = require('express');
const { requireAdminToken } = require('../utils/admin-auth');
const repair = require('../services/clv-repair');

const router = express.Router();
let _deps = null;                                    // tests inject { db, queued }

// The queue is the only thing taken from services/jobs.js.
function deps() {
  const o = _deps || {};
  return {
    db: o.db || require('../db/schema').db,
    queued: o.queued || require('../services/jobs').withMemLog,
  };
}

router.post('/admin/clv-repair', requireAdminToken, express.json({ limit: '16kb' }), async (req, res) => {
  const p = repair.parseRequest(req.body);
  if (p.error) return res.status(400).json({ error: p.error });
  const d = deps();
  try {
    const out = await d.queued('clv repair ' + p.mode, async () => repair.run(req.body, d));
    if (out && out.error) return res.status(400).json(out);
    res.json(out);
  } catch (e) {
    res.status(500).json({ error: 'clv repair failed: ' + (e && e.message ? e.message : String(e)) });
  }
});

// For tests: inject dependencies (or null to restore the defaults).
router._setDeps = (x) => { _deps = x; };

module.exports = router;
