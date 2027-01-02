# Voice pricing change — $0.50 USD per minute

## Implementation

The standard retail voice rate is now **50 cents/min (USD $0.50)**, interpreted as 50 cents rather than half a cent.

- 1 NXT = USD $0.01.
- 1 DTK = USD $1 = 100 NXT = 100,000 milli-NXT.
- 50 cents/min = 0.50 DTK/min = 50 NXT/min = 50,000 milli-NXT/min.
- New calls use the rate stored in the PostgreSQL rate table, not a frontend-supplied charge.
- **Updated:** billable connected voice time is billed per second with no one-minute minimum. See PER_SECOND_BILLING.md.
- Unanswered/failed calls with no billable duration retain a zero customer charge.
- Wallets, package quantities, ledger entries, vouchers, completed calls, and active/reserved-call snapshots are not rewritten. Video pricing is unchanged.

| Connected duration | Standard price |
|---|---:|
| 10 seconds | $0.08334 |
| 30 seconds | $0.25 |
| 1 minute | $0.50 |
| 90 seconds | $0.75 |
| 2 minutes | $1.00 |
| 5 minutes | $2.50 |
| 10 minutes | $5.00 |

Existing carrier protection is retained: a rate cannot be lower than three times its configured wholesale cost. Migration 202612270020_half_dollar_voice_rate.sql sets each enabled rate to the greater of 50,000 milli-NXT and that minimum. All seven initial seeded destinations qualify at $0.50/min with the seeded costs. If a custom destination has a higher actual configured cost, it remains priced higher and needs operator review. Disabled routes are not reenabled. Admin rate configuration remains available. Confirm actual real carrier costs separately before selling minutes.

## Changes

- New additive SQL migration, rather than rewriting migration history.
- Shared backend standard-rate constant in src/core.mjs and API config field standardVoiceRateMilli.
- Classic quote and active-call rate display; Ghost standard-rate, wallet, live charge and receipt display.
- Settlement continues to use the database call rate and existing atomic ledger; the latest shared billing function removes the minute minimum.
- Updated unit and integration assertions for new quote, hold, duration, settlement and cost margin.
- New regression test for 0, 1, 60, 61, 90 and 600 seconds, including available-balance caps.
- No changes to telecom media, caller-ID or video functionality.

## Installation and verification

Use a fresh local test/development database first. Read DEBUG_REPORT.md for the safe local test workflow. The app's normal migration runner applies the additive migration on startup when it is run against an authorized DB; do not apply to a live database without a verified backup and operator approval.

Check enabled voice rates after migration:
```sql
SELECT prefix, label, milli_per_min, milli_per_min / 100000.0 AS usd_per_min,
       provider_cost_micros_per_min
FROM public.rates
WHERE enabled
ORDER BY prefix;
```

The intended result for standard routes is 50000 / USD 0.50. Any higher value is a cost-floor or later owner override, not a wallet-conversion issue.

Latest local result: 25/25 DB-independent tests pass and client bundle builds. PostgreSQL is still unavailable in the execution environment; migration and full database integration tests have not been run. No deployed app, live credentials or database were modified.
