-- Retail target: USD 1.00 per minute (1 NXT = USD 0.01, so 100 NXT = 100000 milli-NXT).
update public.rates
set milli_per_min = 100000, updated_at = now()
where milli_per_min < 100000;
