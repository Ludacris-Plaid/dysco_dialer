-- App + KYC presets for cloud Android video sessions.
create table if not exists public.video_app_presets (
  id uuid primary key default gen_random_uuid(),
  key text not null unique check (key ~ '^[a-z0-9][a-z0-9_-]{1,39}$'),
  label text not null check (char_length(label) between 1 and 60),
  category text not null default 'call' check (category in ('call', 'kyc', 'custom')),
  mode text not null default 'call' check (mode in ('call', 'kyc')),
  package text not null default '',
  alt_packages text[] not null default '{}',
  activity text not null default '',
  url text not null default '',
  camera text not null default 'front' check (camera in ('front', 'back')),
  requires_face boolean not null default false,
  requires_voice boolean not null default false,
  kyc_steps jsonb not null default '[]'::jsonb,
  enabled boolean not null default true,
  sort integer not null default 100,
  created_by uuid references public.users(id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists video_app_presets_sort_idx on public.video_app_presets(enabled, sort, label);
alter table public.video_app_presets enable row level security;
do $$
begin
  if exists(select 1 from pg_roles where rolname='anon') then execute 'revoke all privileges on public.video_app_presets from anon'; end if;
  if exists(select 1 from pg_roles where rolname='authenticated') then execute 'revoke all privileges on public.video_app_presets from authenticated'; end if;
end $$;

alter table public.video_sessions drop constraint if exists video_sessions_app_check;
alter table public.video_sessions add column if not exists preset_id uuid references public.video_app_presets(id) on delete set null;
alter table public.video_sessions add column if not exists app_label text;
alter table public.video_sessions add column if not exists category text not null default 'call';
alter table public.video_sessions add column if not exists mode text not null default 'call';
alter table public.video_sessions add column if not exists camera text not null default 'front';
alter table public.video_sessions add column if not exists kyc_steps jsonb not null default '[]'::jsonb;

insert into public.video_app_presets (key, label, category, mode, package, alt_packages, camera, requires_face, requires_voice, url, sort) values
  ('lens', 'Dysco Lens', 'custom', 'call', 'com.dysco.lens', '{}', 'front', false, false, '', 5),
  ('telegram', 'Telegram', 'call', 'call', 'org.telegram.messenger.web', '{org.telegram.messenger}', 'front', true, true, '', 10),
  ('whatsapp', 'WhatsApp', 'call', 'call', 'com.whatsapp', '{}', 'front', true, true, '', 20),
  ('meet', 'Google Meet', 'call', 'call', 'com.google.android.apps.meetings', '{com.google.android.apps.tachyon}', 'front', true, true, '', 30),
  ('zoom', 'Zoom', 'call', 'call', 'us.zoom.videomeetings', '{}', 'front', true, true, '', 40),
  ('teams', 'Microsoft Teams', 'call', 'call', 'com.microsoft.teams', '{com.microsoft.teams.phone}', 'front', true, true, '', 50),
  ('discord', 'Discord', 'call', 'call', 'com.discord', '{}', 'front', true, true, '', 60),
  ('signal', 'Signal', 'call', 'call', 'org.thoughtcrime.securesms', '{}', 'front', true, true, '', 70),
  ('instagram', 'Instagram', 'call', 'call', 'com.instagram.android', '{}', 'front', true, true, '', 80),
  ('browser', 'Browser', 'call', 'call', 'com.android.chrome', '{}', 'front', false, false, 'https://web.telegram.org', 90),
  ('telegram-web', 'Telegram Web', 'call', 'call', 'com.android.chrome', '{}', 'front', true, true, 'https://web.telegram.org/k/', 95),
  ('kyc', 'KYC Mode', 'kyc', 'kyc', '', '{}', 'front', true, true, '', 110),
  ('revolut', 'Revolut', 'kyc', 'kyc', 'com.revolut.revolut', '{}', 'front', true, true, '', 120),
  ('wise', 'Wise', 'kyc', 'kyc', 'com.transferwise.android', '{}', 'front', true, true, '', 130),
  ('binance', 'Binance', 'kyc', 'kyc', 'com.binance.dev', '{}', 'front', true, true, '', 140),
  ('coinbase', 'Coinbase', 'kyc', 'kyc', 'com.coinbase.android', '{}', 'front', true, true, '', 150),
  ('paypal', 'PayPal', 'kyc', 'kyc', 'com.paypal.android.p2pmobile', '{}', 'front', true, true, '', 160),
  ('chime', 'Chime', 'kyc', 'kyc', 'com.chime.chime', '{}', 'front', true, true, '', 170),
  ('cashapp', 'Cash App', 'kyc', 'kyc', 'com.squareup.cash', '{}', 'front', true, true, '', 180),
  ('robinhood', 'Robinhood', 'kyc', 'kyc', 'com.robinhood.android', '{}', 'front', true, true, '', 190),
  ('cryptocom', 'Crypto.com', 'kyc', 'kyc', 'co.mona.android', '{}', 'front', true, true, '', 200),
  ('kraken', 'Kraken', 'kyc', 'kyc', 'com.kraken.invest.app', '{}', 'front', true, true, '', 210),
  ('bybit', 'Bybit', 'kyc', 'kyc', 'com.bybit.app', '{}', 'front', true, true, '', 220),
  ('okx', 'OKX', 'kyc', 'kyc', 'com.okinc.okx', '{}', 'front', true, true, '', 230)
on conflict (key) do nothing;
