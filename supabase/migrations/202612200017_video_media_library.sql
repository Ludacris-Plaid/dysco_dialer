-- Uploaded face images and voice samples for the video studio library.
alter table public.video_face_models add column if not exists filename text not null default '';
alter table public.video_face_models add column if not exists mime text not null default '';
alter table public.video_face_models add column if not exists bytes bigint not null default 0;
alter table public.video_face_models add column if not exists storage_path text;
alter table public.video_face_models add column if not exists meta jsonb not null default '{}'::jsonb;
create index if not exists video_face_models_tenant_file_idx on public.video_face_models(tenant_id) where storage_path is not null;

alter table public.voice_models add column if not exists filename text not null default '';
alter table public.voice_models add column if not exists mime text not null default '';
alter table public.voice_models add column if not exists bytes bigint not null default 0;
alter table public.voice_models add column if not exists storage_path text;
alter table public.voice_models add column if not exists normalized_path text;
alter table public.voice_models add column if not exists duration_ms integer;
alter table public.voice_models add column if not exists meta jsonb not null default '{}'::jsonb;
create index if not exists voice_models_tenant_file_idx on public.voice_models(tenant_id) where storage_path is not null;
