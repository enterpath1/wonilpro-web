# wonilpro.com — Supabase 보안 구성 및 배포 안내

> 이 문서에는 비밀번호·service_role 키·내부 검토 자료가 없습니다. 실제 초기 데이터는
> 같은 폴더의 `seed.sql`(저장소에 커밋하지 않음, `.gitignore` 대상)에만 있습니다.

## 1. 대상 프로젝트와 격리 원칙

| 항목 | 값 |
|---|---|
| Supabase 프로젝트 | `boosteron` (ref `xittyrsqdfuafomavxry`, 서울 리전) |
| 프론트엔드 설정 | `index.html` 상단 `SUPABASE_URL` / `SUPABASE_ANON_KEY` (RLS로 보호되는 공개 anon(publishable) key만 사용) |
| 절대 금지 | `service_role` / secret key를 프론트엔드·저장소·문서 어디에도 넣지 않음 |
| 기존 서비스 | `boosteron.kr`의 `inquiries`, `gallery_items`, `gallery` 버킷 등은 **일절 수정하지 않음** |
| 새 객체 | 모든 테이블·함수·정책이 `wonilpro_` 접두사로 완전히 분리됨 |

## 2. 테이블 구조 (요약)

| 테이블 | 용도 | anon(비로그인) | viewer(검토자) | admin(관리자) |
|---|---|---|---|---|
| `wonilpro_profiles` | 계정 권한(`admin`/`viewer`), 상태(`active`/`suspended`) | 차단 | 본인 행만 SELECT | 전체 CRUD |
| `wonilpro_companies` | 검토 대상 기업 기본·레이더·조직구조·전략·단위경제성·자금사용처·재무지표·차트·블라인드(`is_blinded`) | 차단 | SELECT | 전체 CRUD |
| `wonilpro_org_roles` | 조직도 인원 목록 | 차단 | SELECT | 전체 CRUD |
| `wonilpro_risks` | 핵심 리스크 목록 | 차단 | SELECT | 전체 CRUD |
| `wonilpro_questions` | 실사 Q&A | 차단 | SELECT + **미답변 질문 INSERT만** | 전체 CRUD |
| `wonilpro_documents` | 공식 자료실 문서 (`category` 4대 슬롯, `doc_source` 공개/자료 수집, `storage_path` 비공개 버킷 경로) | 차단 | SELECT | 전체 CRUD |
| `wonilpro_meeting_sheets` | 미팅 & 기업 질문서(기업별 1건) | 차단 | 차단 | SELECT/쓰기 |
| `wonilpro_scan_drafts` | 스피드 스캔 초안(관리자 본인별) | 차단 | 차단 | 본인 초안만 |
| `wonilpro_meeting_logs` | 기업 미팅 기록서(기업별 여러 건 · 미팅 중 자유 기록) | 차단 | 차단 | 전체 CRUD |

- 권한 판정은 모두 DB 측 `SECURITY DEFINER` 함수 `wonilpro_is_admin()` / `wonilpro_is_viewer()`가
  `wonilpro_profiles`를 조회해 결정합니다. 클라이언트가 보낸 값은 신뢰하지 않습니다.
- `anon` 역할은 `wonilpro_*` 테이블 권한 자체가 회수되어 있고 RLS 정책도 없으므로 어떤 요청도 0행/거부됩니다.
- 관리자 화면의 "계정 권한 등록/수정"은 `wonilpro_admin_upsert_profile(email, name, role, status)` RPC를 통해
  `auth.users`에서 이메일로 `user_id`를 찾아 프로필을 등록합니다(함수 내부에서 admin 재검증).

## 3. 실서버 적용 순서 (승인 후 실행)

### 3-1. 스키마 적용
1. Supabase 대시보드 → 프로젝트 `boosteron` → **SQL Editor** → New query
2. `supabase/schema.sql` 전체를 붙여넣고 **Run**
   - 기존 `inquiries` / `gallery_items` / `gallery` 버킷은 건드리지 않습니다.

### 3-2. 로그인 계정 생성 (Supabase Auth)
**Authentication → Users → Add user → Create new user** 에서 계정을 만듭니다.
- `admin@wonilpro.com` — 원일 프로젝트 관리자 (최초 1개)
- `reviewer1@wonilpro.com` — 외부 검토 위원 예시 (필요 인원만큼)
- **Auto Confirm User** 체크(이메일 인증 메일 왕복 없이 바로 로그인 가능)
- 비밀번호는 반드시 새롭고 강한 값으로 직접 생성해 **비밀번호 관리( vault )에만 보관**하고,
  채팅·문서·코드·저장소에는 절대 남기지 않습니다.
- ⚠️ 원본 HTML에 하드코딩돼 있던 예전 기본 비밀번호들은 이미 공개된 값이므로 **절대 재사용하지 마세요.**

### 3-3. 초기 데이터 시드
1. `supabase/seed.sql`(gitignore 대상)을 SQL Editor에서 실행
   - 프로필 2건(이메일로 `auth.users` 연결) + 기업 3개사 전체 검토 데이터 + Q&A + 자료실 문서가 들어갑니다.
   - `admin@wonilpro.com` 계정을 3-2에서 먼저 만들지 않았다면 프로필 insert가 0행이 되며 notice가 뜹니다.
     계정 생성 후 seed.sql의 0번 구간만 다시 실행하면 됩니다.
2. 확인:
   ```sql
   select id, name from public.wonilpro_companies order by sort_order;
   select email, role, status from public.wonilpro_profiles order by created_at;
   select (select count(*) from public.wonilpro_org_roles) as roles,
          (select count(*) from public.wonilpro_risks) as risks,
          (select count(*) from public.wonilpro_questions) as questions,
          (select count(*) from public.wonilpro_documents) as documents;
   ```
   기대값: 기업 3, 프로필 2, roles 12, risks 9, questions 6, documents 4.

### 3-4. RLS 동작 점검 (대시보드 또는 curl)
```bash
# anon key로 비로그인 조회 → 0행(또는 권한 오류)이어야 정상
curl -s "https://xittyrsqdfuafomavxry.supabase.co/rest/v1/wonilpro_companies?select=id,name" \
  -H "apikey: <SUPABASE_ANON_KEY>" -H "Authorization: Bearer <SUPABASE_ANON_KEY>"
```
- 결과가 `[]` 또는 `permission denied` 이면 정상입니다. 데이터가 1행이라도 나오면 schema.sql의 revoke/RLS 적용을 재확인하세요.
- 로그인 후(브라우저) 관리자 계정으로 ① 기업 수정 → 다른 기기/시크릿 창에서 반영 확인,
  ② viewer 계정으로 CMS 저장 시도 → 거부되는지 확인, ③ viewer로 Q&A 질문 등록 → 등록되는지 확인.

## 4. 로그인·화면 동작

- 로그인 아이디 칸에는 **이메일 앞부분만 입력해도 됩니다.** (예: `admin` → `admin@wonilpro.com`, `reviewer1` → `reviewer1@wonilpro.com`)
  전체 이메일을 넣어도 그대로 사용합니다. 매핑 도메인은 `index.html`의 `AUTH_EMAIL_DOMAIN = 'wonilpro.com'` 입니다.
- 모든 로그인은 `supabase.auth.signInWithPassword()` 서버 인증입니다. 소스에 비밀번호·계정 비교 로직이 없습니다.
- 로그아웃(검토자·관리자 모두)은 `signOut({ scope: 'local' })`만 사용해 다른 기기의 세션을 끊지 않습니다.
- 로그인 후 데이터는 DB에서만 조회하며, 브라우저에는 내부 데이터를 `localStorage`에 저장하지 않습니다.
  (세션 토큰은 Supabase SDK의 공식 세션 관리가 자체 저장합니다.)
- 관리자 저장은 즉시 DB에 반영되고, 열려 있는 다른 화면은 20초 주기 + 탭 복귀 시 자동 동기화됩니다.
- **블라인드 회사 처리(2026-12-20)**: `wonilpro_companies.is_blinded boolean not null default false`.
  어드민 대시보드 좌측 `블라인드 회사 처리` 박스에서 회사를 체크하면 `update({ is_blinded: true }).eq('id', ...)`(관리자 RLS만 허용)가 즉시 저장되고,
  검토 포털에서는 해당 기업 카드가 흐려지며(blur) 그 위에 `🔒 보안 블라인드 중` 오버레이가 표시됩니다. 체크 해제 시 즉시 원상 복구됩니다.
  블라인드된 기업은 카드 클릭 시 `보안 블라인드 처리된 기업입니다.` 안내만 뜨고(상세 진입 차단), 레이더 비교·상세 탭에서도 제외/가려집니다.
- 세션이 만료되거나 401/403 응답이 오면 즉시 안내 후 로그인 화면으로 돌아갑니다.

## 5. GitHub Pages / 도메인 배포 절차 (아직 실행하지 않음)

1. GitHub에 `wonilpro-web` 저장소 생성(공개 Pages용). `web/wonilpro-web/` 내용만 올립니다.
   - `supabase/seed.sql`은 `.gitignore`로 제외되므로 올라가지 않습니다.
   - `_config.yml`의 `exclude` 덕분에 `supabase/` 문서·SQL은 Pages 빌드에서도 빠집니다.
2. 저장소 **Settings → Pages**: Source `Deploy from a branch`, Branch `main` / `/ (root)`.
3. 후이즈 DNS(`wonilpro.com`, 등록기관 whois.co.kr):
   - A 레코드 4개: `185.199.108.153`, `185.199.109.153`, `185.199.110.153`, `185.199.111.153`
   - `www` CNAME → `enterpath1.github.io`
   - (boosteron.kr과 동일한 방식)
4. Pages 설정에서 Custom domain `wonilpro.com` → DNS 체크 후 **Enforce HTTPS** 켜기.
5. 배포 후 확인: `https://wonilpro.com/` 첫 화면에 로그인 게이트만 보이고, 소스 보기(View Source)에서
   내부 기업명·비밀번호·검토 데이터가 보이지 않아야 합니다. `https://wonilpro.com/supabase/schema.sql`은 404여야 합니다.

## 6. 계정 운영 메모

- 새 검토 위원 추가: ① Supabase Auth에서 이메일 계정 생성 → ② 관리자 화면 "1. 접속 계정 관리"에서 이메일·이름·권한(`viewer`) 등록.
- 퇴사·조치: 프로필 상태를 `정지(suspended)`로 바꾸면 즉시 접근이 끊깁니다. 완전 삭제는 Supabase Auth에서 사용자 삭제.
- 관리자 계정을 최소 2개 이상 두면 한 계정 분실 시 복구가 쉽습니다.
- `supabase/seed.sql`은 백업처럼 보관하되 공개 저장소·메일 첨부·메신저 공유는 하지 마세요.

## 7. Edge Function `create-wonilpro-user` (어드민 새 계정 즉시 발급)

- 위치: `supabase/functions/create-wonilpro-user/index.ts` (프로젝트 `boosteron` / `xittyrsqdfuafomavxry`)
- 호출 URL: `https://xittyrsqdfuafomavxry.supabase.co/functions/v1/create-wonilpro-user` (POST)
- 동작: ① 호출자 `Authorization: Bearer <access_token>`을 `auth.getUser()`로 검증(401) → ② 서버 `service_role` 클라이언트로
  `wonilpro_profiles`에서 호출자가 `role='admin'` & `status='active'`인지 재검증(403) → ③ 입력 검증(loginId 3~32자 `[a-z0-9._-]`,
  displayName 필수, password 6자 이상, role `viewer`/`admin`) → ④ `auth.admin.createUser({ email: \`${loginId}@wonilpro.com\`, password, email_confirm: true })`
  → ⑤ `wonilpro_profiles` upsert(`status='active'`). 비밀번호는 응답·로그에 남기지 않습니다.
- CORS 허용 출처: `https://wonilpro.com`, `https://www.wonilpro.com`, `https://enterpath1.github.io` (preflight OPTIONS 204).
- 대시보드 설정: **Verify JWT with legacy secret = OFF** (함수 코드에서 사용자 토큰과 관리자 권한을 직접 검증).
- DB 권한: `schema.sql` 하단의 `grant select, insert, update, delete on table public.wonilpro_profiles to service_role;` 필요
  (`revoke ... from public`로 service_role의 PUBLIC 경유 권한이 함께 회수되므로 명시 부여).
- 프론트엔드(`index.html`)는 공개 anon(publishable) key와 현재 관리자 JWT만 전송하며 `service_role` 키는 절대 포함하지 않습니다.

## 8. 공식 자료실 비공개 Storage 버킷 `wonilpro-docs` (2026-12-20)

- 버킷 `wonilpro-docs` — **Public = OFF (비공개)**, 파일당 25MB(26,214,400바이트) 제한, `application/pdf`, `text/html` 허용.
- `storage.objects` RLS(`schema.sql` 9번 구간):
  - `SELECT`: `authenticated` 중 활성 `wonilpro_is_viewer()`(admin·viewer)만 — Signed URL 발급의 전제조건
  - `INSERT` / `UPDATE` / `DELETE`: 활성 `wonilpro_is_admin()`만 (`bucket_id = 'wonilpro-docs'`)
  - 비로그인(`anon`)은 이 버킷에 대한 정책이 없어 직접 URL·목록·서명 모두 차단됨
  - 기존 `gallery` 버킷과 정책은 그대로 유지(무수정)
- 업로드 파일 4종 (모두 `자료 수집` 분류, `wonilfnb/` 경로):

| `category` (슬롯) | `storage_path` | 제목 |
|---|---|---|
| `IR 자료집` | `wonilfnb/01-boosteron-ir-deck.pdf` | 부스터온 IR 자료집 (v1.0) |
| `3개년 추정 재무제표` | `wonilfnb/02-boosteron-3yr-financials.pdf` | 부스터온 3개년 추정 재무제표 (v1.0) |
| `법률·특허 검토서` | `wonilfnb/03-boosteron-legal-ip-review.pdf` | 부스터온 법률·특허 검토서 (v1.0) |
| `시장 조사 리스트` | `wonilfnb/04-boosteron-market-research.pdf` | 부스터온 시장 조사 리포트 (v1.0) |

- 열람: 로그인한 viewer/admin이 `sb.storage.from('wonilpro-docs').createSignedUrl(storage_path, 300)`으로 300초짜리 서명 URL을 받아 인페이지 모달(`#docViewerModal`) iframe에서 열람하고, `새 창에서 열기`·`다운로드`를 제공합니다. `storage_path`가 없고 외부 `url`이 있으면 기존 새 창 링크를 쓰고, 둘 다 없으면 "등록된 파일이 없습니다" 안내를 띄웁니다.
- 분류 원칙: 사용자가 직접 업로드·공식 제공한 자료만 `공개`(`public`), AI·시스템이 공개 자료·메모에서 수집·정리한 참고 자료는 반드시 `자료 수집`(`collected`, 기본값). 4종 문서는 모두 `자료 수집`(`공개 0건 · 자료 수집 1건`씩)으로 등록되어 있습니다.
- PDF 원본 파일은 공개 저장소(`web/wonilpro-web`)에 넣지 않습니다(`git ls-files`에 PDF 0건).

## 9. 선택 기업 핵심 브리프 카드 — `strategy.brief` (2026-12-21)

- `검토 기업` 탭의 `선택 기업 핵심 브리프` 카드(`#keyBriefSection`, 레이더 비교 바로 아래 · 공식 자료실 바로 위)는
  DB `wonilpro_companies.strategy` JSONB 안의 **선택 키 `brief`** 가 있으면 그 값으로, 없으면 기존 필드
  (`description`·`badge`·`status`·`fin_metrics`·`use_of_funds`·`unit_economics`·`strategy`·`risks`)로 렌더링합니다.
- **스키마 변경 없음** — `strategy` JSONB의 기존 `structure`·`revenue`·`growth` 키는 그대로 두고 `brief` 키만 추가합니다.
  CMS의 `사업 구조 및 전략 저장`은 기존 `brief` 값을 함께 보존합니다.
- `brief` 구조(선택): `{ category, title, summary, kpis:[{label,source:'collected'|'estimated'|'unverified'|'none',value,unit,accent,sub:[]}], tech:{badge,items:[{title,sub,desc}]}, strategy:{badge,items:[...]}, risks:[{level,text}] }`
  — `sub`의 `**숫자**` 는 굵게 표시됩니다.
  — `source='unverified'` → `미확인` 배지, `source='none'` → `자료 없음` 배지, 값이 `자료 없음`·`확인 전` 등이면 흐린 빈 값 스타일(`kb-empty`)로 표시합니다.
  — `(주)라리사 디지털 뱅크`: 2026-12-21에 `https://larissa-bank.com` 홈페이지 공개 사실만으로 `strategy.brief`를 채웠습니다(내부 재무 수치는 KPI 4칸 모두 `자료 없음` · `미확인`).
- 값이 비어 있는 수치·항목은 카드에서 `자료 수집 중` / `입력 예정`으로 표시하며, 허위 숫자를 만들지 않습니다.
- `is_blinded = true` 인 기업은 브리프 카드에 노출하지 않으며(선택 기업이 블라인드되면 기존 자동 전환 유지),
  열람 가능한 기업이 하나도 없으면 카드 자체를 숨깁니다.

## 10. 공식 자료실 기업별 귀속 — `wonilpro_documents.company_id` (2026-12-21)

- `wonilpro_documents`에 `company_id text references wonilpro_companies(id) on delete cascade` 컬럼을 추가했습니다.
  - 기존 설치용: `alter table public.wonilpro_documents add column if not exists company_id text references public.wonilpro_companies(id) on delete cascade;`
  - 인덱스: `wonilpro_documents_company_idx (company_id, sort_order)`
- 검토 포털의 `공식 자료실 (NDA 대상)`은 **현재 선택된 기업(`selectedId`)의 문서만** 표시합니다.
  - `(주)원일 F&B` 선택 → 부스터온 4종 문서(공개 0건 · 자료 수집 1건씩) 노출
  - 다른 기업 선택 → 4대 슬롯 `공개 0건 · 자료 수집 0건`, 문서 목록 `등록된 문서가 없습니다.` (다른 기업 문서는 절대 섞이지 않음)
  - `is_blinded = true` 인 기업은 문서도 표시하지 않습니다.
- 기존 부스터온 4종 문서는 `company_id = 'wonilfnb'`로 귀속했습니다.
  `update public.wonilpro_documents set company_id = 'wonilfnb' where company_id is null and (storage_path like 'wonilfnb/%' or title like '%부스터온%');`
- 관리자 CMS(`7-3. 공식 자료실 관리`)에서 새로 추가하는 문서는 현재 편집 대상 기업(`adminCompanyId`)의 `company_id`로 저장되고,
  PDF Storage 경로도 `<company_id>/<timestamp>-<file>.pdf` 폴더에 업로드됩니다. 문서 목록에는 귀속 기업명 배지가 표시됩니다.
- 레거시 폴백: `company_id`가 비어 있어도 Storage 경로 첫 폴더가 등록 기업 ID와 같으면 그 기업 문서로 귀속합니다(클라이언트). 그 외 `company_id` 없는 문서는 어느 기업에도 표시하지 않습니다.

## 11. 사업계획서 열람 바 · 문서 열람 모달 라이트 모드 · Q&A 초기화 (2026-12-21)

- **사업계획서 열람 바(`#bizPlanBar`)**: `검토 기업` 탭 — 회사 카드 그리드 바로 아래 · 레이더 비교 바로 위.
  - 좌측: 선택 기업명 + `사업계획서 먼저 확인하고 아래 브리프·레이더를 검토하세요.`
  - 우측: 선택 기업 문서 중 `사업계획서`(최우선) 또는 `IR 자료집` 이 있으면 강조 버튼 `📄 사업계획서 열람` → 클릭 시 기존 열람 전용 뷰어(`#docViewerModal`, `openDocViewer`)로 즉시 오픈. 둘 다 없으면 `사업계획서 미등록` 비활성 배지.
  - 다른 회사 문서는 절대 연결하지 않으며, 블라인드 기업이 선택되었거나 열람 가능한 기업이 없으면 바를 숨깁니다.
- **문서 열람 모달 라이트 모드**: 기본 마크업은 다크 네이비 클래스 그대로 두고, 라이트 모드(`html:not(.dark-mode)`)에서만 `#docViewerModal`의 패널·헤더·안내 바·뷰어 영역·제목·닫기 버튼을 화이트(`#FFFFFF` / `#F8FAFC`, `#0F172A` 글씨, `#E2E8F0` 테두리)로 덮습니다(`docviewer_light.css`). 다크 모드(`html.dark-mode`)에서는 기존 다크 네이비 유지.
- **Q&A 빈 상태**: `wonilpro_questions`가 0건이면 Q&A 탭에 `등록된 Q&A가 없습니다.` 빈 상태를 표시합니다. 2026-12-21에 전 회사 예시 Q&A 6건(larissa 2 · wonilfnb 2 · wonilspace 2)을 초기화했습니다(`work_wonilpro/qa_backup_before_clear.json`에 백업).

## 12. PWA + 꺼진 화면 웹 푸시 — `wonilpro_push_subscriptions` · Edge Function `send-call-push` (2026-12-22)

- **목적**: 폰 화면이 꺼져 있거나 브라우저가 닫혀 있어도 영상 회의 개설 시 OS 푸시 알림(소리·진동)이 도착하고, 알림을 누르면 확인 창 없이 바로 해당 방(`WonilRoom-...`)에 입장합니다. (창이 열려 있을 때의 기존 따르르릉→챌린지 로고송·배너 수신 알림은 그대로 유지)
- **DB 테이블 `public.wonilpro_push_subscriptions`** (`supabase/migrations/2026-12-22-wonilpro-push-subscriptions.sql`):
  - 컬럼: `id uuid pk`, `user_id uuid not null → auth.users(id) on delete cascade`, `endpoint text not null unique`, `p256dh text not null`, `auth text not null`, `device_label text not null default ''`, `created_at`, `updated_at`(BEFORE UPDATE 트리거로 자동 갱신).
  - RLS ON · 정책 4개: `authenticated`가 **본인 행(`auth.uid() = user_id`)만** SELECT/INSERT/UPDATE/DELETE. INSERT·UPDATE 는 활성 검토자(`wonilpro_is_viewer()`)만. `anon`·`public` 권한 전면 회수 → 비로그인 REST 전부 401. `service_role`에만 CRUD 명시 부여.
- **VAPID 키**: P-256 ECDSA 키 쌍. 공개키(base64url 65바이트)는 `chat_widget.js`의 `PUSH_VAPID_PUBLIC_KEY` 상수에만 있고, **비밀키는 Supabase Edge Function Secret `VAPID_PRIVATE_KEY`에만** 저장합니다(저장소·프론트엔드 0건, `audit_security.py`로 확인).
  - Edge Function Secrets: `VAPID_PUBLIC_KEY`(공개키) · `VAPID_PRIVATE_KEY`(비밀키) · `VAPID_SUBJECT`(`mailto:admin@wonilpro.com`).
- **Edge Function `send-call-push`** (`supabase/functions/send-call-push/index.ts`, 프로젝트 `boosteron` / `xittyrsqdfuafomavxry`):
  - URL: `https://xittyrsqdfuafomavxry.supabase.co/functions/v1/send-call-push` (POST) · 대시보드 **Verify JWT with legacy secret = OFF**(함수 코드가 직접 Bearer 토큰 검증, `create-wonilpro-user`와 동일).
  - 입력: `{ roomId, senderEndpoint? }` — `roomId`는 `^WonilRoom-[A-Za-z0-9_-]{8,40}$` 화이트리스트만 허용(400).
  - 검증: ① `Authorization: Bearer <access_token>` → `auth.getUser()` (비로그인/위조 401) ② `wonilpro_profiles`에서 `status='active'` & `role in ('viewer','admin')` 재검증(403) ③ 발신자 표시 이름은 DB `display_name`만 사용(클라이언트 이름 무시).
  - 발송: `wonilpro_push_subscriptions` 전체(service_role) 중 `senderEndpoint`와 같은 기기(발신 탭 자신)만 제외 → RFC 8291 `aes128gcm` + VAPID ES256 JWT 로 POST. 푸시 서비스는 Google FCM(`*.googleapis.com`) · Apple(`*.push.apple.com`) · Mozilla(`*.push.services.mozilla.com`) · Microsoft WNS(`*.notify.windows.com`) https 호스트만 허용(SSRF 차단). `TTL: 300`, `Urgency: high`.
  - 응답: `{ ok: true, sent, failed, pruned }` — endpoint·키 등 민감값 없음. `404 / 410` 만료 구독은 DB에서 자동 삭제(`pruned`).
  - 페이로드: `{ title, body: "<이름> 님이 영상 회의를 시작했어요…", roomId, callerName, url: "/?join=<roomId>", ts }`.
- **PWA 파일**: `manifest.webmanifest`(name `WONIL PROJECT` · short_name `원일프로젝트` · `start_url:/` · `scope:/` · `display:standalone` · theme/background `#0a1428` · `assets/icon-192.png`/`icon-512.png`), 루트 `sw.js`(`push` → `showNotification`(icon/badge/tag `wonil-call-<roomId>`/renotify/requireInteraction/vibrate `[250,120,250,120,400]`/actions `영상 회의 참여`); `notificationclick` → 열린 `https://wonilpro.com/` 탭 focus + `postMessage({type:'wonil-join-call', roomId})`, 없으면 `/?join=<roomId>` 새 창). `index.html`에 `manifest`·`theme-color`·Apple web app 메타, CSP에 `manifest-src 'self'; worker-src 'self'` 추가. `chat_widget.js?v=push1`·`chat_widget.css?v=push1`.
- **위젯 동작(`chat_widget.js`)**: 로그인 후 `/sw.js` 자동 등록. 채팅 패널 상단 `#wcPushRow` 버튼 — 미구독 `🔔 꺼진 화면 알림 켜기` → 클릭 시 `Notification.requestPermission()` + `pushManager.subscribe({userVisibleOnly:true, applicationServerKey})` + `wonilpro_push_subscriptions` upsert(`onConflict:'endpoint'`) → `✅ 꺼진 화면 알림 켜짐`(다시 누르면 해제·행 삭제). 권한 거부 시 `🔕 알림 차단됨` + 브라우저 설정 안내. iOS Safari(홈 화면 추가 전)는 `아이폰은 공유(□↑) → '홈 화면에 추가' 후 열어 주세요` 안내. `startVideoCall()`(개설 확인 모달 `개설`)에서 `#call:` 메시지·`joinCall()`에 더해 `send-call-push` 호출(실패해도 회의 입장은 그대로). `?join=WonilRoom-...` 로그인 상태면 바로 입장(`history.replaceState`로 URL 정리), 로그인 전이면 `sessionStorage`에 보관 후 로그인 직후 입장.
- **검증**: 로컬 `work_wonilpro/send_call_push.test.ts`(Deno 7 tests PASS · RFC 8291 복호화 라운드트립 · VAPID 서명 검증 · CORS/401/403/400/제외/410 prune) · `work_wonilpro/verify_wonilpro_push.py`(ALL PASS) · 회귀 `verify_wonilpro_call_fix.py`/`verify_wonilpro_call_ring.py`/`verify_wonilpro_webrtc.py` ALL PASS · `audit_security.py` ALL PASS.

## 13. 안드로이드 앱 비공개 배포 + FCM HTTP v1 — `wonilpro-app-releases` · `wonilpro_app_releases` · `wonilpro_fcm_tokens` (2026-12-22)

- **목적**: `wonilpro.com` 전용 안드로이드 앱(`com.wonilpro.app`, Capacitor WebView + FCM · 비공개 내부 배포)을 만든다. APK 는 공개 URL·공개 GitHub Release 어디에도 올리지 않고, **`wonilpro.com` 로그인 후 `📱 안드로이드 앱 받기` 버튼**으로만 받는다. 영상 회의를 개설하면 기존 Web Push 와 함께 **FCM HTTP v1**(data 메시지 `type=call`)으로 안드로이드 앱에 발송해 잠금화면 위 `IncomingCallActivity` 가 `wonil_call_ring` 벨소리를 울린다.
- **저장소(비공개)**: `enterpath1/wonilpro-android` (private GitHub 저장소 · Actions 빌드 전용. `google-services.json`·키스토어·비밀번호는 커밋하지 않고 GitHub Actions Secrets 로만 주입).
- **마이그레이션**: `supabase/migrations/2026-12-22-wonilpro-app-releases-and-fcm-tokens.sql`
  - **Storage 비공개 버킷 `wonilpro-app-releases`** — `public = false`, `file_size_limit` 50MB, MIME `application/vnd.android.package-archive`·`application/octet-stream`. 파일 이름은 항상 `wonilpro-latest.apk`.
    - `storage.objects` RLS: `SELECT` = `authenticated` 중 활성 `wonilpro_is_viewer()`(admin·viewer)만 → 로그인 JWT 로 `createSignedUrl(..., 300)` 발급 가능. `INSERT/UPDATE/DELETE` = 활성 `wonilpro_is_admin()`만. `anon` 정책 없음(직접 URL·목록·서명 모두 차단). CI/서버 업로드는 `service_role`.
  - **테이블 `public.wonilpro_app_releases`** — `platform`, `version`, `version_code`, `storage_path`(기본 `wonilpro-latest.apk`), `file_name`, `size_bytes`, `sha256`, `notes`, `is_current`, `published_at`. RLS ON · `anon`/`public` 권한 회수 · `authenticated` SELECT = `wonilpro_is_viewer()`, 쓰기 = `wonilpro_is_admin()` (service_role 전체).
  - **테이블 `public.wonilpro_fcm_tokens`** — `user_id → auth.users on delete cascade`, `fcm_token` UNIQUE, `platform`(`android`/`ios`), `device_label`, `app_version`, `created_at`, `updated_at`(BEFORE UPDATE 트리거). RLS ON · `anon`/`public` 회수 · `authenticated` 는 본인 행(`auth.uid() = user_id`)만 SELECT/INSERT/UPDATE/DELETE(INSERT·UPDATE 는 활성 `wonilpro_is_viewer()`), `service_role` 전체.
- **Edge Function `send-call-push` 확장**(같은 함수 · 같은 시크릿 `FIREBASE_SERVICE_ACCOUNT_JSON`):
  - 기존 Web Push 뒤에 `wonilpro_fcm_tokens` 전체(service_role)를 조회해 `senderFcmToken`(발신 기기)만 제외하고 FCM HTTP v1 `POST https://fcm.googleapis.com/v1/projects/wonilpro-android/messages:send` 로 data 메시지 발송.
  - 인증: `FIREBASE_SERVICE_ACCOUNT_JSON`(서비스 계정 JSON, **Supabase Edge Function Secret 에만**) → RS256 JWT → `https://oauth2.googleapis.com/token` → access token(캐시).
  - payload(data-only · 모든 값 문자열): `{ type:"call", roomId, senderName(DB display_name), senderId, title, body, ts }` · `android: { priority:"high", ttl:"35s", collapse_key:"wonil_call" }`.
  - `404 NOT_FOUND`/`UNREGISTERED`·`400 INVALID_ARGUMENT` 응답 토큰은 `wonilpro_fcm_tokens` 에서 자동 삭제(`fcmPruned`). 응답: `{ ok:true, sent, failed, pruned, fcmSent, fcmFailed, fcmPruned }` (토큰·키 없음).
  - `FIREBASE_SERVICE_ACCOUNT_JSON` 이 없거나 잘못되면 FCM 만 건너뛰고 Web Push 는 정상 발송.
- **웹 (`chat_widget.js`·`chat_widget.css`·`index.html`, `?v=app1`)**:
  - 로그인 후 4곳에 `📱 안드로이드 앱 받기` 버튼: 포털 상단 헤더(`#wonilAppBtnDesktop`) · 모바일 ☰ 메뉴(`#wonilAppBtnMobile` + 안내문구) · 어드민 헤더(`#wonilAppBtnAdmin`) · 채팅 패널(`#wonilAppBtnChat`). 모두 `hidden` 기본값 · 로그인 전 화면(`#loginGate` 밖)에는 렌더링되지 않는다.
  - 클릭 → `wonilpro_app_releases` 현재 행 조회 → `sb.storage.from('wonilpro-app-releases').createSignedUrl(row.storage_path, 300, { download: fileName })` → `<a download>` 클릭 다운로드 → 설치 3단계 안내 토스트(`내려받은 wonilpro-app-v1.0.0.apk를 눌러 설치 → '출처를 알 수 없는 앱 설치' 허용 → 완료`). 버전·용량·게시일은 DB 행에서 동적 표기.
  - 오류 처리: 세션/401 → 로그인 안내, 403/정책 거부 → `검토자 권한이 필요합니다`, 404/행 없음 → `배포 파일을 준비 중입니다`.
  - **안드로이드 앱 브리지**: `window.WonilAndroid`(호환 alias `window.WonilNative`) — `getFcmToken()`, `getAppVersion()`, `isRinging()`, `hasNotificationPermission()`, `ensureNotificationPermission()`. 로그인 후 자동으로 FCM 토큰을 `wonilpro_fcm_tokens` 에 upsert(`onConflict:'fcm_token'`, 본인 행) → 사용자는 로그인 + 알림 허용 1번이면 끝. `wonil-native-fcm-token` 토큰 갱신 이벤트, `wonil-join-call`(알림 탭/딥링크) 이벤트로 확인 창 없이 해당 방 입장. `send-call-push` 요청에 `senderFcmToken` 포함(발신 기기 제외). 앱 안에서는 `#wcPushRow` 가 `✅ 안드로이드 앱 알림 켜짐`(비활성)으로 바뀌고, 네이티브 수신 화면이 울리는 중(`isRinging()`)에는 웹 벨소리를 중복 재생하지 않는다.
- **앱 (`enterpath1/wonilpro-android`)**: Capacitor 7 · `appId com.wonilpro.app` · `appName 원일 프로젝트` · `server.url https://wonilpro.com`(cleartext false · allowNavigation `wonilpro.com`, `*.wonilpro.com`) · WebView 마이크/카메라(Capacitor `BridgeWebChromeClient` · CAMERA/RECORD_AUDIO) · `res/raw/wonil_call_ring.mp3`(30초 합성 벨) · `WonilChannels`(`wonil_call_ring_v1`·`wonil_call_ring_silent_v1`·`wonil_chat_alert`·`wonil_messages`) · `WonilMessagingService` · `IncomingCallActivity`(잠금화면 위 · 벨 반복 · 30초 자동 종료) · `CallActionReceiver` · `MainActivity`(딥링크 `wonilpro://join?room=`, Android 13+ `POST_NOTIFICATIONS` 자동 요청, JS 브리지).
- **검증**: `work_wonilpro/verify_wonilpro_android_app.py`(ALL PASS) · `work_wonilpro/send_call_push.test.ts` Deno 11 tests PASS(FCM RS256·OAuth 캐시·messages:send·senderFcmToken 제외·무효 토큰 prune 포함) · `verify_wonilpro_push.py`/`verify_wonilpro_call_fix.py`/`verify_wonilpro_call_ring.py`/`verify_wonilpro_webrtc.py`/`verify_mic_fix_mock.py`/`audit_security.py` ALL PASS.

## 14. 통화 종료 후 벨·챌린지 로고송 계속 재생 수정 — `?v=ringfix1` (2026-12-22 저녁)

- **원인**: ① `teardownCall()`(나가기·모달 닫기·끊기)이 `stopIncomingCall()`를 부르지 않아 통화 중 떠 있던 수신 벨·로고송이 끊은 뒤에도 계속 재생됐고, ② 받는 기기(다른 탭·다른 기기)는 발신자가 통화를 끊어도 알 방법이 없어 30초 타임아웃까지 벨·로고송이 계속 울렸다. ③ 1.4초 지연 타이머·비동기 `audio.play()` then 이 정지 뒤 뒤늦게 실행될 레이스 가드가 없었다.
- **수정 (`chat_widget.js` · `index.html` `?v=ringfix1`)**:
  - `incoming.gen` 세대 번호(`bumpIncomingGen`) — `clearIncomingAudio()`에서 gen++ 후 지연 타이머(`bellDoneTimer`)·`audio.play().then`·폴백 루프·진동 인터벌이 모두 세대를 확인(정지 뒤 지연 재생 0). `clearIncomingAudio` = pause + currentTime 0 + `removeAttribute('src')` + `load()` + 오실레이터 stop.
  - `stopIncomingCall()`: `incoming.active=false`를 먼저 내리고, 타이머·오디오·진동·배너·알림·ring 채널 정리 + `nativeStopRing()`. `joinCall`(참여)·`teardownCall`(끊기·나가기·closeCallModal)·`hardReset`·로그아웃·`pagehide`·`beforeunload`·`visibilitychange`(통화 모달 열림 상태) 모두에서 호출.
  - **같은 브라우저 다른 탭**: `BroadcastChannel('wonilpro-call-sync')`(+ localStorage `wonilpro_call_sync` 폴백) — 한 탭이 통화에 입장(`wonil-call-joined`)하거나 종료(`wonil-call-ended`)하면 다른 탭의 수신 벨·로고송 즉시 정지.
  - **다른 기기(원격)**: 방별 Realtime broadcast 채널 `wonilpro-ring:<roomId>` — 수신 기기는 `triggerIncomingCall()`에서 구독하고 `call-end` 수신 시 `stopIncomingCall()`, 통화 중인 기기는 `joinCall()`에서 구독하고 `teardownCall()`에서 `call-end`를 브로드캐스트(같은 방을 구독한 모든 벨 정지). 새 Supabase 테이블·함수 없음(기존 Realtime broadcast 재사용).
  - **안드로이드 앱**: `WonilAndroid.stopRing()` 브리지(없는 구버전 APK는 조용히 무시) — 웹이 정지할 때 네이티브 `IncomingCallActivity` 벨·진동도 종료. `enterpath1/wonilpro-android` 커밋 `d24db64`(`WonilBridge.stopRing()` @JavascriptInterface · `IncomingCallActivity.finishActive()`가 `stopRing()` 후 `finish()`). **이 브리지 개선은 APK 재빌드·재배포 후 반영**되며, 웹 수정은 앱 WebView(server.url https://wonilpro.com)에 즉시 적용된다.
- **검증**: `work_wonilpro/verify_wonilpro_ring_stop.py`(45 PASS: 0.5초 지연 타이머 중 끊기 · 로고송 2초 참여 · 통화 중 새 벨→나가기 · pagehide · 다른 탭 입장 · 다른 기기 원격 종료 · 네이티브 브리지 stopRing · 콘솔 에러 0) · 회귀 `verify_wonilpro_call_ring.py`(67) · `verify_wonilpro_call_fix.py`(41) · `verify_wonilpro_webrtc.py`(63) · `verify_wonilpro_push.py`(44) · `verify_wonilpro_android_app.py` · `audit_security.py` ALL PASS. 커밋 `8245065` · GitHub Pages `built` · 라이브 `chat_widget.js` sha256 `d4193528…` 일치.

## 15. 잠긴 폰 깨우기 · 통화 중 화면 꺼짐 방지 · 앱 배지 정리 — `?v=wakefix2` · Android `v1.0.1` (2026-12-22 밤)

- **제보**: "상대의 폰이 참여자의 폰이 잠겨 있으면 안 돼." + 삼성 홈 화면 `WONIL PROJE...` 아이콘 주황색 배지 `2`가 다 읽은 뒤에도 안 사라짐.
- **웹 (`chat_widget.js` · `index.html` `?v=wakefix2`, 커밋 `4449e2b` → `f579994`)**:
  - **통화 중 화면 꺼짐 방지(Screen Wake Lock)**: `wakeLockState { sentinel, requesting, nativeOn }` · `wakeLockSupported()` · `requestCallWakeLock()`( `navigator.wakeLock.request('screen')`, 실패/거부는 Promise.catch로 조용히 무시) · `releaseCallWakeLock()`(release 후 sentinel null).
    - `joinCall()`에서 요청(이미 같은 방 입장 중이면 재요청), `teardownCall()`(나가기·끊기·closeCallModal)과 `pagehide`에서 반드시 해제.
    - `document.visibilitychange`(다시 보임) → 통화 중(`call.active`)이면 자동 재요청(숨김 시 브라우저가 자동 해제하므로). sentinel 'release' 이벤트에서 상태 정리.
    - 미지원 브라우저(`navigator.wakeLock` 없음)·요청 거부 시에도 통화는 그대로 진행(콘솔 에러 0).
  - **안드로이드 앱 브리지**: `WonilAndroid.setKeepScreenOn(true/false)` — `requestCallWakeLock`에서 true, `releaseCallWakeLock`에서 nativeOn 일 때만 false(구버전 APK는 `typeof b.setKeepScreenOn === 'function'` 가드로 조용히 무시). `getCallState().wakeLock` 디버그 필드 추가.
  - **홈 화면 배지 정리**: `markVisibleRead()` → `clearAppBadgeSafe()` → `navigator.clearAppBadge()`(미지원 조용히 무시).
- **안드로이드 (`enterpath1/wonilpro-android` — `v1.0.1`, `versionCode 2`, 커밋 `99553a8` · `7180143` · `d584195`)**:
  - `WonilBridge.setKeepScreenOn(boolean)` (`@JavascriptInterface`) → UI 스레드 `MainActivity.setKeepScreenOnFlag(on)` → `FLAG_KEEP_SCREEN_ON` 켜기/끄기(통화 종료 시 잠금 화면 위 표시도 원상복구).
  - `MainActivity` 통화 딥링크(`wonilpro://join?room=`) 수신 시 `showOverLockScreenForCall()` — `setShowWhenLocked(true)` + `setTurnScreenOn(true)` + `FLAG_KEEP_SCREEN_ON`, 스와이프(비보안) 잠금만 `requestDismissKeyguard`, PIN·패턴·지문(보안) 잠금은 인증 팝업 없이 잠금 화면 위 통화 화면 유지(구버전 API는 `FLAG_SHOW_WHEN_LOCKED | FLAG_TURN_SCREEN_ON | FLAG_DISMISS_KEYGUARD`).
  - `IncomingCallActivity.showOverLockScreen()` 도 `km.isKeyguardLocked() && !km.isKeyguardSecure()` 일 때만 `requestDismissKeyguard` — 보안 잠금에서 PIN 팝업이 수신 화면을 가리지 않게.
  - `MainActivity.onResume()` → `clearNotificationsForBadge()` → `NotificationManager.cancelAll()`(단 `IncomingCallActivity.isActive()` 울리는 중이면 유지) — 앱을 열면 홈 화면 아이콘 배지 숫자가 사라짐.
  - `d24db64`의 `stopRing()` 브리지도 이 빌드에 포함. CI `.github/workflows/build-android.yml` `APP_VERSION 1.0.1` / `APP_VERSION_CODE 2`(커밋 `7180143`, GitHub App `workflows` 권한 제한으로 브라우저 UI로 커밋).
- **배포**: CI run `51053709782` **success**(서명 인증서 SHA-256 `A3:E2:28:9C:…:1B:6B:C6`, 이전과 동일) → APK **4,850,407 bytes** · SHA-256 **`38369c75ce9b8abf91b6d0d3639907cf869e655050b62ac54c6fa631614ff3b2`** · 매니페스트 `versionCode 2` / `versionName 1.0.1` · dex에 `setKeepScreenOn`·`showOverLockScreenForCall`·`isKeyguardSecure`·`clearNotificationsForBadge`·`stopRing` 확인.
  - Supabase(`boosteron`/`xittyrsqdfuafomavxry`) 비공개 버킷 `wonilpro-app-releases/wonilpro-latest.apk` 교체(4,850,407 bytes) · `public.wonilpro_app_releases` 새 행 `1189f239-8283-4c6b-ba04-130e5ea954a9`(platform android · version 1.0.1 · version_code 2 · file_name `wonilpro-app-v1.0.1.apk` · size 4850407 · sha256 `38369c75…ff3b2` · is_current true · notes `v1.0.1 — 잠긴 폰 깨우기… 앱 열면 배지 숫자 정리`) → 기존 1.0.0 행(`a07d6616…`)은 is_current false(백업 `backups/2026-12-22-wonilpro-wakelock/wonilpro_app_releases_backup_before_v1.0.1.json`).
  - 라이브 확인: `wonilpro.com` 로그인 → `📱 안드로이드 앱 받기`(안내문구 `APK · v1.0.1 · 4.6MB …`) → `wonilpro-app-v1.0.1.apk` 실제 다운로드 4,850,407 bytes · SHA-256 일치(`downloads/wonilpro-app-v1.0.1-2.apk`). GitHub Pages `built` — 라이브 `index.html`·`chat_widget.js` 해시 로컬과 일치.
- **검증**: 신규 `work_wonilpro/verify_wonilpro_wake_lock.py` **ALL PASS**(정적 + Mock Supabase 브라우저 7케이스: join 요청·sentinel 해제 후 visibility 재요청·teardown 해제·pagehide 해제·미지원/거부/구버전 APK 무오류, 배지 정리 정적 포함) · 회귀 `verify_wonilpro_ring_stop.py`·`verify_wonilpro_call_fix.py`·`verify_wonilpro_call_ring.py`·`verify_wonilpro_webrtc.py`·`verify_wonilpro_push.py`·`verify_wonilpro_android_app.py`·`audit_security.py` ALL PASS. 백업 `backups/2026-12-22-wonilpro-wakelock/`.
- **실기기 확인 필요**: Android 14+ 에서 `사용하지 않는 앱의 전체 화면 알림 허용`(앱 정보 → 알림 → 전체 화면 알림)이 켜져 있어야 잠금 화면 전체 화면 수신이 뜬다(꺼져 있으면 heads-up 알림으로 폴백). 삼성 `배터리 → 제한 없음` 권장. 잠금 화면 '참여하기' → 통화 화면 전환·통화 중 화면 유지·앱 열면 배지 0 은 실제 폰에서 한 번 확인.

## 16. 브라우저 탭 깜빡임 알림 (새 메시지 · 영상 회의 호출) — `?v=tabblink1` (2026-12-23 새벽)

- **요청**: "페이지를 8개 열었는데 … 원일 프로에서만 깜빡깜빡이게 만들어줘." — 새 채팅 메시지·영상 회의 호출이 오면 브라우저 상단의 wonilpro.com 탭이 눈에 띄게 점멸.
- **웹 (`chat_widget.js` · `index.html` `?v=tabblink1`)**:
  - 원본 저장: `captureOriginalIcons()` 가 로드 시 `document.title`(=`BASE_TITLE`)과 모든 `link[rel~="icon"]`(favicon.svg · favicon-32.png)의 원래 `href` 속성값을 저장. apple-touch-icon 은 건드리지 않는다.
  - `startTabBlink(mode, count)` / `stopTabBlink()` / `syncTabBlink()` — 제목과 파비콘을 번갈아 점멸.
    - **새 메시지(800ms)**: `🔴 (${count}) 새 메시지!` ↔ 원본 제목 · Canvas 32×32 PNG data URL(**선명한 빨간 원 #ff1a1a + 흰 테두리 + 흰 숫자**) ↔ 원본 파비콘. `document.hidden` 이거나 채팅 패널이 닫혀 있을 때 `st.unread > 0` 이면 `applyUnreadUI()` → `syncTabBlink()` 가 유지·갱신.
    - **영상 회의 호출(500ms · 최우선)**: `📞 영상 회의 호출! · 원본` ↔ `🔴 통화 요청!` · 네온 레드/주황 원 + 흰 수화기 파비콘 ↔ 원본. `triggerIncomingCall()` 에서 시작, 열린 탭·백그라운드 탭 모두 수락/거절/원격 종료 전까지 점멸.
  - 복원: `stopTabBlink()` 가 원래 `href` 를 요소별로 정확히 되돌리고 `document.title = BASE_TITLE` 복원. `setTitle()` 은 깜빡임 중 제목을 덮지 않는다.
  - 종료 경로: `markVisibleRead()`(패널 열어 읽음) · `stopIncomingCall()`(수락/거절/원격 종료/닫기 → 안 읽은 메시지가 남아 있으면 메시지 깜빡임으로 전환) · `visibilitychange` · `window focus` · `pagehide` · `beforeunload`(타이머 정리).
  - CSP: 기존 `img-src 'self' data: blob:` 로 data URL 파비콘 허용 — CSP·외부 도메인 변경 없음. 새 Supabase 테이블·함수 없음.
- **검증**: 신규 `work_wonilpro/verify_wonilpro_tab_blink.py` **ALL PASS**(정적 10 + 브라우저 30: 백그라운드 메시지 800ms 제목·파비콘 교대·PNG 픽셀 · 2번째 메시지 숫자 갱신 · 영상 호출 500ms 우선 전환 · 열린 탭에서도 호출 유지 · 수신 닫기 후 메시지 깜빡임 전환 · 패널 열어 읽으면 즉시 원본 복원·타이머 누수 0 · 보이는 탭+패널 닫힘 · focus · pagehide/beforeunload · 같은 계정 다른 기기 호출, 콘솔 에러 0 · 실서버 요청 0) · 회귀 `verify_wonilpro_wake_lock.py` · `verify_wonilpro_ring_stop.py` · `verify_wonilpro_call_ring.py` · `verify_wonilpro_call_fix.py` · `verify_wonilpro_push.py` · `verify_wonilpro_webrtc.py` · `audit_security.py` ALL PASS. 백업 `backups/2026-12-23-wonilpro-tab-blink/`.
