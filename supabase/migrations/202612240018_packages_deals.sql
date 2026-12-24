-- Two larger credit packs so the wallet shows six deal boxes.
insert into public.packages (id, name, usd_cents, milli_tokens, enabled) values
  ('mega', 'Mega', 10000, 12500000, true),
  ('titan', 'Titan', 25000, 34000000, true)
on conflict (id) do update set
  name = excluded.name,
  usd_cents = excluded.usd_cents,
  milli_tokens = excluded.milli_tokens,
  enabled = true;
