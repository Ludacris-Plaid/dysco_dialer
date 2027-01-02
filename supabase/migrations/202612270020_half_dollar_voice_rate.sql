-- Standard voice retail rate: USD 0.50/min = 50 NXT = 50000 milli-NXT = 0.50 DTK.
-- Preserve existing disabled routes and the admin 3x wholesale-cost floor.
-- A genuinely more expensive enabled destination remains priced at its margin floor.
-- Do not change wallets, old call snapshots, existing holds, or video prices.
UPDATE public.rates
SET milli_per_min = GREATEST(
      50000::bigint,
      CEIL(provider_cost_micros_per_min::numeric * 3 / 10)::bigint
    ),
    updated_at = now()
WHERE enabled;
