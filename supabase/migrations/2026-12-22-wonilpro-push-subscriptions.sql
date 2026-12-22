-- =============================================================================
-- wonilpro.com — PWA 꺼진 화면 웹 푸시 구독 테이블 (2026-12-22)
-- =============================================================================
-- 적용 대상 : Supabase 프로젝트 "boosteron" (ref: xittyrsqdfuafomavxry) — wonilpro.com
-- 실행 위치 : Supabase SQL Editor (1회)
--
-- 격리 원칙
--   · 기존 wonilpro_* 테이블·boosteron.kr 객체는 전혀 수정하지 않습니다.
--   · 새 객체는 public.wonilpro_push_subscriptions 1개 테이블(+ updated_at 트리거)뿐입니다.
--
-- 접근 통제 요약
--   · anon(비로그인)          : 테이블 권한 자체가 없음 → SELECT/INSERT/UPDATE/DELETE 전면 차단(401)
--   · authenticated(활성 검토자): 본인 행(auth.uid() = user_id)만 SELECT/INSERT/UPDATE/DELETE
--   · service_role            : send-call-push Edge Function 이 전체 활성 구독을 읽어 발송(서버 전용)
--   · endpoint 는 기기 1대·브라우저 1개당 1개 → UNIQUE(endpoint)
--   · 발송 실패(404/410 만료) 구독은 Edge Function 이 service_role 로 자동 삭제
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 1. 구독 테이블
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_push_subscriptions (
  id            uuid primary key default gen_random_uuid(),
  user_id       uuid not null references auth.users(id) on delete cascade,
  endpoint      text not null unique check (char_length(endpoint) between 8 and 2048 and endpoint like 'https://%'),
  p256dh        text not null check (char_length(p256dh) between 16 and 255 and p256dh ~ '^[A-Za-z0-9_-]+=*$'),
  auth          text not null check (char_length(auth) between 8 and 255 and auth ~ '^[A-Za-z0-9_-]+=*$'),
  device_label  text not null default '' check (char_length(device_label) <= 120),
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now()
);
create index if not exists wonilpro_push_subscriptions_user_idx
  on public.wonilpro_push_subscriptions (user_id);

comment on table public.wonilpro_push_subscriptions is
  'wonilpro.com PWA 웹 푸시 구독(기기별 1행). RLS ON · authenticated 는 본인 행만, 전체 조회/발송은 send-call-push Edge Function(service_role)만.';

-- -----------------------------------------------------------------------------
-- 2. updated_at 자동 갱신 트리거
-- -----------------------------------------------------------------------------
create or replace function public.wonilpro_push_touch_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at := now();
  return new;
end;
$$;
revoke all on function public.wonilpro_push_touch_updated_at() from public;

drop trigger if exists wonilpro_push_subscriptions_touch on public.wonilpro_push_subscriptions;
create trigger wonilpro_push_subscriptions_touch
  before update on public.wonilpro_push_subscriptions
  for each row execute function public.wonilpro_push_touch_updated_at();

-- -----------------------------------------------------------------------------
-- 3. 권한 — anon/public 전면 회수, authenticated 는 CRUD 최소 권한만, service_role 명시 부여
--    (Supabase 기본 권한으로 새 테이블에 붙는 REFERENCES/TRIGGER/TRUNCATE 도 함께 회수)
-- -----------------------------------------------------------------------------
alter table public.wonilpro_push_subscriptions enable row level security;

revoke all on table public.wonilpro_push_subscriptions from anon, public;
revoke all on table public.wonilpro_push_subscriptions from authenticated;
grant select, insert, update, delete on table public.wonilpro_push_subscriptions to authenticated;
grant select, insert, update, delete on table public.wonilpro_push_subscriptions to service_role;

-- -----------------------------------------------------------------------------
-- 4. RLS 정책 (anon 정책은 하나도 만들지 않음)
-- -----------------------------------------------------------------------------
drop policy if exists wonilpro_push_subscriptions_select_own on public.wonilpro_push_subscriptions;
drop policy if exists wonilpro_push_subscriptions_insert_own on public.wonilpro_push_subscriptions;
drop policy if exists wonilpro_push_subscriptions_update_own on public.wonilpro_push_subscriptions;
drop policy if exists wonilpro_push_subscriptions_delete_own on public.wonilpro_push_subscriptions;

create policy wonilpro_push_subscriptions_select_own
  on public.wonilpro_push_subscriptions for select to authenticated
  using (auth.uid() = user_id);

create policy wonilpro_push_subscriptions_insert_own
  on public.wonilpro_push_subscriptions for insert to authenticated
  with check (auth.uid() = user_id and public.wonilpro_is_viewer());

create policy wonilpro_push_subscriptions_update_own
  on public.wonilpro_push_subscriptions for update to authenticated
  using (auth.uid() = user_id)
  with check (auth.uid() = user_id and public.wonilpro_is_viewer());

create policy wonilpro_push_subscriptions_delete_own
  on public.wonilpro_push_subscriptions for delete to authenticated
  using (auth.uid() = user_id);

-- -----------------------------------------------------------------------------
-- 5. 적용 후 확인용 (참고)
-- -----------------------------------------------------------------------------
-- select tablename, rowsecurity from pg_tables where schemaname = 'public' and tablename = 'wonilpro_push_subscriptions';
-- select polname, cmd from pg_policy where polrelid = 'public.wonilpro_push_subscriptions'::regclass;
-- select grantee, privilege_type from information_schema.role_table_grants
--  where table_name = 'wonilpro_push_subscriptions' order by grantee, privilege_type;
-- =============================================================================
