# Highlight proposals decision — UNRESOLVED at window end, not adopted (2026-12-25)

**Status: decided. Both proposals are unresolved at window end and are not adopted.
Game-card highlighting is unchanged.**

| Registry row | `decision.outcome` |
|---|---|
| `ui_highlight_symmetric_floor` | `unresolved_not_adopted` |
| `ui_highlight_under_band` | `unresolved_not_adopted` |

## What the proposals were

Both were display-only proposals. They would have changed which emitted signals the game card highlights, never which signals are emitted or bet.

- **`ui_highlight_symmetric_floor`** (registered 2026-09-05).
  - Change: replace "favourite 2.0pp+ / underdog 4.5pp+" with "favourite 3.5pp+ / underdog 2.0–4.5pp".
- **`ui_highlight_under_band`** (registered 2026-09-06).
  - Change: replace "under 7.0pp+" with "under 2.0–5.0pp".

**Criterion (both rows):** on a forward window ending 2026-10-31, the model's mean probability must sit within the 95% resolution half-width of the realized rate in every admitted cell, with **n >= 250 per cell**.

## Why unresolved

The forward window, 2026-09-05 to 2026-10-31, held about three weeks of regular-season games (the season ended 2026-09-27) plus the postseason. The admitted cells produced:

| Admitted cell | Forward n | Required |
|---|---|---|
| Favourite 3.5pp+ | 49 | 250 |
| Underdog 2.0–4.5pp | 44 | 250 |
| Under 2.0–5.0pp | 29 | 250 |

**How these were counted** (read-only, on a scratch copy of the local database):
- Data covered signals through 2026-09-29 and scores through 2026-09-27.
- Rows counted: continuous-edge rows only (`signal_label IS NULL`), excluding weather- and market-contaminated games, with win/loss outcomes.
- The postseason was not in the copy. It could add at most a few signals per cell, so it cannot close a gap of about 200 per cell.

No cell reached the required n, so the criterion can be neither met nor failed. The under row's own note predicted this ("a forward window to 2026-10-31 will NOT reach n=250").

The calibration error inside each cell was not used for this decision, and lowering the n bar to force a result was rejected, as the under row's note requires.

## What stays the same

**Highlighting is unchanged:**
- favourite 2.0pp, underdog 4.5pp, under 7.0pp, overs never;
- read from `app_settings` through `utils/highlight-gate.js`.

**Recording the decision changes no behaviour.** The registry is read only by the gate-health report (`evaluateGates`, `logGateHealth`). The decision moves both rows from "window elapsed, no decision" to "decided" there, and nothing else reads it.

## Next season

Either proposal may be re-registered in 2027 with a window long enough to reach n >= 250 per admitted cell. A pooled multi-season corpus is another option, as the under row's note suggests.

## Test

`scripts/test-registry-gate-contract.js` failed 4 checks because both windows had elapsed with no decision. With the decisions recorded, it passes.
