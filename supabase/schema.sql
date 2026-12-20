-- =============================================================================
-- wonilpro.com — 원일 프로젝트 투자 검토 포털 보안 스키마 (Supabase / PostgreSQL)
-- =============================================================================
-- 적용 대상 : Supabase 프로젝트 "boosteron" (ref: xittyrsqdfuafomavxry)
-- 격리 원칙 : 기존 boosteron.kr 객체(inquiries, gallery_items, gallery 버킷 등)는
--             전혀 수정하지 않습니다. 이 파일의 모든 객체는 wonilpro_ 접두사를 씁니다.
-- 적용 순서 : 1) 이 schema.sql 전체 실행 → 2) Supabase Auth 계정 생성 →
--             3) seed.sql(저장소에 커밋하지 않음, .gitignore 대상) 실행
--
-- 접근 통제 요약
--   · anon(비로그인)          : 모든 wonilpro_ 테이블 SELECT/INSERT/UPDATE/DELETE 불가
--   · authenticated + viewer  : 활성 검토자 — 검토 자료 SELECT, Q&A 신규 질문만 INSERT
--   · authenticated + admin   : 활성 관리자 — 전체 CRUD, 프로필 관리
--   · 권한 판정은 모두 SECURITY DEFINER 헬퍼(wonilpro_is_admin / wonilpro_is_viewer)가
--     서버(DB)에서 wonilpro_profiles를 조회해 결정합니다. (클라이언트 신뢰 없음)
-- =============================================================================

-- -----------------------------------------------------------------------------
-- 0. 공통 함수 (updated_at 자동 갱신)
-- -----------------------------------------------------------------------------
create or replace function public.wonilpro_touch_updated_at()
returns trigger
language plpgsql
set search_path = public
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

-- -----------------------------------------------------------------------------
-- 1. 프로필 (계정 권한) — auth.users 와 1:1
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_profiles (
  user_id      uuid primary key references auth.users(id) on delete cascade,
  email        text not null,
  role         text not null default 'viewer' check (role in ('admin', 'viewer')),
  display_name text not null default '',
  status       text not null default 'active' check (status in ('active', 'suspended')),
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);

drop trigger if exists wonilpro_profiles_touch on public.wonilpro_profiles;
create trigger wonilpro_profiles_touch
  before update on public.wonilpro_profiles
  for each row execute function public.wonilpro_touch_updated_at();

-- -----------------------------------------------------------------------------
-- 2. 검토 대상 기업 (핵심 데이터 + 폼 단위로 편집되는 구조화 필드)
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_companies (
  id             text primary key check (id ~ '^[a-z0-9_]{1,32}$'),
  name           text not null check (char_length(btrim(name)) between 1 and 200),
  badge          text not null default '',
  website        text not null default '',
  description    text not null default '',
  status         text not null default '',
  radar_scores   jsonb not null default '[0,0,0,0,0]'::jsonb,   -- [시장성, 수익성, 팀역량, 규제안전성, 확장성]
  org            jsonb not null default '{}'::jsonb,            -- { ceo, ceoSub, depts:[{name, teams:[]}] }
  strategy       jsonb not null default '{}'::jsonb,            -- { structure, revenue, growth }
  unit_economics jsonb not null default '[]'::jsonb,            -- [{ label, value, sub }]
  use_of_funds   jsonb not null default '{}'::jsonb,            -- { totalAmount, pct:[4], notes:[4] }
  fin_metrics    jsonb not null default '{}'::jsonb,            -- { bep, runway, targetMargin }
  revenue_chart  jsonb not null default '{}'::jsonb,            -- { years:[3], revenue:[3], profit:[3] }
  cashflow_chart jsonb not null default '{}'::jsonb,            -- { quarters:[8], best:[8], base:[8], worst:[8] }
  is_blinded     boolean not null default false,                 -- true = 검토 포털 카드 '보안 블라인드 중' 처리(관리자 전용 변경)
  sort_order     integer not null default 0,
  created_at     timestamptz not null default now(),
  updated_at     timestamptz not null default now()
);

-- 기존 설치용 마이그레이션(2026-12-20): 블라인드 회사 처리 컬럼
--   true 이면 검토 포털의 기업 카드가 흐려지고 '보안 블라인드 중' 오버레이가 표시됩니다(관리자 대시보드 좌측 체크박스로 변경).
alter table public.wonilpro_companies add column if not exists is_blinded boolean not null default false;

drop trigger if exists wonilpro_companies_touch on public.wonilpro_companies;
create trigger wonilpro_companies_touch
  before update on public.wonilpro_companies
  for each row execute function public.wonilpro_touch_updated_at();

-- -----------------------------------------------------------------------------
-- 3. 조직도 인원 (기업별 목록)
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_org_roles (
  id         uuid primary key default gen_random_uuid(),
  company_id text not null references public.wonilpro_companies(id) on delete cascade,
  sort_order integer not null default 0,
  dept       text not null default '',
  position   text not null default '',
  name       text not null default '',
  role       text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists wonilpro_org_roles_company_idx
  on public.wonilpro_org_roles (company_id, sort_order);

-- -----------------------------------------------------------------------------
-- 4. 핵심 리스크 (기업별 목록)
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_risks (
  id         uuid primary key default gen_random_uuid(),
  company_id text not null references public.wonilpro_companies(id) on delete cascade,
  sort_order integer not null default 0,
  category   text not null default '기타',
  level      text not null default '중간' check (level in ('높음', '중간', '낮음')),
  item       text not null check (char_length(btrim(item)) between 1 and 500),
  mitigation text not null default '',
  created_at timestamptz not null default now()
);
create index if not exists wonilpro_risks_company_idx
  on public.wonilpro_risks (company_id, sort_order);

-- -----------------------------------------------------------------------------
-- 5. 실사 Q&A — 검토자(viewer)는 "질문만" 등록(answer IS NULL), 답변은 관리자만
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_questions (
  id          uuid primary key default gen_random_uuid(),
  company_id  text not null references public.wonilpro_companies(id) on delete cascade,
  question    text not null check (char_length(btrim(question)) between 1 and 4000),
  answer      text,
  asked_date  date not null default ((now() at time zone 'Asia/Seoul')::date),
  asked_by    uuid default auth.uid() references auth.users(id) on delete set null,
  sort_order  integer not null default 0,
  created_at  timestamptz not null default now(),
  answered_at timestamptz
);
create index if not exists wonilpro_questions_company_idx
  on public.wonilpro_questions (company_id, sort_order);

-- -----------------------------------------------------------------------------
-- 6. 공식 자료실 문서 (기업별 — company_id 가 가리키는 기업을 선택했을 때만 표시)
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_documents (
  id           uuid primary key default gen_random_uuid(),
  company_id   text references public.wonilpro_companies(id) on delete cascade,
  title        text not null check (char_length(btrim(title)) between 1 and 300),
  category     text,
  url          text not null default '#',
  doc_date     date,
  doc_source   text not null default 'collected' check (doc_source in ('public', 'collected')),
  storage_path text,
  sort_order   integer not null default 0,
  created_at   timestamptz not null default now()
);

-- 기존 설치용 마이그레이션(2026-12-21): 공식 자료실 기업별 귀속 컬럼
--   company_id : 문서가 속한 기업 ID (null이면 어느 기업에도 표시되지 않음). 기존 부스터온 4종 문서는 'wonilfnb'로 귀속했습니다.
alter table public.wonilpro_documents add column if not exists company_id text references public.wonilpro_companies(id) on delete cascade;
create index if not exists wonilpro_documents_company_idx
  on public.wonilpro_documents (company_id, sort_order);

-- 기존 설치용 마이그레이션(2026-12-20): 공식 자료실 분류·비공개 Storage 연결 컬럼
--   doc_source : 'public' = 직접 업로드·공식 제공 자료 / 'collected' = AI·시스템이 수집·정리한 참고 자료(기본값)
--   storage_path : 비공개 버킷 wonilpro-docs 내부 경로 (예: wonilfnb/01-boosteron-ir-deck.pdf)
alter table public.wonilpro_documents add column if not exists doc_source text not null default 'collected';
alter table public.wonilpro_documents add column if not exists storage_path text;
alter table public.wonilpro_documents alter column category drop not null;
alter table public.wonilpro_documents alter column category set default null;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'wonilpro_documents_doc_source_check') then
    alter table public.wonilpro_documents add constraint wonilpro_documents_doc_source_check check (doc_source in ('public', 'collected'));
  end if;
end $$;

-- -----------------------------------------------------------------------------
-- 7. 미팅 & 기업 질문서 (관리자 전용, 기업별 1건)
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_meeting_sheets (
  company_id text primary key references public.wonilpro_companies(id) on delete cascade,
  meta       jsonb not null default '{}'::jsonb,   -- { company, date, place, attendee, reviewer }
  answers    jsonb not null default '{}'::jsonb,   -- { q1: "...", ... }
  checks     jsonb not null default '{}'::jsonb,   -- { chk1: true, ... }
  opinion    text not null default '',
  result     text not null default '' check (result in ('', '진행', '보류', '반려')),
  updated_by uuid references auth.users(id) on delete set null,
  updated_at timestamptz not null default now()
);

-- -----------------------------------------------------------------------------
-- 8. 스피드 스캔 초안 (관리자 본인별·기업별 1건)
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_scan_drafts (
  company_id   text not null references public.wonilpro_companies(id) on delete cascade,
  user_id      uuid not null references auth.users(id) on delete cascade,
  answers      jsonb not null default '{}'::jsonb,
  file_name    text not null default '',
  file_content text not null default '',
  updated_at   timestamptz not null default now(),
  primary key (company_id, user_id)
);

-- -----------------------------------------------------------------------------
-- 9. 기업 미팅 기록서 (관리자 전용 · 기업별 여러 건)
--   · 미팅 중 자유롭게 기록한 원문을 여러 건 저장 → 이후 '미팅&기업 질문서'를 채우는 원천 기록
--   · anon·viewer 차단 — 활성 admin만 SELECT/INSERT/UPDATE/DELETE 가능
-- -----------------------------------------------------------------------------
create table if not exists public.wonilpro_meeting_logs (
  id           uuid primary key default gen_random_uuid(),
  company_id   text not null references public.wonilpro_companies(id) on delete cascade,
  meeting_date date not null default current_date,
  title        text not null default '',
  attendees    text not null default '',
  body         text not null default '',
  created_at   timestamptz not null default now(),
  updated_at   timestamptz not null default now()
);
create index if not exists wonilpro_meeting_logs_company_idx
  on public.wonilpro_meeting_logs (company_id, meeting_date desc, created_at desc);

drop trigger if exists wonilpro_meeting_logs_touch on public.wonilpro_meeting_logs;
create trigger wonilpro_meeting_logs_touch
  before update on public.wonilpro_meeting_logs
  for each row execute function public.wonilpro_touch_updated_at();

-- =============================================================================
-- 권한 판정 헬퍼 (SECURITY DEFINER — 프로필 테이블을 RLS 재귀 없이 서버에서 조회)
--   · wonilpro_is_admin()  : 활성 admin 인가?
--   · wonilpro_is_viewer() : 활성 검토자(admin 포함) 인가?
-- =============================================================================
create or replace function public.wonilpro_is_admin()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.wonilpro_profiles p
    where p.user_id = auth.uid()
      and p.role = 'admin'
      and p.status = 'active'
  );
$$;

create or replace function public.wonilpro_is_viewer()
returns boolean
language sql
stable
security definer
set search_path = public
as $$
  select exists (
    select 1
    from public.wonilpro_profiles p
    where p.user_id = auth.uid()
      and p.role in ('viewer', 'admin')
      and p.status = 'active'
  );
$$;

revoke all on function public.wonilpro_is_admin() from public;
revoke all on function public.wonilpro_is_viewer() from public;
grant execute on function public.wonilpro_is_admin() to authenticated;
grant execute on function public.wonilpro_is_viewer() to authenticated;

-- =============================================================================
-- RLS 활성화 + anon/public 권한 전면 회수
-- =============================================================================
alter table public.wonilpro_profiles       enable row level security;
alter table public.wonilpro_companies      enable row level security;
alter table public.wonilpro_org_roles      enable row level security;
alter table public.wonilpro_risks          enable row level security;
alter table public.wonilpro_questions      enable row level security;
alter table public.wonilpro_documents      enable row level security;
alter table public.wonilpro_meeting_sheets enable row level security;
alter table public.wonilpro_scan_drafts    enable row level security;
alter table public.wonilpro_meeting_logs   enable row level security;

revoke all on table public.wonilpro_profiles       from anon, public;
revoke all on table public.wonilpro_companies      from anon, public;
revoke all on table public.wonilpro_org_roles      from anon, public;
revoke all on table public.wonilpro_risks          from anon, public;
revoke all on table public.wonilpro_questions      from anon, public;
revoke all on table public.wonilpro_documents      from anon, public;
revoke all on table public.wonilpro_meeting_sheets from anon, public;
revoke all on table public.wonilpro_scan_drafts    from anon, public;
revoke all on table public.wonilpro_meeting_logs   from anon, public;

grant select, insert, update, delete on table public.wonilpro_profiles       to authenticated;
grant select, insert, update, delete on table public.wonilpro_companies      to authenticated;
grant select, insert, update, delete on table public.wonilpro_org_roles      to authenticated;
grant select, insert, update, delete on table public.wonilpro_risks          to authenticated;
grant select, insert, update, delete on table public.wonilpro_questions      to authenticated;
grant select, insert, update, delete on table public.wonilpro_documents      to authenticated;
grant select, insert, update, delete on table public.wonilpro_meeting_sheets to authenticated;
grant select, insert, update, delete on table public.wonilpro_scan_drafts    to authenticated;
grant select, insert, update, delete on table public.wonilpro_meeting_logs   to authenticated;

-- Edge Function(create-wonilpro-user)이 서버(service_role)에서만 wonilpro_profiles를 읽고 쓰도록 최소 권한 부여
--   (위에서 public에서 회수되어 service_role의 PUBLIC 경유 권한도 함께 빠지므로 명시 재부여 · service_role 키는 Edge Function 서버 환경변수에만 존재)
grant select, insert, update, delete on table public.wonilpro_profiles to service_role;
-- 서버(service_role)에서 공식 자료실 문서를 관리할 수 있도록 최소 권한 부여
--   (마찬가지로 public 회수로 빠진 PUBLIC 경유 권한을 명시 재부여 · service_role 키는 서버에만 존재)
grant select, insert, update, delete on table public.wonilpro_documents to service_role;

-- =============================================================================
-- RLS 정책
--   ※ anon 역할에는 정책을 하나도 만들지 않으며 권한 자체도 회수했으므로
--     비로그인 요청은 전부 거부됩니다.
-- =============================================================================

-- ── wonilpro_profiles ────────────────────────────────────────────────────────
drop policy if exists wonilpro_profiles_select_own   on public.wonilpro_profiles;
drop policy if exists wonilpro_profiles_select_admin on public.wonilpro_profiles;
drop policy if exists wonilpro_profiles_insert_admin on public.wonilpro_profiles;
drop policy if exists wonilpro_profiles_update_admin on public.wonilpro_profiles;
drop policy if exists wonilpro_profiles_delete_admin on public.wonilpro_profiles;

create policy wonilpro_profiles_select_own
  on public.wonilpro_profiles for select to authenticated
  using (user_id = auth.uid());

create policy wonilpro_profiles_select_admin
  on public.wonilpro_profiles for select to authenticated
  using (public.wonilpro_is_admin());

create policy wonilpro_profiles_insert_admin
  on public.wonilpro_profiles for insert to authenticated
  with check (public.wonilpro_is_admin());

create policy wonilpro_profiles_update_admin
  on public.wonilpro_profiles for update to authenticated
  using (public.wonilpro_is_admin())
  with check (public.wonilpro_is_admin());

create policy wonilpro_profiles_delete_admin
  on public.wonilpro_profiles for delete to authenticated
  using (public.wonilpro_is_admin() and user_id <> auth.uid());

-- ── wonilpro_companies ───────────────────────────────────────────────────────
drop policy if exists wonilpro_companies_select on public.wonilpro_companies;
drop policy if exists wonilpro_companies_insert on public.wonilpro_companies;
drop policy if exists wonilpro_companies_update on public.wonilpro_companies;
drop policy if exists wonilpro_companies_delete on public.wonilpro_companies;

create policy wonilpro_companies_select
  on public.wonilpro_companies for select to authenticated
  using (public.wonilpro_is_viewer());

create policy wonilpro_companies_insert
  on public.wonilpro_companies for insert to authenticated
  with check (public.wonilpro_is_admin());

create policy wonilpro_companies_update
  on public.wonilpro_companies for update to authenticated
  using (public.wonilpro_is_admin())
  with check (public.wonilpro_is_admin());

create policy wonilpro_companies_delete
  on public.wonilpro_companies for delete to authenticated
  using (public.wonilpro_is_admin());

-- ── 목록형 테이블 공통: viewer=SELECT, admin=전체 CRUD ─────────────────────────
-- wonilpro_org_roles
drop policy if exists wonilpro_org_roles_select on public.wonilpro_org_roles;
drop policy if exists wonilpro_org_roles_insert on public.wonilpro_org_roles;
drop policy if exists wonilpro_org_roles_update on public.wonilpro_org_roles;
drop policy if exists wonilpro_org_roles_delete on public.wonilpro_org_roles;
create policy wonilpro_org_roles_select on public.wonilpro_org_roles for select to authenticated using (public.wonilpro_is_viewer());
create policy wonilpro_org_roles_insert on public.wonilpro_org_roles for insert to authenticated with check (public.wonilpro_is_admin());
create policy wonilpro_org_roles_update on public.wonilpro_org_roles for update to authenticated using (public.wonilpro_is_admin()) with check (public.wonilpro_is_admin());
create policy wonilpro_org_roles_delete on public.wonilpro_org_roles for delete to authenticated using (public.wonilpro_is_admin());

-- wonilpro_risks
drop policy if exists wonilpro_risks_select on public.wonilpro_risks;
drop policy if exists wonilpro_risks_insert on public.wonilpro_risks;
drop policy if exists wonilpro_risks_update on public.wonilpro_risks;
drop policy if exists wonilpro_risks_delete on public.wonilpro_risks;
create policy wonilpro_risks_select on public.wonilpro_risks for select to authenticated using (public.wonilpro_is_viewer());
create policy wonilpro_risks_insert on public.wonilpro_risks for insert to authenticated with check (public.wonilpro_is_admin());
create policy wonilpro_risks_update on public.wonilpro_risks for update to authenticated using (public.wonilpro_is_admin()) with check (public.wonilpro_is_admin());
create policy wonilpro_risks_delete on public.wonilpro_risks for delete to authenticated using (public.wonilpro_is_admin());

-- wonilpro_questions : viewer는 "미답변 질문"만 INSERT 가능
drop policy if exists wonilpro_questions_select on public.wonilpro_questions;
drop policy if exists wonilpro_questions_insert_admin on public.wonilpro_questions;
drop policy if exists wonilpro_questions_insert_viewer on public.wonilpro_questions;
drop policy if exists wonilpro_questions_update on public.wonilpro_questions;
drop policy if exists wonilpro_questions_delete on public.wonilpro_questions;
create policy wonilpro_questions_select on public.wonilpro_questions for select to authenticated using (public.wonilpro_is_viewer());
create policy wonilpro_questions_insert_admin on public.wonilpro_questions for insert to authenticated with check (public.wonilpro_is_admin());
create policy wonilpro_questions_insert_viewer on public.wonilpro_questions for insert to authenticated
  with check (
    public.wonilpro_is_viewer()
    and asked_by = auth.uid()
    and answer is null
    and answered_at is null
  );
create policy wonilpro_questions_update on public.wonilpro_questions for update to authenticated using (public.wonilpro_is_admin()) with check (public.wonilpro_is_admin());
create policy wonilpro_questions_delete on public.wonilpro_questions for delete to authenticated using (public.wonilpro_is_admin());

-- wonilpro_documents
drop policy if exists wonilpro_documents_select on public.wonilpro_documents;
drop policy if exists wonilpro_documents_insert on public.wonilpro_documents;
drop policy if exists wonilpro_documents_update on public.wonilpro_documents;
drop policy if exists wonilpro_documents_delete on public.wonilpro_documents;
create policy wonilpro_documents_select on public.wonilpro_documents for select to authenticated using (public.wonilpro_is_viewer());
create policy wonilpro_documents_insert on public.wonilpro_documents for insert to authenticated with check (public.wonilpro_is_admin());
create policy wonilpro_documents_update on public.wonilpro_documents for update to authenticated using (public.wonilpro_is_admin()) with check (public.wonilpro_is_admin());
create policy wonilpro_documents_delete on public.wonilpro_documents for delete to authenticated using (public.wonilpro_is_admin());

-- ── wonilpro_meeting_sheets : 관리자 전용 ─────────────────────────────────────
drop policy if exists wonilpro_meeting_sheets_select on public.wonilpro_meeting_sheets;
drop policy if exists wonilpro_meeting_sheets_insert on public.wonilpro_meeting_sheets;
drop policy if exists wonilpro_meeting_sheets_update on public.wonilpro_meeting_sheets;
drop policy if exists wonilpro_meeting_sheets_delete on public.wonilpro_meeting_sheets;
create policy wonilpro_meeting_sheets_select on public.wonilpro_meeting_sheets for select to authenticated using (public.wonilpro_is_admin());
create policy wonilpro_meeting_sheets_insert on public.wonilpro_meeting_sheets for insert to authenticated with check (public.wonilpro_is_admin());
create policy wonilpro_meeting_sheets_update on public.wonilpro_meeting_sheets for update to authenticated using (public.wonilpro_is_admin()) with check (public.wonilpro_is_admin());
create policy wonilpro_meeting_sheets_delete on public.wonilpro_meeting_sheets for delete to authenticated using (public.wonilpro_is_admin());

-- ── wonilpro_scan_drafts : 관리자 본인 전용 ───────────────────────────────────
drop policy if exists wonilpro_scan_drafts_select on public.wonilpro_scan_drafts;
drop policy if exists wonilpro_scan_drafts_insert on public.wonilpro_scan_drafts;
drop policy if exists wonilpro_scan_drafts_update on public.wonilpro_scan_drafts;
drop policy if exists wonilpro_scan_drafts_delete on public.wonilpro_scan_drafts;
create policy wonilpro_scan_drafts_select on public.wonilpro_scan_drafts for select to authenticated
  using (public.wonilpro_is_admin() and user_id = auth.uid());
create policy wonilpro_scan_drafts_insert on public.wonilpro_scan_drafts for insert to authenticated
  with check (public.wonilpro_is_admin() and user_id = auth.uid());
create policy wonilpro_scan_drafts_update on public.wonilpro_scan_drafts for update to authenticated
  using (public.wonilpro_is_admin() and user_id = auth.uid())
  with check (public.wonilpro_is_admin() and user_id = auth.uid());
create policy wonilpro_scan_drafts_delete on public.wonilpro_scan_drafts for delete to authenticated
  using (public.wonilpro_is_admin() and user_id = auth.uid());

-- ── wonilpro_meeting_logs : 관리자 전용 (anon·viewer 차단) ───────────────────────
drop policy if exists wonilpro_meeting_logs_select on public.wonilpro_meeting_logs;
drop policy if exists wonilpro_meeting_logs_insert on public.wonilpro_meeting_logs;
drop policy if exists wonilpro_meeting_logs_update on public.wonilpro_meeting_logs;
drop policy if exists wonilpro_meeting_logs_delete on public.wonilpro_meeting_logs;
create policy wonilpro_meeting_logs_select on public.wonilpro_meeting_logs for select to authenticated using (public.wonilpro_is_admin());
create policy wonilpro_meeting_logs_insert on public.wonilpro_meeting_logs for insert to authenticated with check (public.wonilpro_is_admin());
create policy wonilpro_meeting_logs_update on public.wonilpro_meeting_logs for update to authenticated using (public.wonilpro_is_admin()) with check (public.wonilpro_is_admin());
create policy wonilpro_meeting_logs_delete on public.wonilpro_meeting_logs for delete to authenticated using (public.wonilpro_is_admin());

-- =============================================================================
-- 10. 공식 자료실 비공개 Storage 버킷 (wonilpro-docs)
--   · Public = OFF — 비로그인(anon)은 직접 URL·목록·서명 모두 차단
--   · 활성 검토자(viewer/admin)만 createSignedUrl(300초)로 열람·다운로드
--   · 업로드·수정·삭제는 활성 admin만 (CMS PDF 업로드)
--   · 기존 boosteron.kr의 공개 gallery 버킷·정책은 건드리지 않습니다.
-- =============================================================================
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types)
values ('wonilpro-docs', 'wonilpro-docs', false, 26214400, array['application/pdf', 'text/html'])
on conflict (id) do update
  set public = false,
      file_size_limit = excluded.file_size_limit,
      allowed_mime_types = excluded.allowed_mime_types;

drop policy if exists wonilpro_docs_objects_select on storage.objects;
drop policy if exists wonilpro_docs_objects_insert on storage.objects;
drop policy if exists wonilpro_docs_objects_update on storage.objects;
drop policy if exists wonilpro_docs_objects_delete on storage.objects;

create policy wonilpro_docs_objects_select on storage.objects for select to authenticated
  using (bucket_id = 'wonilpro-docs' and public.wonilpro_is_viewer());
create policy wonilpro_docs_objects_insert on storage.objects for insert to authenticated
  with check (bucket_id = 'wonilpro-docs' and public.wonilpro_is_admin());
create policy wonilpro_docs_objects_update on storage.objects for update to authenticated
  using (bucket_id = 'wonilpro-docs' and public.wonilpro_is_admin())
  with check (bucket_id = 'wonilpro-docs' and public.wonilpro_is_admin());
create policy wonilpro_docs_objects_delete on storage.objects for delete to authenticated
  using (bucket_id = 'wonilpro-docs' and public.wonilpro_is_admin());

-- =============================================================================
-- 관리자 전용 RPC : 이메일로 auth.users를 조회해 프로필(권한)을 등록/수정
--   · 클라이언트는 auth.users를 읽을 수 없으므로 SECURITY DEFINER 함수로만 연결합니다.
--   · 함수 내부에서 다시 wonilpro_is_admin()을 확인합니다.
-- =============================================================================
create or replace function public.wonilpro_admin_upsert_profile(
  p_email text,
  p_display_name text,
  p_role text,
  p_status text
)
returns public.wonilpro_profiles
language plpgsql
security definer
set search_path = public, auth
as $$
declare
  v_uid uuid;
  v_row public.wonilpro_profiles;
  v_email text := lower(btrim(coalesce(p_email, '')));
begin
  if not public.wonilpro_is_admin() then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  if p_role not in ('admin', 'viewer') then
    raise exception 'invalid role';
  end if;
  if p_status not in ('active', 'suspended') then
    raise exception 'invalid status';
  end if;
  if v_email = '' then
    raise exception 'invalid email';
  end if;

  select u.id into v_uid from auth.users u where lower(u.email) = v_email limit 1;
  if v_uid is null then
    raise exception 'auth_user_not_found';
  end if;

  insert into public.wonilpro_profiles (user_id, email, role, display_name, status)
  values (v_uid, v_email, p_role, coalesce(btrim(p_display_name), ''), p_status)
  on conflict (user_id) do update
    set email        = excluded.email,
        role         = excluded.role,
        display_name = excluded.display_name,
        status       = excluded.status,
        updated_at   = now()
  returning * into v_row;

  return v_row;
end;
$$;

revoke all on function public.wonilpro_admin_upsert_profile(text, text, text, text) from public;
grant execute on function public.wonilpro_admin_upsert_profile(text, text, text, text) to authenticated;
