# Voice billing update — $0.50/min, no one-minute minimum

This update follows the USD $0.50/min standard rate change. Voice calls now charge for finalized connected seconds only. Unanswered and failed calls with zero billable seconds still cost zero.

## Calculation

The existing storage format is maintained: 1 DTK = USD $1 = 100,000 milli-NXT.
The standard per-minute voice rate is 50,000 milli-NXT.

For an integer finalized billable duration, the total charge in milli-NXT is:
```text
charge = ceil(rate_milli_per_min × billable_seconds / 60)
max_seconds = min(configured_max_seconds, floor(available_milli × 60 / rate_milli_per_min))
```

No 60-second minimum is applied. The total is rounded once to the smallest ledger unit (USD $0.00001), not separately each second. Fractional seconds follow the provider's finalized whole-second billable duration; no claim is made about actual live provider rounding until tested.

| Billable seconds | Milli-NXT charged | Standard USD/DTK charged |
|---:|---:|---:|
| 0 | 0 | 0 |
| 1 | 834 | 0.00834 |
| 2 | 1667 | 0.01667 |
| 5 | 4167 | 0.04167 |
| 10 | 8334 | 0.08334 |
| 15 | 12500 | 0.12500 |
| 30 | 25000 | 0.25000 |
| 45 | 37500 | 0.37500 |
| 60 | 50000 | 0.50000 |
| 90 | 75000 | 0.75000 |

A wallet with 834 milli-NXT (0.00834 DTK) can authorize one second at the standard rate; 833 milli-NXT cannot. The authorization formula ensures the rounded charge fits available credit, then existing call-control caps and atomic reservations protect the wallet. Deposits, token packages, vouchers and completed ledger records are not changed.

## Files and behavior

- `public/voice-billing.js` contains shared, integer-safe BigInt voice billing and affordability functions.
- `src/core.mjs` re-exports those functions for the server; `src/repository.mjs` already uses them for quotes, funds reservation and settlement.
- `src/app.mjs` advertises per-second increment and no minimum in the configuration endpoint.
- `public/ghost/app.js` shows a live per-second estimate; Ghost shows up to five DTK decimal places so sub-cent calls remain visible. Final receipts remain authoritative server amounts.
- Tests updated for one-second authorizations, partial-minute charges, overflow protection, idempotent settlement, and balance boundaries.
- No additional schema migration is needed for removing the minimum; the existing call schema already allows an authorized cap of 1–3600 seconds. The prior rate migration remains included.
- Historical completed calls and stored charges are untouched. Calls still in flight when the new backend is deployed will settle using the new per-second calculation applied to their existing rate snapshot. Drain active calls before deployment if a clean billing-version boundary is desired.
- This is voice-only. Separate video billing policy and pricing are unchanged. No telecom media, spoofing, face/voice or identity features were changed.

## Verification and rollout

Run `npm ci` then `npm run check:local`. Local result: **25/25 passed**, including the new exact-arithmetic and cap-boundary tests. Rebuilt browser bundle and checked first-party syntax.

Run the full PostgreSQL suite using the disposable local database in deploy/docker-compose.test.yml. The source integration assertions include one-second mock cap and 30-second charge; no PostgreSQL service was available in the delivery environment, so these tests were not executed against a database.

Deploy API and static client files together, including public/voice-billing.js, using the normal authorized deployment procedure. The previous half-dollar migration must be applied if not already done. Check health/config, quote, connected duration and finalized charge against a legitimate controlled test. Do not use public development authentication. Confirm wholesale billing increments, setup charges and short-call economics with the actual provider; retail per-second billing does not change its charges. No live system, database, provider or payment account was contacted or modified.
