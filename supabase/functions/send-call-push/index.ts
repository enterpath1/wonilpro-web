// =============================================================================
// Supabase Edge Function: send-call-push
//  - 원일 프로젝트(wonilpro.com) 영상 회의가 개설되면, 꺼진 화면·닫힌 브라우저에도
//    도착하는 OS 웹 푸시(Web Push · VAPID · RFC 8291 aes128gcm)를 활성 구독 기기로 발송한다.
//  - 보안:
//      1) 호출자 Authorization: Bearer <access_token> 를 Supabase Auth getUser() 로 검증 (401)
//      2) service_role 서버 클라이언트로 wonilpro_profiles 에서 호출자가
//         status='active' & role in ('viewer','admin') 인지 재검증 (403)
//      3) roomId 는 ^WonilRoom-[A-Za-z0-9_-]{8,40}$ 화이트리스트만 허용 (400)
//      4) 발신자 표시 이름은 DB wonilpro_profiles.display_name 에서만 가져온다 (클라이언트 문자열 신뢰 금지)
//      5) senderEndpoint 와 일치하는 기기(발신 탭 자신)만 제외 → 같은 계정의 다른 기기·다른 사용자 기기에는 발송
//      6) 푸시 서비스 호스트(Google FCM · Apple · Mozilla · Microsoft WNS) https 만 발송 (SSRF 차단)
//      7) 404 / 410 응답을 받은 만료 구독은 DB에서 자동 삭제
//      8) 응답·로그에 endpoint·키·비밀값을 남기지 않는다 → 응답은 { ok, sent, failed, pruned } 뿐
//  - 비밀값(SUPABASE_SERVICE_ROLE_KEY · VAPID_PRIVATE_KEY)은 Deno.env 로만 읽는다.
//    VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY(32바이트 base64url) / VAPID_SUBJECT(mailto:...) 는
//    Supabase Edge Function Secret 으로 등록한다. (프론트엔드에는 공개키만 둔다)
// =============================================================================

import { createClient } from "npm:@supabase/supabase-js@2";

const ALLOWED_ORIGINS = new Set([
  "https://wonilpro.com",
  "https://www.wonilpro.com",
  "https://enterpath1.github.io",
]);

const ROOM_RE = /^WonilRoom-[A-Za-z0-9_-]{8,40}$/;
const PUSH_TABLE = "wonilpro_push_subscriptions";
const PROFILE_TABLE = "wonilpro_profiles";
const MAX_SUBSCRIPTIONS = 500;
const PUSH_TTL_SECONDS = 300;

// 웹 푸시 서비스(브라우저 푸시 엔드포인트) 공식 호스트만 발송 허용
const PUSH_ENDPOINT_HOST_SUFFIXES = [
  ".googleapis.com",             // fcm.googleapis.com (Chrome · Edge · Android · iOS Chrome)
  ".push.apple.com",             // web.push.apple.com (Safari · iOS 홈 화면 PWA)
  ".push.services.mozilla.com",  // updates.push.services.mozilla.com (Firefox)
  ".notify.windows.com",         // wns2-*.notify.windows.com (Windows)
];

const encoder = new TextEncoder();

// ── 공통 유틸 ────────────────────────────────────────────────────────────────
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

function toBuf(u: Uint8Array): ArrayBuffer {
  const out = new Uint8Array(u.length);
  out.set(u);
  return out.buffer;
}

function concatBytes(...arrs: Uint8Array[]): Uint8Array {
  let total = 0;
  for (const a of arrs) total += a.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const a of arrs) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

export function b64urlEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array {
  const norm = s.replace(/-/g, "+").replace(/_/g, "/");
  const padded = norm + "=".repeat((4 - (norm.length % 4)) % 4);
  const bin = atob(padded);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

export function isAllowedPushEndpoint(endpoint: string): boolean {
  try {
    const u = new URL(endpoint);
    if (u.protocol !== "https:") return false;
    const host = u.hostname.toLowerCase();
    return PUSH_ENDPOINT_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix));
  } catch {
    return false;
  }
}

// ── Web Push 암호화 (RFC 8291 aes128gcm) ─────────────────────────────────────
async function hkdfSha256(
  ikm: Uint8Array,
  salt: Uint8Array,
  info: Uint8Array,
  lengthBytes: number,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", toBuf(ikm), "HKDF", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: toBuf(salt), info: toBuf(info) },
    key,
    lengthBytes * 8,
  );
  return new Uint8Array(bits);
}

/**
 * RFC 8291 + RFC 8188(aes128gcm) 단일 레코드 암호화 본문을 만든다.
 *  - uaPublic  : 구독의 p256dh (65바이트 비압축 P-256 공개키)
 *  - authSecret: 구독의 auth (16바이트)
 *  - 반환       : salt(16) || rs(4) || idlen(1)=65 || as_public(65) || ciphertext(＋16바이트 태그)
 */
export async function encryptPushPayload(
  payload: Uint8Array,
  uaPublic: Uint8Array,
  authSecret: Uint8Array,
): Promise<Uint8Array> {
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("invalid p256dh key");
  const eph = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    true,
    ["deriveBits"],
  );
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const uaKey = await crypto.subtle.importKey(
    "raw",
    toBuf(uaPublic),
    { name: "ECDH", namedCurve: "P-256" },
    false,
    [],
  );
  const ecdhSecretBits = await crypto.subtle.deriveBits(
    { name: "ECDH", public: uaKey },
    eph.privateKey,
    256,
  );
  const ecdhSecret = new Uint8Array(ecdhSecretBits);

  // key_info = "WebPush: info" || 0x00 || ua_public || as_public
  const keyInfo = concatBytes(encoder.encode("WebPush: info\0"), uaPublic, asPublic);
  const ikm = await hkdfSha256(ecdhSecret, authSecret, keyInfo, 32);

  const salt = crypto.getRandomValues(new Uint8Array(16));
  const cek = await hkdfSha256(ikm, salt, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
  const nonce = await hkdfSha256(ikm, salt, encoder.encode("Content-Encoding: nonce\0"), 12);

  const recordSize = 4096;
  // aes128gcm 마지막 레코드 구분자 0x02
  const plaintext = concatBytes(payload, new Uint8Array([2]));
  const aesKey = await crypto.subtle.importKey("raw", toBuf(cek), "AES-GCM", false, ["encrypt"]);
  const ciphertext = new Uint8Array(
    await crypto.subtle.encrypt({ name: "AES-GCM", iv: toBuf(nonce) }, aesKey, toBuf(plaintext)),
  );

  const header = new Uint8Array(16 + 4 + 1 + asPublic.length);
  header.set(salt, 0);
  new DataView(header.buffer).setUint32(16, recordSize, false);
  header[20] = asPublic.length;
  header.set(asPublic, 21);
  return concatBytes(header, ciphertext);
}

// ── VAPID (RFC 8292 ES256 JWT) ───────────────────────────────────────────────
interface VapidEnv {
  publicKey: string;
  privateKey: string;
  subject: string;
}

let vapidKeyCache: { publicKey: string; key: CryptoKey } | null = null;

async function getVapidSigningKey(publicKeyB64: string, privateKeyB64: string): Promise<CryptoKey> {
  if (vapidKeyCache && vapidKeyCache.publicKey === publicKeyB64) return vapidKeyCache.key;
  const pub = b64urlDecode(publicKeyB64);
  const d = b64urlDecode(privateKeyB64);
  if (pub.length !== 65 || pub[0] !== 4) throw new Error("invalid VAPID public key");
  if (d.length !== 32) throw new Error("invalid VAPID private key");
  const jwk = {
    kty: "EC",
    crv: "P-256",
    x: b64urlEncode(pub.slice(1, 33)),
    y: b64urlEncode(pub.slice(33, 65)),
    d: b64urlEncode(d),
    ext: true,
  };
  const key = await crypto.subtle.importKey(
    "jwk",
    jwk,
    { name: "ECDSA", namedCurve: "P-256" },
    false,
    ["sign"],
  );
  vapidKeyCache = { publicKey: publicKeyB64, key };
  return key;
}

export async function makeVapidAuthorization(endpoint: string, env: VapidEnv, nowSec?: number): Promise<string> {
  const aud = new URL(endpoint).origin;
  const iat = Math.floor((nowSec != null ? nowSec : Date.now() / 1000));
  const header = b64urlEncode(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64urlEncode(encoder.encode(JSON.stringify({
    aud,
    exp: iat + 12 * 3600,
    sub: env.subject,
  })));
  const signingInput = encoder.encode(`${header}.${claims}`);
  const key = await getVapidSigningKey(env.publicKey, env.privateKey);
  const sig = new Uint8Array(
    await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, toBuf(signingInput)),
  );
  return `vapid t=${header}.${claims}.${b64urlEncode(sig)}, k=${env.publicKey}`;
}

// ── 단일 구독으로 푸시 발송 ──────────────────────────────────────────────────
interface PushSubscriptionRow {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
}

export interface PushSendResult {
  status: number;
  ok: boolean;
  expired: boolean;
}

export async function sendPushToSubscription(
  sub: PushSubscriptionRow,
  payloadJson: string,
  vapid: VapidEnv,
): Promise<PushSendResult> {
  const uaPublic = b64urlDecode(sub.p256dh);
  const authSecret = b64urlDecode(sub.auth);
  const body = await encryptPushPayload(encoder.encode(payloadJson), uaPublic, authSecret);
  const authorization = await makeVapidAuthorization(sub.endpoint, vapid);
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/octet-stream",
      "Content-Encoding": "aes128gcm",
      "TTL": String(PUSH_TTL_SECONDS),
      "Urgency": "high",
      "Authorization": authorization,
    },
    body: toBuf(body),
  });
  try {
    await res.arrayBuffer();
  } catch {
    // 본문은 사용하지 않는다
  }
  const status = res.status;
  return {
    status,
    ok: status >= 200 && status < 300,
    expired: status === 404 || status === 410,
  };
}

// ── HTTP 핸들러 ──────────────────────────────────────────────────────────────
export async function handleRequest(req: Request): Promise<Response> {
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

  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return jsonResponse({ ok: false, error: "허용되지 않은 출처에서의 요청입니다." }, 403, origin);
  }

  const SUPABASE_URL = Deno.env.get("SUPABASE_URL") ?? "";
  const SERVICE_ROLE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
  const VAPID_PUBLIC_KEY = Deno.env.get("VAPID_PUBLIC_KEY") ?? "";
  const VAPID_PRIVATE_KEY = Deno.env.get("VAPID_PRIVATE_KEY") ?? "";
  const VAPID_SUBJECT = Deno.env.get("VAPID_SUBJECT") ?? "mailto:admin@wonilpro.com";

  if (!SUPABASE_URL || !SERVICE_ROLE_KEY) {
    console.error("[send-call-push] server env missing");
    return jsonResponse({ ok: false, error: "서버 설정 오류로 알림을 보낼 수 없습니다." }, 500, origin);
  }
  if (!VAPID_PUBLIC_KEY || !VAPID_PRIVATE_KEY) {
    console.error("[send-call-push] vapid env missing");
    return jsonResponse({ ok: false, error: "웹 푸시 키가 아직 설정되지 않았습니다." }, 500, origin);
  }

  // 1) 호출자 토큰 검증 (비로그인 401)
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

  // 2) 서버 측 활성 사용자 재검증 + 발신자 표시 이름은 DB 프로필에서만 (클라이언트 문자열 신뢰 금지)
  const { data: callerProfileRaw, error: profileErr } = await supabaseAdmin
    .from(PROFILE_TABLE)
    .select("user_id, role, status, display_name, email")
    .eq("user_id", caller.id)
    .maybeSingle();

  const callerProfile = callerProfileRaw as
    | { user_id?: string; role?: string; status?: string; display_name?: string | null; email?: string | null }
    | null;

  if (profileErr) {
    console.error("[send-call-push] caller profile lookup failed:", profileErr.message);
    return jsonResponse({ ok: false, error: "권한을 확인하지 못했습니다. 잠시 후 다시 시도해 주세요." }, 500, origin);
  }
  if (
    !callerProfile || callerProfile.status !== "active" ||
    (callerProfile.role !== "admin" && callerProfile.role !== "viewer")
  ) {
    return jsonResponse(
      { ok: false, error: "활성 계정만 영상 회의 알림을 보낼 수 있습니다." },
      403,
      origin,
    );
  }
  const callerName = (callerProfile.display_name || "").trim() ||
    String(callerProfile.email || "").split("@")[0] || "참가자";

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
  const roomId = typeof body.roomId === "string" ? body.roomId.trim() : "";
  if (!ROOM_RE.test(roomId)) {
    return jsonResponse({ ok: false, error: "올바른 영상 회의 방 ID가 아닙니다." }, 400, origin);
  }
  const senderEndpoint = typeof body.senderEndpoint === "string"
    ? body.senderEndpoint.trim().slice(0, 2048)
    : "";

  // 4) 전체 구독 조회 (service_role · RLS 우회) — 발신 기기(senderEndpoint)만 제외
  const { data: subsRaw, error: subsErr } = await supabaseAdmin
    .from(PUSH_TABLE)
    .select("id, endpoint, p256dh, auth")
    .limit(MAX_SUBSCRIPTIONS);

  if (subsErr) {
    console.error("[send-call-push] subscription lookup failed:", subsErr.message);
    return jsonResponse({ ok: false, error: "알림 구독 목록을 읽지 못했습니다." }, 500, origin);
  }

  const subs = (Array.isArray(subsRaw) ? subsRaw : []) as PushSubscriptionRow[];
  const targets = subs.filter((s) => s && s.endpoint && s.endpoint !== senderEndpoint);

  const payloadJson = JSON.stringify({
    title: "📹 WONIL PROJECT 영상 회의",
    body: `${callerName} 님이 영상 회의를 시작했어요. 탭해서 바로 참여하세요.`,
    roomId,
    callerName,
    url: `/?join=${encodeURIComponent(roomId)}`,
    ts: Date.now(),
  });

  const vapid: VapidEnv = {
    publicKey: VAPID_PUBLIC_KEY,
    privateKey: VAPID_PRIVATE_KEY,
    subject: VAPID_SUBJECT,
  };

  let sent = 0;
  let failed = 0;
  const expiredIds: string[] = [];

  for (const sub of targets) {
    if (!isAllowedPushEndpoint(sub.endpoint)) {
      failed += 1;
      continue;
    }
    try {
      const r = await sendPushToSubscription(sub, payloadJson, vapid);
      if (r.ok) {
        sent += 1;
      } else {
        failed += 1;
        if (r.expired) expiredIds.push(sub.id);
      }
    } catch (err) {
      failed += 1;
      // endpoint·키는 로그에 남기지 않는다
      console.warn("[send-call-push] delivery error:", (err as Error)?.name ?? "Error");
    }
  }

  // 5) 404 / 410 만료 구독 자동 정리
  let pruned = 0;
  if (expiredIds.length > 0) {
    const { error: delErr, count } = await supabaseAdmin
      .from(PUSH_TABLE)
      .delete({ count: "exact" })
      .in("id", expiredIds);
    if (delErr) {
      console.warn("[send-call-push] prune failed:", delErr.message);
    } else {
      pruned = typeof count === "number" ? count : expiredIds.length;
    }
  }

  console.log(
    `[send-call-push] caller=${caller.id} targets=${targets.length} sent=${sent} failed=${failed} pruned=${pruned}`,
  );
  return jsonResponse({ ok: true, sent, failed, pruned }, 200, origin);
}

// 로컬 단위 테스트(SEND_CALL_PUSH_TEST_MODE=1)에서는 서버를 띄우지 않고 export 만 사용한다.
if (!Deno.env.get("SEND_CALL_PUSH_TEST_MODE")) {
  Deno.serve(handleRequest);
}
