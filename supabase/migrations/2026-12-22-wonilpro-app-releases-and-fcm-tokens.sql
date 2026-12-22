-- =============================================================================
-- wonilpro.com — 안드로이드 앱 비공개 배포 + FCM 토큰 테이블 (2026-12-22)
-- =============================================================================
-- 적용 대상 : Supabase 프로젝트 "boosteron" (ref: xittyrsqdfuafomavxry) — wonilpro.com
-- 실행 위치 : Supabase SQL Editor (1회)
--
-- 1) public.wonilpro_app_releases      — APK 릴리스 메타데이터(버전·용량·sha256)
-- 2) storage.buckets 'wonilpro-app-releases' — private 버킷 (public=false, 50MB)
--    storage.objects RLS               — 활성 검토자(viewer/admin)만 SELECT(= createSignedUrl 발급)
--                                        업로드/교체/삭제는 활성 admin (CI는 service_role로 RLS 우회)
-- 3) public.wonilpro_fcm_tokens        — 안드로이드 앱 FCM 토큰(기기별 1행)
--
-- 접근 통제 요약
--   · anon(비로그인)           : 테이블·스토리지 권한 자체가 없음 → 전면 차단(401)
--   · authenticated 활성 검토자 : 릴리스 메타 SELECT, 본인 APK 서명 URL 발급(300초), 본인 FCM 토큰만 CRUD
--   · authenticated 활성 admin : 릴리스 메타·APK 업로드/수정/삭제
--   · service_role             : send-call-push Edge Function 이 전체 FCM 토큰을 읽어 발송(서버 전용)
--   · 기존 wonilpro_* 테이블 · wonilpro-docs 버킷 · boosteron.kr 객체는 전혀 수정하지 않습니다.
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. APK 릴리스 메타데이터 테이블
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_app_releases (
  id            uuid primary key default gen_random_uuid(),
  platform      text not null default 'android' check (platform in ('android', 'ios')),
  version       text not null check (char_length(version) between 1 and 32),
  version_code  integer not null check (version_code >= 1),
  storage_path  text not null default 'wonilpro-latest.apk'
                  check (char_length(storage_path) between 1 and 255 and storage_path !~ '(^/|\.\.)'),
  file_name     text not null default 'wonilpro-app.apk'
                  check (char_length(file_name) between 1 and 120 and file_name !~ '[/\\]'),
  size_bytes    bigint not null default 0 check (size_bytes >= 0),
  sha256        text not null default '' check (sha256 = '' or sha256 ~ '^[0-9a-f]{64}$'),
  notes         text not null default '' check (char_length(notes) <= 500),
  is_current    boolean not null default true,
  published_at  timestamptz not null default now()
);
create index if not exists wonilpro_app_releases_current_idx
  on public.wonilpro_app_releases (platform, is_current, published_at desc);

comment on table public.wonilpro_app_releases is
  'wonilpro.com 안드로이드 APK 릴리스 메타(최신 1행이 is_current=true). RLS ON · 활성 검토자만 SELECT, 쓰기는 활성 admin·service_role.';

alter table public.wonilpro_app_releases enable row level security;

revoke all on table public.wonilpro_app_releases from anon, public;
revoke all on table public.wonilpro_app_releases from authenticated;
grant select, insert, update, delete on table public.wonilpro_app_releases to authenticated;
grant select, insert, update, delete on table public.wonilpro_app_releases to service_role;

drop policy if exists wonilpro_app_releases_select on public.wonilpro_app_releases;
drop policy if exists wonilpro_app_releases_insert on public.wonilpro_app_releases;
drop policy if exists wonilpro_app_releases_update on public.wonilpro_app_releases;
drop policy if exists wonilpro_app_releases_delete on public.wonilpro_app_releases;

create policy wonilpro_app_releases_select on public.wonilpro_app_releases
  for select to authenticated using (public.wonilpro_is_viewer());
create policy wonilpro_app_releases_insert on public.wonilpro_app_releases
  for insert to authenticated with check (public.wonilpro_is_admin());
create policy wonilpro_app_releases_update on public.wonilpro_app_releases
  for update to authenticated using (public.wonilpro_is_admin()) with check (public.wonilpro_is_admin());
create policy wonilpro_app_releases_delete on public.wonilpro_app_releases
  for delete to authenticated using (public.wonilpro_is_admin());

-- -----------------------------------------------------------------------------
-- 2. 비공개 Storage 버킷 wonilpro-app-releases + storage.objects RLS
--    · Public = OFF — 직접 URL( /storage/v1/object/public/... )·목록·anon 서명 모두 차단
--    · 활성 검토자만 SELECT 정책 보유 → 로그인 JWT로 createSignedUrl(300초) 발급 가능
-- -----------------------------------------------------------------------------
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values (
  'wonilpro-app-releases', 'wonilpro-app-releases', false, 52428800,
  array['application/vnd.android.package-archive', 'application/octet-stream']
)
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists wonilpro_app_releases_obj_select on storage.objects;
drop policy if exists wonilpro_app_releases_obj_insert on storage.objects;
drop policy if exists wonilpro_app_releases_obj_update on storage.objects;
drop policy if exists wonilpro_app_releases_obj_delete on storage.objects;

create policy wonilpro_app_releases_obj_select on storage.objects
  for select to authenticated
  using (bucket_id = 'wonilpro-app-releases' and public.wonilpro_is_viewer());
create policy wonilpro_app_releases_obj_insert on storage.objects
  for insert to authenticated
  with check (bucket_id = 'wonilpro-app-releases' and public.wonilpro_is_admin());
create policy wonilpro_app_releases_obj_update on storage.objects
  for update to authenticated
  using (bucket_id = 'wonilpro-app-releases' and public.wonilpro_is_admin())
  with check (bucket_id = 'wonilpro-app-releases' and public.wonilpro_is_admin());
create policy wonilpro_app_releases_obj_delete on storage.objects
  for delete to authenticated
  using (bucket_id = 'wonilpro-app-releases' and public.wonilpro_is_admin());

-- -----------------------------------------------------------------------------
-- 3. FCM 토큰 테이블 (안드로이드 앱 기기별 1행)
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_fcm_tokens (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,
  fcm_token     text not null unique check (char_length(fcm_token) between 20 and 4096),
  platform      text not null default 'android' check (platform in ('android', 'ios')),
  device_label  text not null default '' check (char_length(device_label) <= 120),
  app_version   text not null default '' check (char_length(app_version) <= 40),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists wonilpro_fcm_tokens_user_idx
  on public.wonilpro_fcm_tokens (user_id);

comment on table public.wonilpro_fcm_tokens is
  'wonilpro.com 안드로이드 앱 FCM 토큰(기기별 1행). RLS ON · authenticated 는 본인 행만, 전체 조회/발송은 send-call-push Edge Function(service_role)만.';

create or replace function public.wonilpro_fcm_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
revoke all on function public.wonilpro_fcm_touch_updated_at() from public;

drop trigger if exists wonilpro_fcm_tokens_touch on public.wonilpro_fcm_tokens;
create trigger wonilpro_fcm_tokens_touch
  before update on public.wonilpro_fcm_tokens
  for each row execute function public.wonilpro_fcm_touch_updated_at();

alter table public.wonilpro_fcm_tokens enable row level security;

revoke all on table public.wonilpro_fcm_tokens from anon, public;
revoke all on table public.wonilpro_fcm_tokens from authenticated;
grant select, insert, update, delete on table public.wonilpro_fcm_tokens to authenticated;
grant select, insert, update, delete on table public.wonilpro_fcm_tokens to service_role;

drop policy if exists wonilpro_fcm_tokens_select_own on public.wonilpro_fcm_tokens;
drop policy if exists wonilpro_fcm_tokens_insert_own on public.wonilpro_fcm_tokens;
drop policy if exists wonilpro_fcm_tokens_update_own on public.wonilpro_fcm_tokens;
drop policy if exists wonilpro_fcm_tokens_delete_own on public.wonilpro_fcm_tokens;

create policy wonilpro_fcm_tokens_select_own
  on public.wonilpro_fcm_tokens for select to authenticated
  using (auth.uid() = user_id);

create policy wonilpro_fcm_tokens_insert_own
  on public.wonilpro_fcm_tokens for insert to authenticated
  with check (auth.uid() = user_id and public.wonilpro_is_viewer());

create policy wonilpro_fcm_tokens_update_own
  on public.wonilpro_fcm_tokens for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id and public.wonilpro_is_viewer());

create policy wonilpro_fcm_tokens_delete_own
  on public.wonilpro_fcm_tokens for delete to authenticated
  using (auth.uid() = user_id);

-- -----------------------------------------------------------------------------
-- 4. 적용 후 확인용 (참고)
-- -----------------------------------------------------------------------------
-- select id, public, file_size_limit, allowed_mime_types from storage.buckets where id = 'wonilpro-app-releases';
-- select polname, cmd from pg_policy where polrelid = 'storage.objects'::regclass and polname like 'wonilpro_app_releases_obj_%';
-- select tablename, rowsecurity from pg_tables where schemaname = 'public' and tablename in ('wonilpro_app_releases','wonilpro_fcm_tokens');
-- =============================================================================
