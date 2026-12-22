// =============================================================================
// Supabase Edge Function: create-wonilpro-user
//  - 원일 프로젝트(wonilpro.com) 관리자(admin)가 새 로그인 계정(아이디·비밀번호)을 즉시 발급한다.
//  - 보안:
//      1) 호출자 Authorization: Bearer <access_token> 를 Supabase Auth getUser() 로 검증 (401)
//      2) service_role 서버 클라이언트로 wonilpro_profiles 에서 호출자가 role='admin' & status='active' 인지 재검증 (403)
//      3) 입력값 검증 후 auth.admin.createUser(email_confirm:true) + wonilpro_profiles 등록
//  - 서버 전용 키(SUPABASE_SERVICE_ROLE_KEY)는 Deno.env 로만 읽고 응답·로그 어디에도 남기지 않는다.
//  - 비밀번호는 응답이나 로그에 절대 남기지 않는다.
// =============================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const ALLOWED_ORIGINS = new Set([
  "https://wonilpro.com",
  "https://www.wonilpro.com",
  "https://enterpath1.github.io",
]);

const AUTH_EMAIL_DOMAIN = "wonilpro.com";
const LOGIN_ID_RE = /^[a-z0-9._-]{3,32}$/;

function corsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
  };
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers["Access-Control-Allow-Origin"] = origin;
  }
  return headers;
}

function jsonResponse(body: unknown, status: number, origin: string | null): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      ...corsHeaders(origin),
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

Deno.serve(async (req) => {
  const origin = req.headers.get("Origin");

  // CORS preflight
  if (req.method === "OPTIONS") {
    if (origin && !ALLOWED_ORIGINS.has(origin)) {
      return jsonResponse({ ok: false, error: "허용되지 않은 출처에서의 요청입니다." }, 403, origin);
    }
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  if (req.method !== "POST") {
    return jsonResponse({ ok: false, error: "POST 요청만 허용됩니다." }, 405, origin);
  }

  // 브라우저에서 온 요청이 허용된 사이트가 아니면 거부 (curl 등 Origin 없는 서버 간 호출은 아래 인증 검증으로 통제)
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return jsonResponse({ ok: false, error: "허용되지 않은 출처에서의 요청입니다." }, 403, origin);
  }

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
  const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    console.error("[create-wonilpro-user] server env missing");
    return jsonResponse({ ok: false, error: "서버 설정 오류로 계정을 발급할 수 없습니다." }, 500, origin);
  }

  // 1) 호출자 토큰 검증
  const authHeader = req.headers.get("Authorization") ?? "";
  const token = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : "";
  if (!token) {
    return jsonResponse({ ok: false, error: "로그인이 필요합니다. 다시 로그인해 주세요." }, 401, origin);
  }

  const supabaseAdmin = createClient(SUPABASE_URL, SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: userData, error: userErr } = await supabaseAdmin.auth.getUser(token);
  const caller = userData?.user;
  if (userErr || !caller) {
    return jsonResponse({ ok: false, error: "로그인이 필요합니다. 다시 로그인해 주세요." }, 401, origin);
  }

  // 2) 서버 측 관리자 권한 검증 (클라이언트가 보낸 값은 신뢰하지 않음)
  const { data: callerProfile, error: profileErr } = await supabaseAdmin
    .from("wonilpro_profiles")
    .select("user_id, role, status")
    .eq("user_id", caller.id)
    .maybeSingle();

  if (profileErr) {
    console.error("[create-wonilpro-user] caller profile lookup failed:", profileErr.message);
    return jsonResponse({ ok: false, error: "권한을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요." }, 500, origin);
  }
  if (!callerProfile || callerProfile.role !== "admin" || callerProfile.status !== "active") {
    return jsonResponse(
      { ok: false, error: "관리자 권한이 있는 활성 계정만 새 계정을 발급할 수 있습니다." },
      403,
      origin,
    );
  }

  // 3) 입력 검증
  let body: Record<string, unknown> | null = null;
  try {
    body = await req.json();
  } catch {
    body = null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return jsonResponse({ ok: false, error: "요청 형식이 올바르지 않습니다." }, 400, origin);
  }

  const loginId = String(body.loginId ?? "").replace(/\s+/g, "").toLowerCase();
  const displayName = String(body.displayName ?? "").trim();
  const position = String(body.position ?? "").trim();
  const password = typeof body.password === "string" ? body.password : "";
  const role = body.role === undefined || body.role === null || body.role === ""
    ? "viewer"
    : String(body.role);

  if (!LOGIN_ID_RE.test(loginId)) {
    return jsonResponse(
      { ok: false, error: "아이디는 영문 소문자·숫자·점(.)·밑줄(_)·하이픈(-)으로 3~32자여야 합니다." },
      400,
      origin,
    );
  }
  if (!displayName) {
    return jsonResponse({ ok: false, error: "이름/표시명을 입력해 주세요." }, 400, origin);
  }
  if (displayName.length > 80) {
    return jsonResponse({ ok: false, error: "이름/표시명은 80자 이하로 입력해 주세요." }, 400, origin);
  }
  if (position.length > 40) {
    return jsonResponse({ ok: false, error: "직급은 40자 이하로 입력해 주세요." }, 400, origin);
  }
  if (password.length < 6) {
    return jsonResponse({ ok: false, error: "초기 비밀번호는 6자 이상이어야 합니다." }, 400, origin);
  }
  if (password.length > 128) {
    return jsonResponse({ ok: false, error: "초기 비밀번호는 128자 이하로 입력해 주세요." }, 400, origin);
  }
  if (role !== "viewer" && role !== "admin") {
    return jsonResponse(
      { ok: false, error: "권한은 검토자(viewer) 또는 관리자(admin)만 선택할 수 있습니다." },
      400,
      origin,
    );
  }

  const email = `${loginId}@${AUTH_EMAIL_DOMAIN}`;

  // 4) Supabase Auth 계정 생성 (이메일 인증 자동 완료 → 바로 로그인 가능)
  const { data: created, error: createErr } = await supabaseAdmin.auth.admin.createUser({
    email,
    password,
    email_confirm: true,
    user_metadata: { display_name: displayName },
  });

  if (createErr || !created?.user) {
    const msg = String(createErr?.message ?? "").toLowerCase();
    const code = String((createErr as { code?: string } | null)?.code ?? "");
    if (
      code === "email_exists" ||
      code === "user_already_exists" ||
      msg.includes("already been registered") ||
      msg.includes("already exists") ||
      msg.includes("duplicate")
    ) {
      return jsonResponse({ ok: false, error: `이미 존재하는 아이디입니다: ${loginId}` }, 409, origin);
    }
    if (msg.includes("password") || msg.includes("weak")) {
      return jsonResponse(
        { ok: false, error: "비밀번호 조건을 만족하지 않습니다. 더 안전한 비밀번호를 입력해 주세요." },
        400,
        origin,
      );
    }
    if (msg.includes("email") && msg.includes("invalid")) {
      return jsonResponse({ ok: false, error: "아이디 형식이 올바르지 않습니다." }, 400, origin);
    }
    console.error("[create-wonilpro-user] createUser failed:", createErr?.message);
    return jsonResponse({ ok: false, error: "계정을 생성하지 못했습니다. 잠시 후 다시 시도해 주세요." }, 500, origin);
  }

  // 5) wonilpro_profiles 등록 (실패 시 방금 만든 Auth 계정을 정리해 반쪽 계정이 남지 않게 함)
  const { error: profileUpsertErr } = await supabaseAdmin
    .from("wonilpro_profiles")
    .upsert(
      {
        user_id: created.user.id,
        email,
        display_name: displayName,
        position,
        role,
        status: "active",
      },
      { onConflict: "user_id" },
    );

  if (profileUpsertErr) {
    console.error("[create-wonilpro-user] profile upsert failed:", profileUpsertErr.message);
    try {
      await supabaseAdmin.auth.admin.deleteUser(created.user.id);
    } catch (_cleanupErr) {
      // 정리 실패는 로그에 남기지 않고 응답만 반환
    }
    return jsonResponse(
      { ok: false, error: "계정 권한 정보를 저장하지 못해 발급을 취소했습니다. 다시 시도해 주세요." },
      500,
      origin,
    );
  }

  // 비밀번호는 응답에 포함하지 않는다.
  return jsonResponse(
    {
      ok: true,
      user: {
        id: created.user.id,
        loginId,
        email,
        displayName,
        position,
        role,
        status: "active",
      },
    },
    201,
    origin,
  );
});
