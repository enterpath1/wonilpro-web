/* ============================================================================
   WONIL PROJECT — 커뮤니케이션 채팅 위젯 (💬 공용 채팅 · 🔒 지정 채팅 1:1 비공개)
   ----------------------------------------------------------------------------
   · 이 파일은 로컬 미리보기(downloads/wonilpro-chat-preview/)용 초안입니다.
   · 실제 서버 모드(기본): Supabase Realtime(postgres_changes + Presence)로
       - wonilpro_chat_messages  : 메시지 SELECT / INSERT / (admin) DELETE
       - rpc wonilpro_chat_members()   : 활성 참여자 목록(이름·소속)
       - rpc wonilpro_chat_mark_read() : 읽음 표시(read_by에 내 uid 추가)
     를 사용합니다. chat_migration.sql 이 함께 적용되어야 동작합니다.
   · 미리보기 모드(?chat_preview=1): chat_preview_mock.js 의 예시 데이터만
     메모리에서 사용하며 실서버 Supabase에는 어떤 요청도 보내지 않습니다.
   ========================================================================== */
(function () {
  'use strict';

  var params = new URLSearchParams(window.location.search);
  var PREVIEW = false; // 실서버 배포본: 미리보기 목 파일(chat_preview_mock.js)은 올리지 않으므로 ?chat_preview=1 도 실서버 모드로 동작
  var ROOM = 'general';
  var TABLE = 'wonilpro_chat_messages';
  var CHANNEL = 'wonilpro-chat-general';
  // ── 🔒 지정 채팅 (1:1 비공개) — RLS 로 본인이 보낸/받은 메시지만 내려온다 ──────
  //  · wonilpro_dm_messages: SELECT(auth.uid() = sender_id OR recipient_id) · INSERT(sender_id = auth.uid()) · DELETE(sender_id = auth.uid())
  //  · Realtime postgres_changes 도 구독자 RLS(SELECT 정책)를 통과한 행만 전달된다.
  var DM_TABLE = 'wonilpro_dm_messages';
  var DM_CHANNEL_PREFIX = 'wonilpro-dm-';
  // ── ⌨️ 입력 중(typing) 표시 — Supabase Realtime Broadcast (DB 테이블·마이그레이션 0건) ──
  //  · 공용 채팅 : 전용 채널 'wonilpro-typing-public' · room_key = ROOM('general')
  //  · 지정 채팅 : 현재 선택한 상대와의 정렬된 room_key 채널 'wonilpro-typing-dm:<정렬 uid1>_<정렬 uid2>'
  //  · payload 는 { room_key, user_id, name, ts, typing } 최소 정보만 — 메시지 본문 절대 미포함
  var TYPING_EVENT = 'typing';
  var TYPING_PUBLIC_CHANNEL = 'wonilpro-typing-public';
  var TYPING_DM_CHANNEL_PREFIX = 'wonilpro-typing-dm:';
  var TYPING_THROTTLE_MS = 1200;   // input 이벤트 → typing:true 최소 전송 간격 (1.2초에 1번)
  var TYPING_IDLE_MS = 3000;       // 3초 동안 입력 없으면 typing:false 자동 전송
  var TYPING_TTL_MS = 3800;        // 수신 측 자동 소멸 (3.8초 — 네트워크가 끊겨도 자동으로 사라짐)
  var TYPING_TICK_MS = 500;        // 수신 맵 만료 검사 주기
  var BASE_TITLE = document.title;
  // ── ↗ [WONIL CHAT POPOUT] 채팅 팝아웃(별도 OS 창 · 듀얼 모니터용) ────────────
  //  · 본 창 헤더의 ↗ 버튼 → window.open('/?chat_popout=1', 'wonilpro_chat_popout',
  //      'popup=yes,width=430,height=720,resizable=yes,scrollbars=no') 로 진짜 OS 독립 창을 띄운다.
  //  · 같은 오리진이라 Supabase 로그인 세션(localStorage)을 그대로 공유 → 팝아웃 창은 body.wc-popout-mode 로
  //      포털 본문·헤더를 숨기고 채팅 패널만 100% 채운다. (DB 변경 0건)
  //  · 본 창 ↔ 팝아웃 창은 BroadcastChannel('wonilpro_chat_sync') 로 열림/닫힘/합치기를 동기화한다.
  var CHAT_POPOUT_PARAM = 'chat_popout';
  var CHAT_POPOUT_NAME = 'wonilpro_chat_popout';
  var CHAT_POPOUT_FEATURES = 'popup=yes,width=430,height=720,resizable=yes,scrollbars=no';
  var CHAT_SYNC_CHANNEL_NAME = 'wonilpro_chat_sync';
  var CHAT_SYNC_LS_KEY = 'wonilpro_chat_sync';      // BroadcastChannel 미지원 WebView 폴백 (storage 이벤트)
  var POPOUT_TITLE = '💬 커뮤니케이션 채팅 — WONIL PROJECT';
  var IS_POPOUT = (function () {
    try { return new URLSearchParams(window.location.search).get(CHAT_POPOUT_PARAM) === '1'; }
    catch (e) { return /[?&]chat_popout=1(?:&|$)/.test(window.location.search || ''); }
  })();
  // ── 🚨 브라우저 탭 깜빡임 알림 (새 메시지 · 영상 회의 호출) ──────────────────
  //  · 탭 8개를 열어 두어도 wonilpro.com 탭만 제목+파비콘을 번갈아 점멸시켜 눈에 띄게
  //  · 파비콘은 Canvas 로 그린 PNG data URL (CSP img-src 에 data: 허용됨) — 원본 파비콘 링크 href 는 따로 저장해 정확히 복원
  //  · 영상 회의 호출이 최우선(500ms) · 새 메시지(800ms) · 읽거나 통화가 끝나면 원본 제목·파비콘 복원
  var TAB_BLINK_MSG_INTERVAL_MS = 800;
  var TAB_BLINK_CALL_INTERVAL_MS = 500;
  var tabBlink = {
    active: false,
    mode: '',            // 'message' | 'call'
    count: 0,
    phase: 0,            // 0 = 켜짐(강조) · 1 = 원본
    timer: null,
    icons: [],           // [{ el, href }] href = 페이지 로드 당시 원래 href 속성값
    baseIconSrc: '',
    baseIconImg: null,
    baseIconReady: false,
    frameCache: {}
  };
  var SOUND_MUTED_KEY = 'wonilpro_chat_sound_muted';
  var CHIME_COOLDOWN_MS = 1500;
  // ── 📹 영상 회의 (자체 무로그인 WebRTC · Supabase Realtime 시그널링) ─────────
  //  · 방 ID: WonilRoom-<영숫자 18자> (crypto.getRandomValues)
  //  · 채팅 호출 메시지: '📹 영상 회의가 시작되었습니다.\n#call:<roomId>' — 내부 마커만 화이트리스트 검증
  //  · 시그널링 채널 'wonilpro-call:<roomId>': Presence(이름·직급·소속·미디어 상태) + Broadcast(offer/answer/ice/bye)
  var CALL_ROOM_RE = /^WonilRoom-[A-Za-z0-9_-]{8,40}$/;
  var CALL_MARKER_FIND_RE = /#call:(WonilRoom-[A-Za-z0-9_-]{8,40})(?![A-Za-z0-9_-])/g;
  var CALL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  var CALL_ROOM_LEN = 18;
  var CALL_COOLDOWN_MS = 2000;
  var CALL_CHANNEL_PREFIX = 'wonilpro-call:';
  var CALL_RING_CHANNEL_PREFIX = 'wonilpro-ring:';   // 통화 종료(call-end) 신호 — 수신 벨·로고송 즉시 정지용 (방별 공용)
  var CALL_SYNC_CHANNEL_NAME = 'wonilpro-call-sync';  // 같은 브라우저의 다른 탭에 입장·종료 알림 (BroadcastChannel)
  var CALL_SYNC_LS_KEY = 'wonilpro_call_sync';         // BroadcastChannel 미지원 WebView 폴백 (storage 이벤트)
  var CALL_ICE_SERVERS = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }];
  var CALL_SIGNAL_EVENTS = ['offer', 'answer', 'ice', 'bye'];
  // ── 🔔 영상 회의 수신 알림 (전용 벨소리 · 진동 · 상단 배너 · 브라우저 시스템 알림) ──
  //  · 다른 사용자가 공용 채팅에 '#call:WonilRoom-...' 호출 메시지를 새로 보낼 때만 (Realtime INSERT)
  //  · 과거 이력 최초 로드·본인 발송·이미 참여 중인 방에는 절대 울리지 않는다.
  //  · 수신음: 따르르릉— 클래식 전화 벨소리(Web Audio 1회, 1.3초) → 바로 챌린지 로고송(mp3, 볼륨 0.85, 1회)
  //    브라우저 정책으로 mp3 재생이 막히면 클래식 벨소리를 약 3.3초 간격으로 반복하는 폴백으로 전환.
  var INCOMING_RING_ON_MS = 1300;          // 따르르릉 벨 울림 1.3초 (440Hz + 480Hz 듀얼 톤 + 16Hz 진폭 변조)
  var INCOMING_RING_OFF_MS = 2000;         // (폴백 반복 시) 휴지 2초 → 약 3.3초 간격
  var INCOMING_RING_CYCLE_MS = INCOMING_RING_ON_MS + INCOMING_RING_OFF_MS;
  var INCOMING_RING_START_DELAY_MS = INCOMING_RING_ON_MS + 100;   // 벨소리 끝나자마자 챌린지 로고송 시작
  var INCOMING_RING_TIMEOUT_MS = 30000;    // 최대 30초 후 자동 종료
  var INCOMING_RING_FILE = 'assets/call-challenge-ring.mp3';      // 챌린지 로고송 (앞 30초 · 64kbps 모노)
  var INCOMING_RING_AUDIO_VOLUME = 0.85;
  var INCOMING_RING_TONES = [440, 480];    // 클래식 전화벨 듀얼 톤 (Hz)
  var INCOMING_RING_TREMOLO_HZ = 16;       // 16Hz 진폭 변조 → '따르르릉—' 느낌
  var INCOMING_VIBRATE_PATTERN = [250, 120, 250, 120, 400];   // 진동 패턴 (반복)
  var INCOMING_NOTIFY_TITLE = 'WONIL PROJECT 영상 회의';
  var NOTIFY_HINT_DISMISSED_KEY = 'wonilpro_notify_hint_dismissed';
  // ── 🔔 꺼진 화면 웹 푸시 (PWA Service Worker + VAPID + Supabase Edge Function send-call-push) ──
  //  · VAPID 공개키(base64url)만 프론트엔드에 둔다 — 비밀키는 Supabase Edge Function Secret 에만 저장.
  //  · 구독(endpoint · p256dh · auth)은 브라우저 PushManager 가 발급하고 wonilpro_push_subscriptions 에 본인 행으로 저장.
  //  · 알림을 탭하면 sw.js 가 열린 wonilpro.com 탭에 postMessage({type:'wonil-join-call'}) 또는 '/?join=WonilRoom-...' 를 연다.
  var PUSH_VAPID_PUBLIC_KEY = 'BKgVZcQYbLkcA8ZsU9S5ezQV-YjnMdHeILvm0cfP2M3v21v855eA4qLLKQYtCsLIrKse4kUQ4xnzStEIm_hh4SA';
  var PUSH_TABLE = 'wonilpro_push_subscriptions';
  var PUSH_SW_URL = '/sw.js';
  var PUSH_FN_PATH = '/functions/v1/send-call-push';
  // ── 📱 안드로이드 앱(com.wonilpro.app · Capacitor WebView) 브리지 · FCM 토큰 · 비공개 APK 다운로드 ──
  var FCM_TABLE = 'wonilpro_fcm_tokens';
  var APP_RELEASE_TABLE = 'wonilpro_app_releases';
  var APP_RELEASE_BUCKET = 'wonilpro-app-releases';
  var APP_SIGNED_URL_TTL = 300;   // 초 — 비공개 버킷 서명 URL 5분 만료 (자료실 PDF와 동일)
  var APP_BTN_TEXT = '📱 안드로이드 앱 받기';
  var PENDING_JOIN_KEY = 'wonilpro_pending_join_room';
  var IOS_ADD_HOME_HINT = "아이폰은 공유(□↑) → '홈 화면에 추가' 후 열어 주세요";
  var PUSH_TEXT_OFF = '🔔 꺼진 화면 알림 켜기';
  var PUSH_TEXT_ON = '✅ 꺼진 화면 알림 켜짐';
  var PUSH_TEXT_DENIED = '🔕 알림 차단됨 — 브라우저 설정에서 허용';
  var PUSH_TEXT_UNSUPPORTED = '🔕 이 브라우저는 꺼진 화면 알림 미지원';
  // [WONIL CHAT COMPACT] 🔔 도구 아이콘 — currentColor SVG (꺼짐: 기본 회색 / 켜짐: 초록 활성 — 상단 소리 🔔 과 구분)
  var PUSH_BELL_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M18 8a6 6 0 0 0-12 0c0 7-3 9-3 9h18s-3-2-3-9"/><path d="M13.73 21a2 2 0 0 1-3.46 0"/></svg>';

  // ── 런타임 상태 ───────────────────────────────────────────────────────────
  var st = {
    started: false,
    startedFor: null,
    open: false,
    tab: 'public',          // 커뮤니케이션 채팅 탭: 'public'(💬 공용 채팅) | 'dm'(🔒 지정 채팅 1:1)
    confirmMode: 'public',  // 삭제 재확인 대상: 'public' | 'dm'
    loaded: false,
    loading: false,
    error: '',
    messages: [],
    members: [],
    online: new Set(),
    unread: 0,
    lastCallAt: 0,         // 📹 영상 회의 호출 2초 쿨다운
    confirmId: null,
    busy: false,
    channel: null,
    soundMuted: false,      // 알림음 OFF 여부 (localStorage — 기본 ON)
    lastChimeAt: 0,         // 연속 메시지 폭주 대비 1.5초 쿨다운
    listening: false,       // 음성 입력 듣는 중
    rec: null,              // SpeechRecognition 인스턴스
    micSessionId: 0,        // getUserMedia 대기 중 닫힘·재시작 가드용 시퀀스
    micBase: '',
    micFinal: ''
  };

  // ── 🔒 지정 채팅(1:1 비공개) 런타임 상태 ──────────────────────────────────
  //  · peers     : wonilpro_chat_members() 활성 계정 중 본인 제외 (접속 여부는 공용 채널 Presence 재사용)
  //  · messages  : RLS 로 내가 보낸/받은 것만 내려오는 wonilpro_dm_messages 행 전체
  //  · unread    : peer_id 별 안 읽은 개수 (수신자 = 나, read_by 에 내 uid 없음)
  var dm = {
    peers: [],
    unread: {},
    unreadTotal: 0,
    selectedId: null,
    messages: [],
    loaded: false,
    loading: false,
    loadedFor: null,
    error: '',
    busy: false,
    confirmId: null,
    channel: null
  };

  // ── ⌨️ 입력 중(typing) 런타임 상태 (Broadcast · DB 무변경) ──────────────────
  //  · channels.public : 'wonilpro-typing-public' 구독 채널
  //  · channels.dm     : 현재 선택 상대와의 'wonilpro-typing-dm:<uid1>_<uid2>' 구독 채널
  //  · public / dm     : 상대 uid -> { name, expiresAt } (3.8초 뒤 자동 소멸)
  var typing = {
    channels: { public: null, dm: null, dmRoomKey: '' },
    public: {},
    dm: {},
    tickTimer: null
  };
  // 내가 typing:true 를 알린 상태 — throttle(1.2초) · idle(3초) 타이머 관리
  var selfTyping = { active: false, roomKey: '', lastSentAt: 0, idleTimer: null };

  // ── 📹 영상 회의 런타임 상태 (모달 열림 · 피어 연결 · 로컬 미디어) ─────────
  var call = {
    active: false,
    roomId: null,
    connId: null,
    joinToken: 0,
    joinedAt: 0,
    channel: null,
    channelReady: false,
    localStream: null,
    screenStream: null,
    micOn: false,
    camOn: false,
    hasAudio: false,
    hasVideo: false,
    recvOnly: false,
    peers: {},          // remote connId -> { id, pc, meta, polite, ... }
    remote: {},         // remote connId -> presence 메타(이름·직급·소속·미디어 상태)
    ringChannel: null   // 통화 종료(call-end) 신호용 채널 — 끊을 때 수신 기기 벨을 즉시 멈춘다
  };

  // ── 🔔 영상 회의 수신 알림 런타임 상태 ────────────────────────────────────
  var incoming = {
    active: false,
    roomId: null,
    callerName: '',
    startedAt: 0,
    expiresAt: 0,
    timeoutTimer: null,
    bellDoneTimer: null,     // 따르르릉 벨 종료 후 챌린지 로고송 시작 타이머
    ringTimer: null,         // mp3 재생이 막혔을 때만 가동하는 클래식 벨 반복 폴백 타이머
    vibrateTimer: null,
    notification: null,
    audio: null,             // 챌린지 로고송 <audio> 엘리먼트
    audioPlaying: false,
    audioBlocked: false,     // 브라우저 정책 등으로 mp3 재생이 막혀 벨 폴백으로 전환됨
    gen: 0,                  // 세대 번호 — 정지 후 뒤늦게 도착한 지연 타이머·play() then·폴백 콜백을 모두 무효화
    ringChannel: null        // 통화 종료(call-end) 신호 수신 채널 — 발신자가 끊으면 즉시 정지
  };
  var ringNodes = [];           // 현재 재생 중인 벨소리 노드 (즉시 정지용)
  var notifyHintDismissed = false;
  // ── 🔔 꺼진 화면 웹 푸시 런타임 상태 ───────────────────────────────────────
  var push = {
    supported: false,
    swReg: null,
    swPromise: null,
    sub: null,              // 현재 브라우저 PushSubscription
    subscribed: false,      // PushSubscription 보유 + wonilpro_push_subscriptions 에 본인 행 등록 확인
    busy: false,
    syncing: false
  };
  var pendingJoinRoomId = '';   // 로그인 전 도착한 '?join=WonilRoom-...' 방 ID (로그인 직후 자동 입장)
  // ── 📱 안드로이드 앱 네이티브 브리지 · FCM 토큰 · 비공개 APK 다운로드 런타임 상태 ──
  var nativeApp = { bridge: null, fcmToken: '', tokenSyncing: false };
  var appRelease = { row: null, loading: false, downloading: false };

  var el = {};
  var demoIncomingIdx = 0;
  var DEMO_INCOMING_TEXTS = [
    '태승님, 라리사 디지털뱅크 쪽에서 추가 질문서 회신이 왔습니다. 확인해 보실래요?',
    '미팅 시간이 내일 2시 그대로 맞나요? 참석자 명단도 공유해 주세요.',
    '자료실에 올라온 재무제표 3개년 추정치 다시 한번 확인했습니다.'
  ];

  // ── 공통 유틸 ─────────────────────────────────────────────────────────────
  function escHtml(v) {
    return String(v == null ? '' : v).replace(/[&<>"']/g, function (c) {
      return ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c];
    });
  }
  function myId() { return currentProfile ? currentProfile.userId : null; }
  function isAdmin() { return !!(currentProfile && currentProfile.role === 'admin'); }
  function roleOrg(role) { return role === 'admin' ? '총괄 관리자' : '검토자'; }
  function isMobileViewport() {
    // [WONIL CHAT WIN] 채팅 전체 화면(모바일) 기준은 768px — 769px 이상은 PC 창 모드(이동·최소화·최대화)
    try { return window.matchMedia('(max-width: 768px)').matches; } catch (e) { return window.innerWidth <= 768; }
  }
  function fmtTime(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    try {
      return d.toLocaleTimeString('ko-KR', { timeZone: 'Asia/Seoul', hour: '2-digit', minute: '2-digit', hour12: false });
    } catch (e) { return d.toISOString().slice(11, 16); }
  }
  function dayKey(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    try {
      return d.toLocaleDateString('en-CA', { timeZone: 'Asia/Seoul' });
    } catch (e) { return d.toISOString().slice(0, 10); }
  }
  function fmtDay(iso) {
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    try {
      return d.toLocaleDateString('ko-KR', { timeZone: 'Asia/Seoul', month: 'long', day: 'numeric', weekday: 'long' });
    } catch (e) { return dayKey(iso); }
  }
  function sortByTime(a, b) {
    var ta = new Date(a.created_at).getTime() || 0, tb = new Date(b.created_at).getTime() || 0;
    if (ta !== tb) return ta - tb;
    return String(a.id).localeCompare(String(b.id));
  }
  function normalizeRow(r) {
    r = r || {};
    var att = (r.attachment && typeof r.attachment === 'object') ? r.attachment : null;
    return {
      id: r.id,
      room: r.room || ROOM,
      author_id: r.author_id,
      author_name: r.author_name || '',
      author_org: r.author_org || '',
      body: r.body || '',
      attachment: att,
      attachment_doc_id: r.attachment_doc_id || (att && att.doc_id) || null,
      read_by: Array.isArray(r.read_by) ? r.read_by.slice() : [],
      created_at: r.created_at || new Date().toISOString()
    };
  }
  function attachmentType(a) {
    a = a || {};
    var s = ((a.storage_path || '') + ' ' + (a.title || '')).toLowerCase();
    if (/\.(png|jpe?g|webp|gif|bmp|svg)(\?|$|\s)/.test(s)) return { icon: '🖼️', label: '이미지' };
    if (/\.pdf(\?|$|\s)/.test(s)) return { icon: '📄', label: 'PDF' };
    return { icon: '📎', label: '파일' };
  }

  // ── DOM 캐시 (스크립트는 </body> 직전이라 요소들이 이미 존재) ────────────────
  function cacheEls() {
    el.root = document.getElementById('wcRoot');
    el.topBtns = Array.prototype.slice.call(document.querySelectorAll('[data-wc-topnotify]'));
    el.soundBtn = document.getElementById('wcSoundBtn');
    el.micBtn = document.getElementById('wcMicBtn');
    el.demoAlert = document.getElementById('wcDemoAlert');
    el.fab = document.getElementById('wcFab');
    el.fabBadge = document.getElementById('wcFabBadge');
    el.panel = document.getElementById('wcPanel');
    el.panelHead = el.panel ? el.panel.querySelector('.wc-head') : null;
    el.dragBtn = document.getElementById('wcDragBtn');
    el.popBtn = document.getElementById('wcPopBtn');
    el.popoutNotice = document.getElementById('wcPopoutNotice');
    el.popoutRecallBtn = document.getElementById('wcPopoutRecallBtn');
    el.popoutGate = document.getElementById('wcPopoutGate');
    el.popoutGateCloseBtn = document.getElementById('wcPopoutGateCloseBtn');
    el.minBtn = document.getElementById('wcMinBtn');
    el.maxBtn = document.getElementById('wcMaxBtn');
    el.dock = document.getElementById('wcDock');
    el.dockBadge = document.getElementById('wcDockBadge');
    el.dockOnline = document.getElementById('wcDockOnline');
    el.close = document.getElementById('wcClose');
    el.online = document.getElementById('wcOnline');
    el.members = document.getElementById('wcMembers');
    el.tabPublic = document.getElementById('wcTabPublic');
    el.tabDm = document.getElementById('wcTabDm');
    el.tabDmBadge = document.getElementById('wcTabDmBadge');
    el.dmPane = document.getElementById('wcDmPane');
    el.dmPeers = document.getElementById('wcDmPeers');
    el.dmPickCount = document.getElementById('wcDmPickCount');
    el.dmBar = document.getElementById('wcDmBar');
    el.dmPartner = document.getElementById('wcDmPartner');
    el.dmPartnerOrg = document.getElementById('wcDmPartnerOrg');
    el.dmPartnerDot = document.getElementById('wcDmPartnerDot');
    el.dmList = document.getElementById('wcDmList');
    el.typing = document.getElementById('wcTyping');
    el.typingTxt = document.getElementById('wcTypingTxt');
    el.demo = document.getElementById('wcDemo');
    el.demoIncoming = document.getElementById('wcDemoIncoming');
    el.demoRead = document.getElementById('wcDemoRead');
    el.list = document.getElementById('wcList');
    el.form = document.getElementById('wcForm');
    el.videoBtn = document.getElementById('wcVideoBtn');
    el.input = document.getElementById('wcInput');
    el.send = document.getElementById('wcSend');
    el.confirm = document.getElementById('wcConfirm');
    el.confirmTitle = document.getElementById('wcConfirmTitle');
    el.confirmMsg = document.getElementById('wcConfirmMsg');
    el.confirmCancel = document.getElementById('wcConfirmCancel');
    el.confirmOk = document.getElementById('wcConfirmOk');
    // 페이지 안 영상 회의 모달 (자체 WebRTC · Supabase Realtime)
    el.callModal = document.getElementById('wcCallModal');
    el.callDialog = document.getElementById('wcCallDialog');
    el.callCount = document.getElementById('wcCallCount');
    el.callNotice = document.getElementById('wcCallNotice');
    el.callGrid = document.getElementById('wcCallGrid');
    el.callMicBtn = document.getElementById('wcCallMicBtn');
    el.callCamBtn = document.getElementById('wcCallCamBtn');
    el.callShareBtn = document.getElementById('wcCallShareBtn');
    el.callLeaveBtn = document.getElementById('wcCallLeaveBtn');
    el.callMaxBtn = document.getElementById('wcCallMaxBtn');
    el.callCloseBtn = document.getElementById('wcCallCloseBtn');
    // 영상 회의 수신 알림 배너 · 브라우저 알림 권한 안내
    el.incomingBanner = document.getElementById('wcIncomingCallBanner');
    el.incomingText = document.getElementById('wcIncomingCallText');
    el.incomingJoinBtn = document.getElementById('wcIncomingJoinBtn');
    el.incomingCloseBtn = document.getElementById('wcIncomingCloseBtn');
    el.notifyHint = document.getElementById('wcNotifyHint');
    el.notifyAllowBtn = document.getElementById('wcNotifyAllowBtn');
    el.notifyDismissBtn = document.getElementById('wcNotifyDismissBtn');
    // 꺼진 화면 알림(Web Push) 토글
    el.pushRow = document.getElementById('wcPushRow');
    el.pushBtn = document.getElementById('wcPushBtn');
    el.pushNote = document.getElementById('wcPushNote');
    // 📱 안드로이드 앱 비공개 다운로드 버튼·안내 (상단 헤더 · 모바일 메뉴 · 어드민 · 채팅 패널)
    el.appBtns = Array.prototype.slice.call(document.querySelectorAll('[data-wonil-app-download]'));
    el.appNotes = Array.prototype.slice.call(document.querySelectorAll('[data-wonil-app-note]'));
    el.appRows = Array.prototype.slice.call(document.querySelectorAll('[data-wonil-app-row]'));
  }

  // ── 🚨 브라우저 탭 깜빡임 (제목 + 파비콘 교대 점멸) ──────────────────────
  function captureOriginalIcons() {
    if (tabBlink.icons.length) return;
    var nodes = document.querySelectorAll('link[rel~="icon"]');
    for (var i = 0; i < nodes.length; i++) {
      var l = nodes[i];
      var raw = l.getAttribute('href');
      tabBlink.icons.push({ el: l, href: raw });
      if (!tabBlink.baseIconSrc && raw && /\.png(\?|$)/i.test(raw)) tabBlink.baseIconSrc = l.href;
    }
    if (!tabBlink.baseIconSrc && tabBlink.icons.length) tabBlink.baseIconSrc = tabBlink.icons[tabBlink.icons.length - 1].el.href;
    preloadBaseIcon();
  }
  function preloadBaseIcon() {
    if (!tabBlink.baseIconSrc || tabBlink.baseIconImg) return;
    try {
      var img = new Image();
      img.onload = function () {
        tabBlink.baseIconReady = true;
        tabBlink.frameCache = {};
        if (tabBlink.active) applyTabBlinkFrame();
      };
      img.onerror = function () { tabBlink.baseIconReady = false; };
      img.src = tabBlink.baseIconSrc;
      tabBlink.baseIconImg = img;
    } catch (e) { /* noop */ }
  }
  function restoreOriginalIconHrefs() {
    for (var i = 0; i < tabBlink.icons.length; i++) {
      try {
        if (tabBlink.icons[i].href === null) tabBlink.icons[i].el.removeAttribute('href');
        else tabBlink.icons[i].el.setAttribute('href', tabBlink.icons[i].href);
      } catch (e) { /* noop */ }
    }
  }
  function setTabIconHref(href) {
    for (var i = 0; i < tabBlink.icons.length; i++) {
      try { tabBlink.icons[i].el.setAttribute('href', href); } catch (e) { /* noop */ }
    }
  }
  function makeBlinkFavicon(kind, count) {
    var key = kind + ':' + count;
    if (tabBlink.frameCache[key]) return tabBlink.frameCache[key];
    var url = '';
    try {
      var c = document.createElement('canvas');
      c.width = 32; c.height = 32;
      var ctx = c.getContext('2d');
      if (!ctx) return '';
      if (kind === 'call') {
        // 밝은 네온 레드/주황 원 + 흰 전화 수화기
        var g = ctx.createRadialGradient(16, 16, 2, 16, 16, 16);
        g.addColorStop(0, '#ff9a1a');
        g.addColorStop(1, '#ff1e00');
        ctx.fillStyle = g;
        ctx.beginPath(); ctx.arc(16, 16, 15, 0, Math.PI * 2); ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = '#ffffff';
        ctx.beginPath(); ctx.arc(16, 16, 14, 0, Math.PI * 2); ctx.stroke();
        ctx.strokeStyle = '#ffffff'; ctx.fillStyle = '#ffffff'; ctx.lineCap = 'round';
        ctx.lineWidth = 3.2;
        ctx.beginPath(); ctx.moveTo(10, 10); ctx.quadraticCurveTo(14.5, 19, 23, 23); ctx.stroke();
        ctx.beginPath(); ctx.arc(10, 10, 3.4, 0, Math.PI * 2); ctx.fill();
        ctx.beginPath(); ctx.arc(23, 23, 3.4, 0, Math.PI * 2); ctx.fill();
      } else {
        // 선명한 빨간 원 + 흰 숫자(미확인 개수) — 8개 탭으로 좁아져도 색 점멸이 확실히 보이게
        ctx.fillStyle = '#ff1a1a';
        ctx.beginPath(); ctx.arc(16, 16, 15, 0, Math.PI * 2); ctx.fill();
        ctx.lineWidth = 2; ctx.strokeStyle = '#ffffff';
        ctx.beginPath(); ctx.arc(16, 16, 14, 0, Math.PI * 2); ctx.stroke();
        var label = count > 99 ? '99+' : (count > 0 ? String(count) : '!');
        var fs = label.length >= 3 ? 11 : (label.length === 2 ? 17 : 22);
        ctx.fillStyle = '#ffffff';
        ctx.font = '900 ' + fs + 'px Arial, Helvetica, sans-serif';
        ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
        ctx.fillText(label, 16, 16.5);
      }
      url = c.toDataURL('image/png');
      tabBlink.frameCache[key] = url;
    } catch (e) { url = ''; }
    return url;
  }
  function applyTabBlinkFrame() {
    if (!tabBlink.active) return;
    var on = tabBlink.phase === 0;
    if (tabBlink.mode === 'call') {
      document.title = on ? ('📞 영상 회의 호출! · ' + BASE_TITLE) : '🔴 통화 요청!';
      if (on) {
        var cu = makeBlinkFavicon('call', 0);
        if (cu) setTabIconHref(cu); else restoreOriginalIconHrefs();
      } else {
        restoreOriginalIconHrefs();
      }
    } else {
      document.title = on ? ('🔴 (' + tabBlink.count + ') 새 메시지!') : BASE_TITLE;
      if (on) {
        var mu = makeBlinkFavicon('message', tabBlink.count);
        if (mu) setTabIconHref(mu); else restoreOriginalIconHrefs();
      } else {
        restoreOriginalIconHrefs();
      }
    }
  }
  function startTabBlink(mode, count) {
    mode = mode === 'call' ? 'call' : 'message';
    count = Number(count) > 0 ? Math.floor(Number(count)) : 0;
    captureOriginalIcons();
    if (tabBlink.active && tabBlink.mode === mode && tabBlink.count === count) return;
    if (tabBlink.timer) { clearInterval(tabBlink.timer); tabBlink.timer = null; }
    tabBlink.active = true;
    tabBlink.mode = mode;
    tabBlink.count = count;
    tabBlink.phase = 0;
    applyTabBlinkFrame();
    var interval = mode === 'call' ? TAB_BLINK_CALL_INTERVAL_MS : TAB_BLINK_MSG_INTERVAL_MS;
    tabBlink.timer = setInterval(function () {
      if (!tabBlink.active) return;
      tabBlink.phase = tabBlink.phase === 0 ? 1 : 0;
      applyTabBlinkFrame();
    }, interval);
  }
  function stopTabBlink() {
    if (tabBlink.timer) { clearInterval(tabBlink.timer); tabBlink.timer = null; }
    var wasActive = tabBlink.active;
    tabBlink.active = false; tabBlink.mode = ''; tabBlink.count = 0; tabBlink.phase = 0;
    if (!wasActive) return;
    restoreOriginalIconHrefs();
    document.title = BASE_TITLE;   // 원본 제목·파비콘 복원
  }
  function syncTabBlink() {
    // 우선순위: 영상 회의 호출 > 새 메시지(백그라운드이거나 채팅 패널이 닫혀 있을 때)
    if (incoming.active) { startTabBlink('call', 0); return; }
    var unreadTotal = totalUnread();
    if (unreadTotal > 0 && (document.hidden || !st.open)) startTabBlink('message', unreadTotal);
    else stopTabBlink();
  }
  function getTabBlinkDebug() {
    return {
      active: tabBlink.active, mode: tabBlink.mode, count: tabBlink.count, phase: tabBlink.phase,
      intervalMs: tabBlink.active ? (tabBlink.mode === 'call' ? TAB_BLINK_CALL_INTERVAL_MS : TAB_BLINK_MSG_INTERVAL_MS) : 0,
      timer: !!tabBlink.timer,
      title: document.title,
      icons: tabBlink.icons.map(function (x) { return { original: x.href, current: x.el.getAttribute('href') }; })
    };
  }

  // ── 제목·버튼 배지 ────────────────────────────────────────────────────────
  function setTitle(n) {
    if (tabBlink.active) return;   // 탭 깜빡임이 제목을 점유 중이면 덮어쓰지 않는다
    document.title = n > 0 ? '(' + n + ') ' + BASE_TITLE : BASE_TITLE;
  }
  function applyUnreadUI() {
    var total = totalUnread();   // 공용 미확인 + 지정(1:1) 미확인
    setTitle(total);
    if (el.fabBadge) {
      if (total > 0) {
        el.fabBadge.hidden = false;
        el.fabBadge.textContent = total > 99 ? '99+' : String(total);
      } else {
        el.fabBadge.hidden = true;
        el.fabBadge.textContent = '0';
      }
    }
    applyDockUI();   // 최소화 도크 바 안 읽은 배지(실시간)
    // 상단 헤더(포털 PC · 포털 모바일 · 어드민) 알림 버튼 배지/펄스 연동
    (el.topBtns || []).forEach(function (btn) {
      var badge = btn.querySelector('.wc-topbtn-badge');
      if (total > 0) {
        btn.classList.add('has-unread');
        if (badge) { badge.hidden = false; badge.textContent = total > 99 ? '99+' : String(total); }
        btn.setAttribute('title', '커뮤니케이션 채팅 — 새 메시지 ' + total + '개');
        btn.setAttribute('aria-label', '커뮤니케이션 채팅 — 새 메시지 ' + total + '개');
      } else {
        btn.classList.remove('has-unread');
        if (badge) { badge.hidden = true; badge.textContent = '0'; }
        btn.setAttribute('title', '커뮤니케이션 채팅');
        btn.setAttribute('aria-label', '커뮤니케이션 채팅 열기');
      }
      btn.setAttribute('aria-expanded', st.open ? 'true' : 'false');
    });
    renderDmTabBadge();
    syncTabBlink();   // 미확인 메시지가 있고 백그라운드·패널 닫힘 상태면 탭 깜빡임 유지/갱신
  }

  // ── 패널/입력 UI 상태 ─────────────────────────────────────────────────────
  function updateSendState() {
    if (!el.send || !el.input) return;
    var hasText = el.input.value.trim().length > 0;
    if (st.tab === 'dm') {
      var peer = dm.selectedId ? dmPeer(dm.selectedId) : null;
      var ready = !!(st.started && !dm.busy && !dm.error && peer && dm.loaded && myId());
      el.send.disabled = !(ready && hasText);
      el.input.placeholder = peer ? (peer.name + '님에게 비공개 메시지') : '상대를 선택하세요';
      return;
    }
    el.send.disabled = !(st.started && !st.busy && !st.error && hasText);
    el.input.placeholder = '메시지를 입력하세요';
  }
  function updatePanelUI() {
    if (!el.panel) return;
    if (el.demo) el.demo.hidden = !PREVIEW;
    if (el.fab) {
      el.fab.setAttribute('aria-expanded', st.open ? 'true' : 'false');
      el.fab.setAttribute('aria-label', st.open ? '커뮤니케이션 채팅 닫기' : '커뮤니케이션 채팅 열기');
    }
    updateSendState();
  }

  // ── 참여자(이름 + 소속 + 접속 초록 점) ─────────────────────────────────────
  function renderMembers() {
    if (!el.members) return;
    var list = st.members || [];
    var onlineCount = list.filter(function (m) { return st.online.has(m.user_id); }).length;
    if (el.online) {
      el.online.innerHTML = '<span class="wc-dot' + (onlineCount > 0 ? ' on' : '') + '"></span> 접속 ' + onlineCount + '명';
    }
    updateDockOnline();   // 최소화 도크 바 접속 인원

    if (!list.length) {
      el.members.innerHTML = '<span class="wc-members-empty">참여자 불러오는 중...</span>';
      syncDmPeersFromMembers();
      if (st.tab === 'dm') { renderDmPeers(); renderDmBar(); renderDmMessages(); }
      return;
    }
    // [WONIL CHAT COMPACT] 세로로 쌓지 않고 가로 flex-wrap 컴팩트 — 이름만 간결 표시(소속·접속 상태는 툴팁) · 온라인 초록 점 유지
    el.members.innerHTML = list.map(function (m) {
      var on = st.online.has(m.user_id);
      var me = m.user_id === myId();
      var name = m.name || '이름 없음';
      var org = m.org || '';
      var full = name + (org && org !== name ? ' / ' + org : '');
      return '<span class="wc-member' + (me ? ' is-me' : '') + '" title="' + escHtml(full + (on ? ' · 접속 중' : ' · 오프라인')) + '">' +
        '<span class="wc-dot' + (on ? ' on' : '') + '"></span>' +
        '<span class="wc-member-name">' + escHtml(name) + '</span>' +
        (me ? '<span class="wc-member-tag">나</span>' : '') +
        '</span>';
    }).join('');
    syncDmPeersFromMembers();   // 지정 채팅 상대 목록(본인 제외)도 같은 명단에서 파생
    if (st.tab === 'dm') { renderDmPeers(); renderDmBar(); renderDmMessages(); }
  }
  // ── 접속(ON/OFF) 상태 읽기 전용 노출 (어드민 좌측 '발급 아이디 내역' 카드가 재사용) ──
  //   · getOnlineIds() : 현재 Presence에 접속 중인 user_id 배열(복사본)
  //   · onPresenceChange(fn) : Presence 명단이 바뀔 때마다 fn(ids) 호출 · 해제 함수 반환
  var presenceListeners = [];
  function notifyPresenceChange() {
    var ids = Array.from(st.online);
    presenceListeners.slice().forEach(function (fn) { try { fn(ids); } catch (e) { /* noop */ } });
  }
  function getOnlineIds() { return Array.from(st.online); }
  function onPresenceChange(fn) {
    if (typeof fn !== 'function') return function () {};
    presenceListeners.push(fn);
    return function () {
      var i = presenceListeners.indexOf(fn);
      if (i >= 0) presenceListeners.splice(i, 1);
    };
  }
  function updateOnlineFromPresence(ch) {
    try {
      var stateObj = (ch && typeof ch.presenceState === 'function') ? ch.presenceState() : {};
      var ids = new Set();
      Object.keys(stateObj || {}).forEach(function (k) {
        var arr = stateObj[k] || [];
        arr.forEach(function (p) { if (p && p.user_id) ids.add(p.user_id); });
      });
      st.online = ids;
      renderMembers();
      notifyPresenceChange();
    } catch (e) { /* noop */ }
  }

  // ── 메시지 렌더링 ─────────────────────────────────────────────────────────
  function unreadCountFor(m) {
    var me = myId();
    var others = (st.members || []).filter(function (x) { return x.user_id !== me; });
    if (!others.length) return 0;
    var readSet = new Set(m.read_by || []);
    return others.filter(function (x) { return !readSet.has(x.user_id); }).length;
  }
  function renderAttachmentCard(a) {
    if (!a) return '';
    var type = attachmentType(a);
    var metaBits = [a.category, a.doc_source === 'public' ? '공개' : '자료 수집', a.doc_date, a.company_name].filter(Boolean);
    return '<div class="wc-att">' +
      '<span class="wc-att-ico" aria-hidden="true">' + type.icon + '</span>' +
      '<div class="wc-att-body">' +
        '<span class="wc-att-type">' + escHtml(type.label) + '</span>' +
        '<span class="wc-att-title">' + escHtml(a.title || '자료실 문서') + '</span>' +
        '<span class="wc-att-meta">' + escHtml(metaBits.join(' · ')) + '</span>' +
        '<button type="button" class="wc-att-open" data-open-doc="' + escHtml(a.doc_id || '') + '">자료실에서 보기 →</button>' +
      '</div>' +
    '</div>';
  }
  // ── 🔗 메시지 안 URL 자동 링크화 (공용 채팅·🔒 지정 채팅 공통) ──────────────
  //  · 인식: https://… · http://… · www.… · 일반 도메인(예: wonilpro.com/larissa, redmaai.com, larissa-bank.com)
  //  · 뒤따르는 마침표·쉼표·닫는 괄호 등은 링크에서 분리
  //  · href 는 http/https 만 허용 (www.·맨도메인은 https:// 자동) — javascript:·data:·vbscript: 등 위험 스킴 차단
  //  · 모든 링크: target="_blank" rel="noopener noreferrer" · 표시 텍스트·href 모두 escHtml 로 이스케이프
  var URL_LINK_RE = (function () {
    var tail = '[A-Za-z0-9\\-._~%!$&()*+=:@\\/?#;,\\[\\]]';
    var src = '(?:(?:https?:\\/\\/)' + tail + '+'
      + '|(?:www\\.)' + tail + '+'
      + '|(?:(?<![A-Za-z0-9@._%+\\-])(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.)+(?:[a-z]{2,12})(?::\\d{1,5})?(?:[\\/?#]' + tail + '*)?))';
    try { return new RegExp(src, 'gi'); }
    catch (e) { return /https?:\/\/[A-Za-z0-9\-._~%!$&()*+=:@\/?#;,\[\]]+|www\.[A-Za-z0-9\-._~%!$&()*+=:@\/?#;,\[\]]+/gi; }
  })();
  function trimLinkTail(raw) {
    var u = String(raw || '');
    var pair = { ')': '(', ']': '[', '}': '{' };
    for (;;) {
      var ch = u.charAt(u.length - 1);
      if (!ch) break;
      if ('.,;:!?\'"`…。、·》〉」』»”’'.indexOf(ch) !== -1) { u = u.slice(0, -1); continue; }
      if (pair[ch]) {
        var o = u.split(pair[ch]).length - 1, c = u.split(ch).length - 1;
        if (c > o) { u = u.slice(0, -1); continue; }
      }
      break;
    }
    return u;
  }
  function precededByDangerScheme(s, start) {
    var pre = s.slice(Math.max(0, start - 16), start).toLowerCase();
    return /(?:javascript|vbscript|data|file):[\/\s]*$/.test(pre);
  }
  function toSafeLinkHref(raw) {
    var u = String(raw || '').trim();
    if (!u) return '';
    if (!/^[a-z][a-z0-9+.\-]*:/i.test(u)) u = 'https://' + u;   // www.·맨도메인은 https:// 자동 부여
    if (!/^https?:\/\//i.test(u)) return '';                    // http/https 외 스킴은 전부 차단
    if (/[\u0000-\u001f\u007f\s]/.test(u)) return '';
    try {
      var parsed = new URL(u);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
      if (!parsed.hostname || (parsed.hostname.indexOf('.') === -1 && parsed.hostname !== 'localhost')) return '';
      return parsed.href;
    } catch (e) { return ''; }
  }
  function linkifyEscaped(text) {
    var s = String(text == null ? '' : text);
    var out = '', last = 0, m;
    URL_LINK_RE.lastIndex = 0;
    while ((m = URL_LINK_RE.exec(s))) {
      var rawWhole = m[0];
      if (!rawWhole) { URL_LINK_RE.lastIndex++; continue; }
      var start = m.index;
      if (precededByDangerScheme(s, start)) continue;
      var cleaned = trimLinkTail(rawWhole);
      var href = cleaned ? toSafeLinkHref(cleaned) : '';
      if (!href) continue;
      var end = start + rawWhole.length;
      var tailTxt = rawWhole.slice(cleaned.length);
      out += escHtml(s.slice(last, start));
      out += '<a class="wc-link" href="' + escHtml(href) + '" target="_blank" rel="noopener noreferrer" title="' + escHtml(cleaned) + '">' + escHtml(cleaned) + '</a>' + escHtml(tailTxt);
      last = end;
    }
    out += escHtml(s.slice(last));
    return out;
  }
  function renderBubbleBody(body) {
    // 본문 안의 #call:WonilRoom-... 내부 마커만 엄격한 화이트리스트로 검증해
    // '📹 영상 회의 참여하기' 버튼(외부 링크 아님 · data 속성만)으로 바꾼다.
    // 나머지 일반 텍스트는 escHtml 로 이스케이프한 뒤 URL 부분만 안전한 <a> 로 링크화한다.
    var s = String(body == null ? '' : body);
    var out = '', last = 0, m;
    CALL_MARKER_FIND_RE.lastIndex = 0;
    while ((m = CALL_MARKER_FIND_RE.exec(s))) {
      var roomId = m[1];
      var start = m.index, end = start + m[0].length;
      var prevCh = start > 0 ? s.charAt(start - 1) : '';
      var nextCh = end < s.length ? s.charAt(end) : '';
      var boundary = (!prevCh || /\s/.test(prevCh)) && (!nextCh || /\s/.test(nextCh));
      if (CALL_ROOM_RE.test(roomId) && boundary) {
        out += linkifyEscaped(s.slice(last, start)) +
          '<button type="button" class="wc-call-btn" data-call-room="' + escHtml(roomId) + '">📹 영상 회의 참여하기</button>';
        last = end;
      }
    }
    return out + linkifyEscaped(s.slice(last));
  }
  function renderMessages() {
    if (!el.list) return;
    if (st.error) {
      el.list.innerHTML = '<div class="wc-empty"><strong>채팅을 불러오지 못했습니다</strong>' + escHtml(st.error) + '</div>';
      return;
    }
    if (!st.loaded) {
      el.list.innerHTML = '<div class="wc-empty">메시지를 불러오는 중...</div>';
      return;
    }
    if (!st.messages.length) {
      el.list.innerHTML = '<div class="wc-empty"><strong>아직 메시지가 없습니다</strong>첫 메시지를 보내 보세요.</div>';
      return;
    }
    var sorted = st.messages.slice().sort(sortByTime);
    var me = myId();
    var admin = isAdmin();
    var html = '';
    var lastDay = '';
    sorted.forEach(function (m) {
      var dk = dayKey(m.created_at);
      if (dk && dk !== lastDay) {
        lastDay = dk;
        html += '<div class="wc-day">' + escHtml(fmtDay(m.created_at)) + '</div>';
      }
      var mine = m.author_id === me;
      var initial = String(m.author_name || '?').trim().charAt(0) || '?';
      var readHtml = '';
      if (mine) {
        var n = unreadCountFor(m);
        readHtml = n > 0
          ? '<span class="wc-read unread" aria-label="읽지 않은 사람 ' + n + '명">' + n + '</span>'
          : '<span class="wc-read read">읽음</span>';
      }
      var delHtml = admin
        ? '<button type="button" class="wc-del" data-del="' + escHtml(m.id) + '" title="관리자 삭제" aria-label="메시지 삭제">🗑 삭제</button>'
        : '';
      var meta = mine
        ? '<span class="wc-time">' + escHtml(fmtTime(m.created_at)) + '</span>' + readHtml + delHtml
        : '<span class="wc-meta-name">' + escHtml(m.author_name || '알 수 없음') + ' / ' + escHtml(m.author_org || '') + '</span>' +
          '<span class="wc-time">' + escHtml(fmtTime(m.created_at)) + '</span>' + delHtml;
      html += '<div class="wc-msg ' + (mine ? 'me' : 'other') + '" data-id="' + escHtml(m.id) + '">' +
        '<span class="wc-avatar" aria-hidden="true">' + escHtml(initial) + '</span>' +
        '<div class="wc-col">' +
          '<div class="wc-meta">' + meta + '</div>' +
          (m.body ? '<div class="wc-bubble">' + renderBubbleBody(m.body) + '</div>' : '') +
          renderAttachmentCard(m.attachment) +
        '</div>' +
      '</div>';
    });
    el.list.innerHTML = html;
  }
  function scrollToBottom() {
    if (!el.list) return;
    el.list.scrollTop = el.list.scrollHeight;
  }
  function upsertMessage(m) {
    if (!m || !m.id) return false;
    var idx = -1;
    for (var i = 0; i < st.messages.length; i++) { if (st.messages[i].id === m.id) { idx = i; break; } }
    if (idx >= 0) st.messages[idx] = m; else st.messages.push(m);
    st.messages.sort(sortByTime);
    return true;
  }

  // ── 읽음 처리 ─────────────────────────────────────────────────────────────
  function markReadLive(ids) {
    if (PREVIEW || !sb || !ids || !ids.length) return;
    try {
      sb.rpc('wonilpro_chat_mark_read', { p_message_ids: ids }).then(function (res) {
        if (res && res.error) console.warn('[wonilpro-chat] mark_read failed:', res.error.message || res.error);
      }).catch(function (e) { console.warn('[wonilpro-chat] mark_read error:', e); });
    } catch (e) { console.warn('[wonilpro-chat] mark_read error:', e); }
  }
  function clearAppBadgeSafe() {
    // 홈 화면 아이콘 숫자 배지(PWA·삼성 Internet 등) 정리 — 미지원 브라우저에서는 조용히 무시
    try {
      if (navigator && typeof navigator.clearAppBadge === 'function') {
        var p = navigator.clearAppBadge();
        if (p && typeof p.catch === 'function') p.catch(function () { /* noop */ });
      }
    } catch (e) { /* noop */ }
  }
  function markVisibleRead() {
    if (st.unread > 0) { st.unread = 0; applyUnreadUI(); }
    if (totalUnread() === 0) clearAppBadgeSafe();   // 공용·지정 모두 확인했을 때만 홈 화면 배지 정리
    if (!st.open || document.hidden || !st.loaded) return;
    var me = myId();
    if (!me) return;
    var ids = [];
    st.messages.forEach(function (m) {
      if (m.author_id !== me && (m.read_by || []).indexOf(me) === -1) {
        m.read_by = (m.read_by || []).concat(me);
        ids.push(m.id);
      }
    });
    if (ids.length) {
      renderMessages();
      markReadLive(ids);
    }
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  🔒 지정 채팅 (1:1 비공개) — 커뮤니케이션 채팅 두 번째 탭
  //   · 데이터: wonilpro_dm_messages (RLS 로 본인이 보낸/받은 행만 SELECT)
  //   · 상대 목록: wonilpro_chat_members() 활성 계정 − 본인 (접속 점은 공용 Presence 재사용)
  //   · 안 읽음: 수신자=나 · read_by 에 내 uid 없음 (읽음은 RPC wonilpro_dm_mark_read)
  // ══════════════════════════════════════════════════════════════════════════
  function totalUnread() { return (st.unread || 0) + (dm.unreadTotal || 0); }
  function dmPeer(userId) {
    var list = dm.peers || [];
    for (var i = 0; i < list.length; i++) { if (list[i].user_id === userId) return list[i]; }
    return null;
  }
  function dmNormalizeRow(r) {
    r = r || {};
    return {
      id: r.id,
      room_key: r.room_key || '',
      sender_id: r.sender_id,
      recipient_id: r.recipient_id,
      sender_name: r.sender_name || '',
      sender_org: r.sender_org || '',
      body: r.body || '',
      read_by: Array.isArray(r.read_by) ? r.read_by.slice() : [],
      created_at: r.created_at || new Date().toISOString()
    };
  }
  function dmBetween(m, peerId) {
    var me = myId();
    return !!(m && peerId && me && ((m.sender_id === me && m.recipient_id === peerId) || (m.sender_id === peerId && m.recipient_id === me)));
  }
  function upsertDmMessage(m) {
    if (!m || !m.id) return false;
    var idx = -1;
    for (var i = 0; i < dm.messages.length; i++) { if (dm.messages[i].id === m.id) { idx = i; break; } }
    if (idx >= 0) dm.messages[idx] = m; else dm.messages.push(m);
    dm.messages.sort(sortByTime);
    return true;
  }
  function renderDmTabBadge() {
    if (!el.tabDmBadge) return;
    var n = dm.unreadTotal || 0;
    if (n > 0) { el.tabDmBadge.hidden = false; el.tabDmBadge.textContent = n > 99 ? '99+' : String(n); }
    else { el.tabDmBadge.hidden = true; el.tabDmBadge.textContent = '0'; }
  }
  function recomputeDmUnread() {
    var me = myId();
    var counts = {};
    (dm.messages || []).forEach(function (m) {
      if (me && m.recipient_id === me && m.sender_id !== me && (m.read_by || []).indexOf(me) === -1) {
        counts[m.sender_id] = (counts[m.sender_id] || 0) + 1;
      }
    });
    dm.unread = counts;
    dm.unreadTotal = Object.keys(counts).reduce(function (sum, k) { return sum + counts[k]; }, 0);
    renderDmTabBadge();
  }
  function syncDmPeersFromMembers() {
    var me = myId();
    var prev = dm.selectedId;
    dm.peers = (st.members || []).filter(function (m) { return m && m.user_id && m.user_id !== me; }).map(function (m) {
      return { user_id: m.user_id, name: m.name || '이름 없음', org: m.org || '', role: m.role || '' };
    });
    if (prev && !dmPeer(prev)) dm.selectedId = null;
    if (!dm.selectedId && dm.peers.length) dm.selectedId = dm.peers[0].user_id;
  }
  function renderTabs() {
    var isDm = st.tab === 'dm';
    if (el.tabPublic) {
      el.tabPublic.classList.toggle('is-active', !isDm);
      el.tabPublic.setAttribute('aria-selected', !isDm ? 'true' : 'false');
    }
    if (el.tabDm) {
      el.tabDm.classList.toggle('is-active', isDm);
      el.tabDm.setAttribute('aria-selected', isDm ? 'true' : 'false');
    }
    if (el.list) el.list.hidden = isDm;
    if (el.dmList) el.dmList.hidden = !isDm;
    if (el.dmPane) el.dmPane.hidden = !isDm;
    if (el.members) el.members.hidden = isDm;       // 참여자 칩은 공용 탭에서만 표시
    if (el.videoBtn) el.videoBtn.hidden = isDm;     // 📹 영상 회의는 공용 전체 호출 전용
    if (el.panel) el.panel.classList.toggle('wc-mode-dm', isDm);   // DM 탭에서는 알림·앱 안내줄 숨김(CSS)
    renderDmTabBadge();
  }
  function renderDmPeers() {
    if (!el.dmPeers) return;
    var list = dm.peers || [];
    if (el.dmPickCount) el.dmPickCount.textContent = list.length ? (list.length + '명') : '';
    if (!list.length) {
      el.dmPeers.innerHTML = '<span class="wc-members-empty">지정 채팅할 수 있는 계정을 불러오는 중...</span>';
      return;
    }
    el.dmPeers.innerHTML = list.map(function (p) {
      var on = st.online.has(p.user_id);
      var unread = dm.unread[p.user_id] || 0;
      var active = dm.selectedId === p.user_id;
      var peerTyping = dmPeerIsTypingNow(p.user_id);
      var initial = String(p.name || '?').trim().charAt(0) || '?';
      return '<button type="button" class="wc-dm-peer' + (active ? ' is-active' : '') + (peerTyping ? ' is-typing' : '') + '" role="option" aria-selected="' + (active ? 'true' : 'false') + '" data-dm-peer="' + escHtml(p.user_id) + '" title="' + escHtml(p.name + ' / ' + p.org + (on ? ' · 접속 중' : ' · 오프라인')) + '">' +
        '<span class="wc-dm-peer-ava" aria-hidden="true">' + escHtml(initial) + '<span class="wc-dm-peer-dot' + (on ? ' on' : '') + '"></span></span>' +
        '<span class="wc-dm-peer-txt">' +
          '<span class="wc-dm-peer-name">' + escHtml(p.name) + '</span>' +
          '<span class="wc-dm-peer-org"' + (peerTyping ? ' hidden' : '') + '>' + escHtml(p.org || '') + '</span>' +
          '<span class="wc-dm-peer-typing"' + (peerTyping ? '' : ' hidden') + '>입력 중 <span class="wc-typing-dots" aria-hidden="true"><i>•</i><i>•</i><i>•</i></span></span>' +
        '</span>' +
        (unread > 0 ? '<span class="wc-dm-peer-unread" aria-label="안 읽은 메시지 ' + unread + '개">' + (unread > 99 ? '99+' : unread) + '</span>' : '') +
      '</button>';
    }).join('');
  }
  function renderDmBar() {
    if (!el.dmBar) return;
    var p = dm.selectedId ? dmPeer(dm.selectedId) : null;
    if (!p) { el.dmBar.hidden = true; return; }
    el.dmBar.hidden = false;
    if (el.dmPartner) el.dmPartner.textContent = p.name;
    if (el.dmPartnerOrg) el.dmPartnerOrg.textContent = p.org ? (' · ' + p.org) : '';
    if (el.dmPartnerDot) el.dmPartnerDot.classList.toggle('on', st.online.has(p.user_id));
  }
  function renderDmMessages() {
    if (!el.dmList) return;
    var p = dm.selectedId ? dmPeer(dm.selectedId) : null;
    if (!p) {
      el.dmList.innerHTML = '<div class="wc-empty"><strong>상대를 선택해 주세요</strong>지정 채팅은 나와 상대방만 볼 수 있는 비공개 1:1 대화입니다.</div>';
      return;
    }
    if (dm.error) {
      el.dmList.innerHTML = '<div class="wc-empty"><strong>비공개 대화를 불러오지 못했습니다</strong>' + escHtml(dm.error) + '</div>';
      return;
    }
    if (!dm.loaded) {
      el.dmList.innerHTML = '<div class="wc-empty">비공개 대화를 불러오는 중...</div>';
      return;
    }
    var mine = dm.messages.filter(function (m) { return dmBetween(m, p.user_id); }).sort(sortByTime);
    if (!mine.length) {
      el.dmList.innerHTML = '<div class="wc-empty"><strong>' + escHtml(p.name) + '님과의 비공개 대화가 없습니다</strong>이 대화는 나와 ' + escHtml(p.name) + '님만 볼 수 있습니다. 첫 메시지를 보내 보세요.</div>';
      return;
    }
    var me = myId();
    var html = '';
    var lastDay = '';
    mine.forEach(function (m) {
      var dk = dayKey(m.created_at);
      if (dk && dk !== lastDay) {
        lastDay = dk;
        html += '<div class="wc-day">' + escHtml(fmtDay(m.created_at)) + '</div>';
      }
      var isMine = m.sender_id === me;
      var initial = String(isMine ? ((currentProfile && currentProfile.displayName) || '나') : (m.sender_name || p.name || '?')).trim().charAt(0) || '?';
      var readHtml = '';
      if (isMine) {
        var peerRead = (m.read_by || []).indexOf(p.user_id) !== -1;
        readHtml = peerRead
          ? '<span class="wc-read read">읽음</span>'
          : '<span class="wc-read unread" aria-label="상대가 아직 읽지 않음">1</span>';
      }
      var delHtml = isMine
        ? '<button type="button" class="wc-del" data-dm-del="' + escHtml(m.id) + '" title="내 메시지 삭제" aria-label="메시지 삭제">🗑 삭제</button>'
        : '';
      var meta = isMine
        ? '<span class="wc-time">' + escHtml(fmtTime(m.created_at)) + '</span>' + readHtml + delHtml
        : '<span class="wc-meta-name">' + escHtml(m.sender_name || p.name || '알 수 없음') + (m.sender_org ? ' / ' + escHtml(m.sender_org) : '') + '</span>' +
          '<span class="wc-time">' + escHtml(fmtTime(m.created_at)) + '</span>';
      html += '<div class="wc-msg ' + (isMine ? 'me' : 'other') + '" data-dm-id="' + escHtml(m.id) + '">' +
        '<span class="wc-avatar" aria-hidden="true">' + escHtml(initial) + '</span>' +
        '<div class="wc-col">' +
          '<div class="wc-meta">' + meta + '</div>' +
          (m.body ? '<div class="wc-bubble">' + linkifyEscaped(m.body) + '</div>' : '') +
        '</div>' +
      '</div>';
    });
    el.dmList.innerHTML = html;
  }
  function scrollDmToBottom() {
    if (!el.dmList) return;
    el.dmList.scrollTop = el.dmList.scrollHeight;
  }
  function selectDmPeer(peerId) {
    if (!peerId || peerId === myId() || !dmPeer(peerId)) return;
    var changed = dm.selectedId !== peerId;
    if (changed) stopSelfTyping(true);   // ⌨️ 이전 상대에게 '입력 중'을 알렸다면 즉시 해제
    dm.selectedId = peerId;
    if (changed) { typing.dm = {}; }
    renderDmPeers(); renderDmBar(); renderDmMessages(); scrollDmToBottom(); updateSendState();
    if (st.open && st.tab === 'dm') { syncTypingDmChannel(); renderTyping(); }
    if (st.open && st.tab === 'dm' && !document.hidden) markDmRead(peerId);
    if (changed && el.input && st.open) { try { el.input.focus(); } catch (e) { /* noop */ } }
  }
  function markDmRead(peerId) {
    if (!peerId || !dm.loaded) return;
    var me = myId();
    if (!me) return;
    var ids = [];
    (dm.messages || []).forEach(function (m) {
      if (m.sender_id === peerId && m.recipient_id === me && (m.read_by || []).indexOf(me) === -1) {
        m.read_by = (m.read_by || []).concat(me);
        ids.push(m.id);
      }
    });
    recomputeDmUnread();
    renderDmPeers(); renderDmBar(); renderDmMessages();
    applyUnreadUI();
    if (ids.length && !PREVIEW && sb) {
      try {
        sb.rpc('wonilpro_dm_mark_read', { p_peer_id: peerId }).then(function (res) {
          if (res && res.error) console.warn('[wonilpro-chat] dm mark_read failed:', res.error.message || res.error);
        }).catch(function (e) { console.warn('[wonilpro-chat] dm mark_read error:', e); });
      } catch (e) { console.warn('[wonilpro-chat] dm mark_read error:', e); }
    }
  }
  function refreshDmUnread() {
    if (PREVIEW || !sb || !currentProfile || !myId()) return;
    try {
      sb.rpc('wonilpro_dm_unread').then(function (res) {
        if (!res || res.error) {
          if (res && res.error) console.warn('[wonilpro-chat] dm unread failed:', res.error.message || res.error);
          return;
        }
        if (dm.loaded) return;   // 이미 전체 메시지에서 계산됨
        var counts = {};
        (Array.isArray(res.data) ? res.data : []).forEach(function (r) {
          if (r && r.peer_id) counts[r.peer_id] = Number(r.unread) || 0;
        });
        dm.unread = counts;
        dm.unreadTotal = Object.keys(counts).reduce(function (sum, k) { return sum + counts[k]; }, 0);
        renderDmTabBadge();
        renderDmPeers();
        applyUnreadUI();
      }).catch(function (e) { console.warn('[wonilpro-chat] dm unread error:', e); });
    } catch (e) { console.warn('[wonilpro-chat] dm unread error:', e); }
  }
  function loadDmLive() {
    if (PREVIEW || !sb || !currentProfile || !myId()) return;
    if (dm.loading) return;
    if (dm.loaded && dm.loadedFor === myId()) {
      renderDmPeers(); renderDmBar(); renderDmMessages();
      return;
    }
    dm.loading = true; dm.error = '';
    renderDmMessages();
    sb.from(DM_TABLE).select('*').order('created_at', { ascending: true }).limit(500).then(function (res) {
      if (res && res.error) throw res.error;
      dm.messages = (res.data || []).map(dmNormalizeRow).sort(sortByTime);
      dm.loaded = true; dm.loading = false; dm.loadedFor = myId();
      recomputeDmUnread();
      renderDmPeers(); renderDmBar(); renderDmMessages(); scrollDmToBottom();
      if (st.open && st.tab === 'dm' && !document.hidden) markDmRead(dm.selectedId);
      updateSendState();
      applyUnreadUI();
    }).catch(function (err) {
      dm.loading = false; dm.loaded = true; dm.loadedFor = myId();
      console.warn('[wonilpro-chat] dm load failed:', err);
      if (typeof isAuthError === 'function' && isAuthError(err)) {
        return failToLogin('세션이 만료되었거나 접근 권한이 없어 로그인 화면으로 돌아왔습니다.');
      }
      dm.error = '지정 채팅 테이블이 아직 준비되지 않았거나 일시적인 오류입니다. 관리자에게 SQL 마이그레이션 적용을 확인해 주세요.';
      renderDmMessages();
    });
  }
  function sendDmMessage(text) {
    stopSelfTyping(true);   // ⌨️ 전송 즉시 '입력 중' 해제
    var peerId = dm.selectedId;
    var peer = peerId ? dmPeer(peerId) : null;
    if (!peer) return;
    dm.busy = true;
    updateSendState();
    if (PREVIEW) {
      var demo = dmNormalizeRow({
        id: 'demo-dm-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        sender_id: myId(), recipient_id: peerId,
        sender_name: currentProfile.displayName, sender_org: roleOrg(currentProfile.role),
        body: text, read_by: [myId()], created_at: new Date().toISOString()
      });
      upsertDmMessage(demo);
      el.input.value = '';
      autosize(); updateSendState();
      renderDmMessages(); scrollDmToBottom();
      dm.busy = false; updateSendState();
      return;
    }
    var payload = { sender_id: myId(), recipient_id: peerId, body: text };
    sb.from(DM_TABLE).insert(payload).select().single().then(function (res) {
      if (res.error) throw res.error;
      upsertDmMessage(dmNormalizeRow(res.data));
      el.input.value = '';
      autosize(); updateSendState();
      renderDmMessages(); scrollDmToBottom();
    }).catch(function (err) {
      console.warn('[wonilpro-chat] dm send failed:', err);
      if (typeof isAuthError === 'function' && isAuthError(err)) {
        return failToLogin('세션이 만료되었거나 접근 권한이 없어 로그인 화면으로 돌아왔습니다.');
      }
      showToast('메시지를 보내지 못했습니다: ' + String((err && err.message) || '권한 또는 네트워크 오류'));
    }).then(function () {
      dm.busy = false; updateSendState();
    });
  }
  function setTab(tab) {
    var next = tab === 'dm' ? 'dm' : 'public';
    stopSelfTyping(true);   // ⌨️ 탭 전환 시 이전 방에 '입력 중' 해제를 알린다
    if (st.tab !== next) {
      st.tab = next;
      if (el.input) { el.input.value = ''; autosize(); }
    }
    renderTabs();
    syncDmPeersFromMembers();
    renderDmPeers();
    renderDmBar();
    renderDmMessages();
    renderMembers();
    if (next === 'dm') {
      scrollDmToBottom();
      if (!dm.loaded && !dm.loading) loadDmLive();
      else if (st.open && !document.hidden) markDmRead(dm.selectedId);
    } else {
      renderMessages();
      scrollToBottom();
      if (st.open && !document.hidden) markVisibleRead();
    }
    if (st.open) { syncTypingDmChannel(); renderTyping(); }
    updateSendState();
  }

  // ── 🔒 지정 채팅 실시간 (postgres_changes · 구독자 RLS 로 내 대화 행만 도착) ──
  function onDmRealtimeInsert(row) {
    if (!row || !row.id) return;
    var me = myId();
    if (!me || (row.sender_id !== me && row.recipient_id !== me)) return;   // RLS 로 차단되지만 2차 방어
    var m = dmNormalizeRow(row);
    if (dm.messages.some(function (x) { return x.id === m.id; })) return;
    dm.messages.push(m); dm.messages.sort(sortByTime);
    if (isMainWithPopout()) {
      // ↗ 별도 창이 알림·안 읽음을 담당 → 본 창은 조용히 목록만 갱신 (팝아웃 닫힐 때 서버 기준으로 재동기화)
      renderDmPeers();
      if (st.tab === 'dm') { renderDmBar(); renderDmMessages(); scrollDmToBottom(); }
      return;
    }
    var incoming = m.sender_id !== me;
    var viewing = incoming && st.open && st.tab === 'dm' && dm.selectedId === m.sender_id && !document.hidden;
    if (viewing && dm.loaded) {
      markDmRead(m.sender_id);
    } else if (dm.loaded) {
      recomputeDmUnread();
      if (incoming) playChime(false);
    } else if (incoming) {
      dm.unread[m.sender_id] = (dm.unread[m.sender_id] || 0) + 1;
      dm.unreadTotal = (dm.unreadTotal || 0) + 1;
      renderDmTabBadge();
      playChime(false);
    }
    renderDmPeers();
    if (st.tab === 'dm') { renderDmBar(); renderDmMessages(); scrollDmToBottom(); }
    applyUnreadUI();
  }
  function onDmRealtimeUpdate(row) {
    if (!row || !row.id) return;
    var m = dmNormalizeRow(row);
    var found = false;
    for (var i = 0; i < dm.messages.length; i++) {
      if (dm.messages[i].id === m.id) { dm.messages[i] = m; found = true; break; }
    }
    if (!found) return;
    if (dm.loaded) recomputeDmUnread();
    renderDmPeers();
    if (st.tab === 'dm') { renderDmBar(); renderDmMessages(); }
    applyUnreadUI();
  }
  function onDmRealtimeDelete(oldRow) {
    if (!oldRow || !oldRow.id) return;
    dm.messages = dm.messages.filter(function (x) { return x.id !== oldRow.id; });
    if (dm.loaded) recomputeDmUnread();
    renderDmPeers();
    if (st.tab === 'dm') { renderDmBar(); renderDmMessages(); }
    applyUnreadUI();
  }
  function teardownDmLive() {
    if (dm.channel && sb) {
      try { sb.removeChannel(dm.channel); } catch (e) { /* noop */ }
    }
    dm.channel = null;
  }
  function subscribeDmLive() {
    if (PREVIEW || !sb || !currentProfile || !myId()) return;
    teardownDmLive();
    var ch = sb.channel(DM_CHANNEL_PREFIX + myId());
    ch.on('postgres_changes', { event: 'INSERT', schema: 'public', table: DM_TABLE }, function (payload) { onDmRealtimeInsert(payload && payload.new); })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: DM_TABLE }, function (payload) { onDmRealtimeUpdate(payload && payload.new); })
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table: DM_TABLE }, function (payload) { onDmRealtimeDelete(payload && payload.old); })
      .subscribe();
    dm.channel = ch;
  }

  // ══════════════════════════════════════════════════════════════════════════
  //  ⌨️ 입력 중(typing) 표시 — Supabase Realtime Broadcast (DB 변경 0건)
  //   · 공용 채팅 : 채널 'wonilpro-typing-public' · room_key = ROOM('general')
  //   · 지정 채팅 : 현재 선택한 상대와의 채널 'wonilpro-typing-dm:<정렬 uid1>_<정렬 uid2>'
  //   · 보내기    : input 시 typing:true (1.2초 throttle) · 3초 idle / 전송 / 입력칸 비움 /
  //                 패널 닫기 / 탭 전환 / 탭 숨김 → 즉시 typing:false
  //   · 받기      : 본인 · 다른 DM 방 · 참여자 명단에 없는 uid 무시 · expiresAt = now + 3.8초
  //   · payload   : { room_key, user_id, name, ts, typing } 만 — 메시지 본문은 절대 넣지 않는다
  // ══════════════════════════════════════════════════════════════════════════
  function typingDmKey(peerId) {
    var me = myId();
    if (!me || !peerId || peerId === me) return '';
    return [me, peerId].sort().join(':');
  }
  function typingDmChannelNameFromKey(roomKey) {
    return TYPING_DM_CHANNEL_PREFIX + String(roomKey || '').replace(':', '_');
  }
  function findMemberById(uid) {
    var list = st.members || [];
    for (var i = 0; i < list.length; i++) { if (list[i] && list[i].user_id === uid) return list[i]; }
    return null;
  }
  function activePublicTypingNames() {
    var now = Date.now(), names = [];
    Object.keys(typing.public).forEach(function (uid) {
      var e = typing.public[uid];
      if (!e || e.expiresAt <= now) return;
      if (uid === myId()) return;
      var m = findMemberById(uid);
      if (!m) return;   // 발급 계정(참여자 명단)에 없는 uid 는 표시하지 않음
      names.push(m.name || e.name || '참가자');
    });
    return names;
  }
  function dmPeerIsTypingNow(peerId) {
    if (!peerId || !dm.selectedId || peerId !== dm.selectedId) return false;
    var key = typingDmKey(peerId);
    if (!key || typing.channels.dmRoomKey !== key) return false;
    var e = typing.dm[peerId];
    return !!(e && e.expiresAt > Date.now());
  }
  function buildTypingLabel(names) {
    if (!names || !names.length) return '';
    if (names.length === 1) return names[0] + '님이 입력 중';
    return names[0] + '님 외 ' + (names.length - 1) + '명이 입력 중';
  }
  function currentTypingLabel() {
    if (!st.started || !st.open) return '';
    if (st.tab === 'dm') {
      var p = dm.selectedId ? dmPeer(dm.selectedId) : null;
      if (p && dmPeerIsTypingNow(p.user_id)) return buildTypingLabel([p.name || '참가자']);
      return '';
    }
    return buildTypingLabel(activePublicTypingNames());
  }
  function renderTyping() {
    var text = currentTypingLabel();
    if (el.typing) {
      var on = !!text;
      el.typing.classList.toggle('is-on', on);
      el.typing.setAttribute('data-active', on ? 'true' : 'false');
      el.typing.setAttribute('aria-hidden', on ? 'false' : 'true');
      if (el.typingTxt) el.typingTxt.textContent = text;
    }
    if (el.dmPeers) {
      var chips = el.dmPeers.querySelectorAll('[data-dm-peer]');
      for (var i = 0; i < chips.length; i++) {
        var chip = chips[i];
        var isT = dmPeerIsTypingNow(chip.getAttribute('data-dm-peer'));
        chip.classList.toggle('is-typing', isT);
        var orgEl = chip.querySelector('.wc-dm-peer-org');
        var typEl = chip.querySelector('.wc-dm-peer-typing');
        if (orgEl) orgEl.hidden = isT;
        if (typEl) typEl.hidden = !isT;
      }
    }
  }
  function stopTypingTicker() {
    if (typing.tickTimer) { clearInterval(typing.tickTimer); typing.tickTimer = null; }
  }
  function ensureTypingTicker() {
    if (typing.tickTimer) return;
    typing.tickTimer = setInterval(function () {
      var now = Date.now(), changed = false;
      Object.keys(typing.public).forEach(function (k) {
        if (!typing.public[k] || typing.public[k].expiresAt <= now) { delete typing.public[k]; changed = true; }
      });
      Object.keys(typing.dm).forEach(function (k) {
        if (!typing.dm[k] || typing.dm[k].expiresAt <= now) { delete typing.dm[k]; changed = true; }
      });
      if (!Object.keys(typing.public).length && !Object.keys(typing.dm).length) stopTypingTicker();
      if (changed) renderTyping();
    }, TYPING_TICK_MS);
  }
  function teardownTypingPublic() {
    if (typing.channels.public && sb) {
      try { sb.removeChannel(typing.channels.public); } catch (e) { /* noop */ }
    }
    typing.channels.public = null;
    typing.public = {};
  }
  function subscribeTypingPublic() {
    if (PREVIEW || !sb || !currentProfile || !myId()) return;
    teardownTypingPublic();
    var ch = sb.channel(TYPING_PUBLIC_CHANNEL, { config: { broadcast: { self: false } } });
    ch.on('broadcast', { event: TYPING_EVENT }, function (msg) { onTypingBroadcast('public', msg); })
      .subscribe();
    typing.channels.public = ch;
  }
  function teardownTypingDm(clearDisplay) {
    if (typing.channels.dm && sb) {
      try { sb.removeChannel(typing.channels.dm); } catch (e) { /* noop */ }
    }
    typing.channels.dm = null;
    typing.channels.dmRoomKey = '';
    typing.dm = {};
    if (clearDisplay !== false) renderTyping();
  }
  function syncTypingDmChannel() {
    if (PREVIEW || !sb || !currentProfile || !myId()) return;
    var want = (st.started && st.open && st.tab === 'dm' && dm.selectedId) ? typingDmKey(dm.selectedId) : '';
    if (!want) { teardownTypingDm(true); return; }
    if (typing.channels.dm && typing.channels.dmRoomKey === want) return;
    stopSelfTyping(true);
    teardownTypingDm(false);
    var ch = sb.channel(typingDmChannelNameFromKey(want), { config: { broadcast: { self: false } } });
    ch.on('broadcast', { event: TYPING_EVENT }, function (msg) { onTypingBroadcast('dm', msg); })
      .subscribe();
    typing.channels.dm = ch;
    typing.channels.dmRoomKey = want;
    renderTyping();
  }
  function typingContext() {
    if (PREVIEW || !sb || !st.started || !currentProfile || !myId()) return null;
    if (st.tab === 'dm') {
      if (!st.open || !dm.selectedId || !dm.loaded || dm.error) return null;
      var key = typingDmKey(dm.selectedId);
      if (!key || !typing.channels.dm || typing.channels.dmRoomKey !== key) return null;
      return { roomKey: key, channel: typing.channels.dm };
    }
    if (!typing.channels.public) return null;
    return { roomKey: ROOM, channel: typing.channels.public };
  }
  function sendTypingBroadcast(ctx, on) {
    if (PREVIEW || !sb || !ctx || !ctx.channel || !currentProfile) return false;
    // 최소 정보만 — body·메시지 내용은 어떤 경우에도 payload 에 넣지 않는다.
    var payload = {
      room_key: ctx.roomKey,
      user_id: myId(),
      name: String(currentProfile.displayName || ''),
      ts: Date.now(),
      typing: !!on
    };
    try {
      var res = ctx.channel.send({ type: 'broadcast', event: TYPING_EVENT, payload: payload });
      if (res && typeof res.catch === 'function') res.catch(function () { /* noop */ });
      return true;
    } catch (e) { return false; }
  }
  function stopSelfTyping(sendNow) {
    if (selfTyping.idleTimer) { clearTimeout(selfTyping.idleTimer); selfTyping.idleTimer = null; }
    var wasActive = selfTyping.active;
    var prevRoom = selfTyping.roomKey;
    selfTyping.active = false;
    selfTyping.roomKey = '';
    selfTyping.lastSentAt = 0;
    if (!wasActive || sendNow === false || PREVIEW || !sb) return;
    var ctx = null;
    if (prevRoom === ROOM && typing.channels.public) {
      ctx = { roomKey: prevRoom, channel: typing.channels.public };
    } else if (typing.channels.dm && typing.channels.dmRoomKey === prevRoom) {
      ctx = { roomKey: prevRoom, channel: typing.channels.dm };
    }
    if (ctx) sendTypingBroadcast(ctx, false);
  }
  function onTypingInput() {
    if (PREVIEW || !st.started || !currentProfile || !el.input) return;
    if (!el.input.value.trim()) { stopSelfTyping(true); return; }
    var ctx = typingContext();
    if (!ctx) return;
    var now = Date.now();
    if (selfTyping.active && selfTyping.roomKey !== ctx.roomKey) stopSelfTyping(true);
    if (selfTyping.roomKey !== ctx.roomKey) { selfTyping.active = false; selfTyping.lastSentAt = 0; }
    if (!selfTyping.active || (now - selfTyping.lastSentAt) >= TYPING_THROTTLE_MS) {
      selfTyping.active = true;
      selfTyping.roomKey = ctx.roomKey;
      selfTyping.lastSentAt = now;
      sendTypingBroadcast(ctx, true);
    }
    if (selfTyping.idleTimer) clearTimeout(selfTyping.idleTimer);
    selfTyping.idleTimer = setTimeout(function () {
      selfTyping.idleTimer = null;
      stopSelfTyping(true);
    }, TYPING_IDLE_MS);
  }
  function onTypingBroadcast(mode, msg) {
    try {
      var payload = (msg && msg.payload) ? msg.payload : msg;
      if (!payload || typeof payload !== 'object') return;
      var uid = (typeof payload.user_id === 'string') ? payload.user_id : '';
      var me = myId();
      if (!uid || !me || uid === me) return;                    // 본인 이벤트 무시
      if (typeof payload.typing !== 'boolean') return;
      var roomKey = String(payload.room_key || '');
      if (mode === 'public') {
        if (roomKey !== ROOM) return;
        if (payload.typing) {
          var m = findMemberById(uid);
          if (!m) return;                                       // 발급 계정 명단에 없는 uid 무시
          typing.public[uid] = { name: m.name || '참가자', expiresAt: Date.now() + TYPING_TTL_MS };
          ensureTypingTicker();
        } else {
          delete typing.public[uid];
        }
        renderTyping();
        return;
      }
      var want = typing.channels.dmRoomKey;
      if (!want || roomKey !== want || !dm.selectedId) return;  // 다른 DM 방 이벤트 무시
      if (uid !== dm.selectedId) return;                        // 현재 1:1 상대가 아니면 무시
      if (payload.typing) {
        var p = dmPeer(uid);
        typing.dm[uid] = { name: (p && p.name) || '참가자', expiresAt: Date.now() + TYPING_TTL_MS };
        ensureTypingTicker();
      } else {
        delete typing.dm[uid];
      }
      renderTyping();
    } catch (e) { /* noop */ }
  }

  // ── 알림음 (Web Audio API — 외부 mp3 없이 가볍게) ─────────────────────────
  var audioCtx = null;
  function loadSoundPref() {
    try { st.soundMuted = window.localStorage.getItem(SOUND_MUTED_KEY) === '1'; }
    catch (e) { st.soundMuted = false; }
    updateSoundBtn();
  }
  function saveSoundPref() {
    try { window.localStorage.setItem(SOUND_MUTED_KEY, st.soundMuted ? '1' : '0'); } catch (e) { /* noop */ }
  }
  function updateSoundBtn() {
    if (!el.soundBtn) return;
    el.soundBtn.textContent = st.soundMuted ? '🔕' : '🔔';
    el.soundBtn.setAttribute('aria-pressed', st.soundMuted ? 'false' : 'true');
    el.soundBtn.setAttribute('aria-label', st.soundMuted ? '알림음 켜기' : '알림음 끄기');
    el.soundBtn.title = st.soundMuted ? '알림음 꺼짐 — 눌러서 켜기' : '알림음 켜짐 — 눌러서 끄기';
    el.soundBtn.classList.toggle('is-muted', !!st.soundMuted);
  }
  function getAudioCtx() {
    var AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;
    if (!audioCtx) {
      try { audioCtx = new AC(); } catch (e) { audioCtx = null; }
    }
    return audioCtx;
  }
  function unlockAudio() {
    // 브라우저 자동재생 정책 대응: 첫 클릭·터치·키 입력 때 AudioContext를 조용히 잠금 해제
    try {
      var ctx = getAudioCtx();
      if (ctx && ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        var p = ctx.resume();
        if (p && typeof p.catch === 'function') p.catch(function () { /* noop */ });
      }
    } catch (e) { /* noop */ }
  }
  function playChime(force) {
    if (st.soundMuted && !force) return false;
    var now = Date.now();
    if (!force && now - st.lastChimeAt < CHIME_COOLDOWN_MS) return false;
    st.lastChimeAt = now;
    try {
      var ctx = getAudioCtx();
      if (!ctx) return false;
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        try {
          var rp = ctx.resume();
          if (rp && typeof rp.catch === 'function') rp.catch(function () { /* noop */ });
        } catch (e) { /* noop */ }
      }
      var t0 = ctx.currentTime + 0.02;
      // 부드럽고 또렷한 2음 차임 "딩-동" (약 0.35초)
      [{ f: 987.77, at: 0, dur: 0.16, vol: 0.16 }, { f: 783.99, at: 0.15, dur: 0.22, vol: 0.14 }].forEach(function (n) {
        var osc = ctx.createOscillator();
        var gain = ctx.createGain();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(n.f, t0 + n.at);
        gain.gain.setValueAtTime(0.0001, t0 + n.at);
        gain.gain.exponentialRampToValueAtTime(n.vol, t0 + n.at + 0.025);
        gain.gain.exponentialRampToValueAtTime(0.0001, t0 + n.at + n.dur);
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.start(t0 + n.at);
        osc.stop(t0 + n.at + n.dur + 0.03);
      });
      return true;
    } catch (e) {
      return false;
    }
  }

  // ── 🔔 영상 회의 수신 알림 (전용 클래식 벨소리 · 진동 · 상단 배너 · 브라우저 시스템 알림) ──
  function findCallRoomInBody(body) {
    var s = String(body == null ? '' : body);
    CALL_MARKER_FIND_RE.lastIndex = 0;
    var m;
    while ((m = CALL_MARKER_FIND_RE.exec(s))) {
      var roomId = m[1];
      var start = m.index, end = start + m[0].length;
      var prevCh = start > 0 ? s.charAt(start - 1) : '';
      var nextCh = end < s.length ? s.charAt(end) : '';
      var boundary = (!prevCh || /\s/.test(prevCh)) && (!nextCh || /\s/.test(nextCh));
      if (CALL_ROOM_RE.test(roomId) && boundary) return roomId;
    }
    return null;
  }
  function getNotifyApi() {
    try { return (typeof window.Notification === 'function') ? window.Notification : null; } catch (e) { return null; }
  }
  function getNotifyPermission() {
    var N = getNotifyApi();
    try { return N && typeof N.permission === 'string' ? N.permission : 'unsupported'; } catch (e) { return 'unsupported'; }
  }
  function loadNotifyHintPref() {
    try { notifyHintDismissed = window.localStorage.getItem(NOTIFY_HINT_DISMISSED_KEY) === '1'; }
    catch (e) { notifyHintDismissed = false; }
  }
  function refreshNotifyHint() {
    if (!el.notifyHint) return;
    var show = !!(st.started && getNotifyApi() && getNotifyPermission() === 'default' && !notifyHintDismissed);
    el.notifyHint.hidden = !show;
  }
  function requestNotifyPermission() {
    var N = getNotifyApi();
    if (!N || typeof N.requestPermission !== 'function') { refreshNotifyHint(); return; }
    try {
      var r = N.requestPermission();
      if (r && typeof r.then === 'function') {
        r.then(function (perm) {
          refreshNotifyHint();
          if (perm === 'granted') showToast('브라우저 알림이 허용되었습니다. 탭이 백그라운드일 때도 영상 회의 알림을 받습니다.');
          else if (perm === 'denied') showToast('브라우저 알림이 차단되었습니다. 주소창 왼쪽 사이트 설정에서 변경할 수 있습니다.');
        }).catch(function () { refreshNotifyHint(); });
      } else {
        refreshNotifyHint();
      }
    } catch (e) { refreshNotifyHint(); }
  }
  function dismissNotifyHint() {
    notifyHintDismissed = true;
    try { window.localStorage.setItem(NOTIFY_HINT_DISMISSED_KEY, '1'); } catch (e) { /* noop */ }
    refreshNotifyHint();
  }

  // ── 🔔 꺼진 화면 웹 푸시 (서비스 워커 등록 · 구독 저장 · 토글 · 자동 입장) ──────
  function pushSupported() {
    try {
      return !!(window.isSecureContext && 'serviceWorker' in navigator && 'PushManager' in window
        && 'Notification' in window && typeof window.Notification === 'function');
    } catch (e) { return false; }
  }
  function isIOSDevice() {
    var ua = (navigator && navigator.userAgent) || '';
    if (/iPad|iPhone|iPod/.test(ua)) return true;
    return (navigator && navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  }
  function isStandaloneDisplay() {
    try {
      if (navigator && navigator.standalone === true) return true;
      if (window.matchMedia && window.matchMedia('(display-mode: standalone)').matches) return true;
    } catch (e) { /* noop */ }
    return false;
  }
  function isIOSNeedsHomeScreen() { return isIOSDevice() && !isStandaloneDisplay(); }
  function urlBase64ToUint8Array(base64String) {
    var padding = '='.repeat((4 - (base64String.length % 4)) % 4);
    var base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
    var raw = atob(base64);
    var out = new Uint8Array(raw.length);
    for (var i = 0; i < raw.length; i++) out[i] = raw.charCodeAt(i);
    return out;
  }
  function describeDevice() {
    var ua = (navigator && navigator.userAgent) || '';
    var os = 'PC';
    if (/Android/i.test(ua)) os = 'Android';
    else if (isIOSDevice()) os = 'iPhone';
    else if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Mac OS X|Macintosh/i.test(ua)) os = 'Mac';
    else if (/Linux/i.test(ua)) os = 'Linux';
    var br = '브라우저';
    if (/Edg\//i.test(ua)) br = 'Edge';
    else if (/SamsungBrowser/i.test(ua)) br = 'Samsung Internet';
    else if (/CriOS/i.test(ua)) br = 'Chrome';
    else if (/Chrome\//i.test(ua)) br = 'Chrome';
    else if (/Firefox\//i.test(ua)) br = 'Firefox';
    else if (/Safari\//i.test(ua)) br = 'Safari';
    return (os + ' ' + br).trim().slice(0, 80);
  }
  // ── 📱 안드로이드 앱 브리지 (window.WonilAndroid / window.WonilNative) ────────
  function getNativeBridge() {
    try {
      if (window.WonilAndroid && typeof window.WonilAndroid.getFcmToken === 'function') return window.WonilAndroid;
      if (window.WonilNative && typeof window.WonilNative.getFcmToken === 'function') return window.WonilNative;
    } catch (e) { /* noop */ }
    return null;
  }
  function isNativeApp() { return !!getNativeBridge(); }
  function getNativeFcmToken() {
    try {
      var b = getNativeBridge();
      if (b && typeof b.getFcmToken === 'function') return String(b.getFcmToken() || '').trim();
    } catch (e) { /* noop */ }
    return '';
  }
  function getNativeAppVersion() {
    try {
      var b = getNativeBridge();
      if (b && typeof b.getAppVersion === 'function') return String(b.getAppVersion() || '').trim().slice(0, 40);
    } catch (e) { /* noop */ }
    return '';
  }
  function nativeIsRinging() {
    try {
      var b = getNativeBridge();
      return !!(b && typeof b.isRinging === 'function' && b.isRinging());
    } catch (e) { return false; }
  }
  function nativeStopRing() {
    // 안드로이드 앱 네이티브 수신 화면(IncomingCallActivity)의 벨·진동 정지 요청
    //  · WonilBridge.stopRing() 이 있는 APK 에서만 동작 (없는 구버전 APK 에서는 조용히 무시)
    try {
      var b = getNativeBridge();
      if (b && typeof b.stopRing === 'function') b.stopRing();
    } catch (e) { /* noop */ }
  }
  // ── 🔆 통화 중 화면 꺼짐 방지 (Screen Wake Lock API · 안드로이드 앱 FLAG_KEEP_SCREEN_ON) ──
  //  · 통화(joinCall) 중에만 화면 꺼짐·잠금 방지 요청, 통화 종료(teardownCall)·pagehide 시 반드시 해제
  //  · 백그라운드로 가면 브라우저가 자동 해제하므로 화면이 다시 보일 때(visibilitychange) 통화 중이면 재요청
  //  · 미지원 브라우저·구버전 APK 에서는 조용히 무시 (콘솔 에러 0)
  var wakeLockState = { sentinel: null, requesting: false, nativeOn: false };
  function wakeLockSupported() {
    try { return !!(navigator && navigator.wakeLock && typeof navigator.wakeLock.request === 'function'); } catch (e) { return false; }
  }
  function nativeSetKeepScreenOn(on) {
    // 안드로이드 앱 WonilBridge.setKeepScreenOn() 이 있는 APK 에서만 동작 (없는 구버전 APK 에서는 조용히 무시)
    try {
      var b = getNativeBridge();
      if (b && typeof b.setKeepScreenOn === 'function') {
        b.setKeepScreenOn(!!on);
        wakeLockState.nativeOn = !!on;
      }
    } catch (e) { /* noop */ }
  }
  function requestCallWakeLock() {
    if (!call.active) return;
    nativeSetKeepScreenOn(true);
    if (!wakeLockSupported()) return;
    if (wakeLockState.sentinel || wakeLockState.requesting) return;
    wakeLockState.requesting = true;
    var req;
    try { req = navigator.wakeLock.request('screen'); } catch (e) { wakeLockState.requesting = false; return; }
    Promise.resolve(req).then(function (sentinel) {
      wakeLockState.requesting = false;
      if (!call.active) {   // 요청 중에 통화가 끝났으면 즉시 해제
        try {
          if (sentinel && typeof sentinel.release === 'function') {
            var r0 = sentinel.release();
            if (r0 && typeof r0.catch === 'function') r0.catch(function () { /* noop */ });
          }
        } catch (e) { /* noop */ }
        return;
      }
      wakeLockState.sentinel = sentinel || null;
      try {
        if (sentinel && typeof sentinel.addEventListener === 'function') {
          sentinel.addEventListener('release', function () {
            if (wakeLockState.sentinel === sentinel) wakeLockState.sentinel = null;   // OS·탭 숨김으로 해제됨 → 다시 보일 때 재요청
          });
        }
      } catch (e) { /* noop */ }
    }).catch(function () {
      wakeLockState.requesting = false;   // 권한·정책으로 거부돼도 통화는 그대로 진행
    });
  }
  function releaseCallWakeLock() {
    if (wakeLockState.nativeOn) nativeSetKeepScreenOn(false);   // 통화로 켰던 경우에만 해제 호출
    var s = wakeLockState.sentinel;
    wakeLockState.sentinel = null;
    wakeLockState.requesting = false;
    if (s) {
      try {
        var p = s.release();
        if (p && typeof p.catch === 'function') p.catch(function () { /* noop */ });
      } catch (e) { /* noop */ }
    }
  }
  function syncNativeFcmToken() {
    if (PREVIEW || !st.started || !currentProfile || !sb) return;
    if (!getNativeBridge()) return;
    var token = getNativeFcmToken();
    if (token.length > 20) nativeApp.fcmToken = token;
    if (!nativeApp.fcmToken || nativeApp.fcmToken.length < 20) { updatePushUI(); return; }
    if (nativeApp.tokenSyncing) return;
    var uid = myId();
    if (!uid) return;
    nativeApp.tokenSyncing = true;
    var row = {
      user_id: uid,
      fcm_token: nativeApp.fcmToken,
      platform: 'android',
      device_label: describeDevice(),
      app_version: getNativeAppVersion(),
      updated_at: new Date().toISOString()
    };
    Promise.resolve(sb.from(FCM_TABLE).upsert(row, { onConflict: 'fcm_token' })).then(function (res) {
      if (res && res.error) {
        console.warn('[wonilpro-chat] fcm token upsert failed:', res.error.code || res.error.message || res.error);
      } else if (st.started && myId() === uid) {
        console.info('[wonilpro-chat] android fcm token registered');
      }
    }).catch(function (err) {
      console.warn('[wonilpro-chat] fcm token sync failed:', err && err.message ? err.message : err);
    }).then(function () {
      nativeApp.tokenSyncing = false;
      updatePushUI();
    });
  }
  function scheduleNativeTokenSync() {
    if (PREVIEW || !isNativeApp()) return;
    [800, 2500, 6000].forEach(function (ms) {
      setTimeout(function () { if (st.started && currentProfile) syncNativeFcmToken(); }, ms);
    });
  }

  // ── 📱 안드로이드 앱 비공개 다운로드 (로그인 + 활성 검토자 전용 · 300초 서명 URL) ──
  function formatBytes(n) {
    n = Number(n) || 0;
    if (n <= 0) return '';
    if (n >= 1048576) return (Math.round((n / 1048576) * 10) / 10) + 'MB';
    return Math.max(1, Math.round(n / 1024)) + 'KB';
  }
  function appReleaseNoteText(row) {
    if (!row) return '';
    var parts = ['APK'];
    if (row.version) parts.push('v' + row.version);
    var sz = formatBytes(row.size_bytes);
    if (sz) parts.push(sz);
    parts.push("처음 1회 '출처를 알 수 없는 앱 허용' 필요");
    return parts.join(' · ');
  }
  function updateAppDownloadUI() {
    var btns = el.appBtns || [];
    if (!btns.length) return;
    var loggedIn = !!(st.started && currentProfile);
    var noteText = appReleaseNoteText(appRelease.row);
    (el.appRows || []).forEach(function (row) { row.hidden = !loggedIn; });
    btns.forEach(function (btn) {
      btn.hidden = !loggedIn;
      btn.disabled = !loggedIn || !!appRelease.downloading;
      btn.setAttribute('aria-busy', appRelease.downloading ? 'true' : 'false');
      // [WONIL CHAT COMPACT] 채팅 패널의 ↓ 아이콘 버튼은 툴팁에 버전·용량·안내를 한 줄로 (긴 알약·아래 문구 제거)
      if (btn.id === 'wonilAppBtnChat') {
        btn.title = loggedIn ? appToolTitle(appRelease.row) : '안드로이드 앱 받기 (APK · 로그인 후 비공개 다운로드)';
        btn.setAttribute('aria-label', '안드로이드 앱 받기');
      } else {
        btn.title = noteText || '안드로이드 앱 받기 (APK · 로그인 후 비공개 다운로드)';
      }
    });
    (el.appNotes || []).forEach(function (note) {
      note.hidden = !loggedIn || !noteText;
      note.textContent = loggedIn ? noteText : '';
    });
  }
  function appToolTitle(row) {
    // 예: 안드로이드 앱 받기 (APK v1.0.1 · 4.6MB · 처음 1회 출처 허용 필요)
    if (!row) return '안드로이드 앱 받기 (APK · 로그인 후 비공개 다운로드)';
    var bits = [row.version ? ('APK v' + row.version) : 'APK'];
    var sz = formatBytes(row.size_bytes);
    if (sz) bits.push(sz);
    bits.push('처음 1회 출처 허용 필요');
    return '안드로이드 앱 받기 (' + bits.join(' · ') + ')';
  }
  function loadAppRelease() {
    if (PREVIEW || !sb || !st.started || !currentProfile) return Promise.resolve(null);
    appRelease.loading = true;
    return Promise.resolve(sb.from(APP_RELEASE_TABLE)
      .select('version, version_code, storage_path, file_name, size_bytes, sha256, notes, published_at')
      .eq('platform', 'android').eq('is_current', true)
      .order('published_at', { ascending: false }).limit(1).maybeSingle()
    ).then(function (res) {
      appRelease.loading = false;
      if (res && res.error) {
        console.warn('[wonilpro-chat] app release query failed:', res.error.code || res.error.message || res.error);
        return null;
      }
      appRelease.row = (res && res.data) || null;
      updateAppDownloadUI();
      return appRelease.row;
    }).catch(function (err) {
      appRelease.loading = false;
      console.warn('[wonilpro-chat] app release query error:', err && err.message ? err.message : err);
      return null;
    });
  }
  function appDownloadErrorText(err) {
    var msg = String((err && (err.message || err.error_description || err.error)) || '');
    var status = err && (err.status || err.statusCode);
    if ((err && err.code === '42501') || status === 403 || /row-level|policy|permission denied/i.test(msg)) {
      return '검토자 권한이 필요합니다. 활성 계정으로 로그인해 주세요.';
    }
    if (status === 404 || /not found|object not found|does not exist/i.test(msg)) {
      return '배포 파일을 준비 중입니다. 잠시 후 다시 시도해 주세요.';
    }
    if (status === 401 || /jwt|expired|unauthorized/i.test(msg)) {
      return '로그인이 필요합니다. 다시 로그인해 주세요.';
    }
    return '안드로이드 앱을 내려받지 못했습니다: ' + (msg || '네트워크 오류');
  }
  function downloadAppRelease(row) {
    if (!row || !row.storage_path) {
      appRelease.downloading = false; updateAppDownloadUI();
      showToast('배포 파일을 준비 중입니다. 잠시 후 다시 시도해 주세요.');
      return;
    }
    var fileName = row.file_name || ('wonilpro-app-v' + (row.version || '1.0.0') + '.apk');
    Promise.resolve(sb.storage.from(APP_RELEASE_BUCKET).createSignedUrl(row.storage_path, APP_SIGNED_URL_TTL, { download: fileName }))
      .then(function (res) {
        if (!res || res.error || !res.data || !res.data.signedUrl) {
          var err = res && res.error;
          if (err && typeof isAuthError === 'function' && isAuthError(err)) {
            return failToLogin('세션이 만료되었거나 접근 권한이 없어 로그인 화면으로 돌아왔습니다.');
          }
          throw (err || new Error('signed url missing'));
        }
        var a = document.createElement('a');
        a.href = res.data.signedUrl;
        a.download = fileName;
        a.rel = 'noopener';
        a.style.display = 'none';
        document.body.appendChild(a);
        try { a.click(); } catch (e) { window.location.href = res.data.signedUrl; }
        setTimeout(function () { try { a.remove(); } catch (e) { /* noop */ } }, 1500);
        showToast('내려받은 ' + fileName + '를 눌러 설치 → \'출처를 알 수 없는 앱 설치\' 허용 → 완료');
      }).catch(function (err) {
        console.warn('[wonilpro-chat] app download failed:', err && err.message ? err.message : err);
        showToast(appDownloadErrorText(err));
      }).then(function () {
        appRelease.downloading = false;
        updateAppDownloadUI();
      });
  }
  function handleAppDownloadClick(ev) {
    if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
    if (!st.started || !currentProfile || !sb || PREVIEW) return;
    if (appRelease.downloading) return;
    appRelease.downloading = true;
    updateAppDownloadUI();
    if (appRelease.row) { downloadAppRelease(appRelease.row); return; }
    loadAppRelease().then(function (row) {
      if (!row) {
        appRelease.downloading = false; updateAppDownloadUI();
        showToast('배포 파일을 준비 중입니다. 잠시 후 다시 시도해 주세요.');
        return;
      }
      downloadAppRelease(row);
    });
  }

  function updatePushUI() {
    if (!el.pushRow || !el.pushBtn) return;
    var show = !!(st.started && currentProfile && !PREVIEW);
    el.pushRow.hidden = !show;
    if (!show) return;
    var btn = el.pushBtn, note = el.pushNote;
    var nativeBridge = getNativeBridge();
    if (nativeBridge) {
      btn.classList.remove('is-denied', 'is-busy');
      btn.classList.add('is-on');
      btn.setAttribute('aria-pressed', 'true');
      btn.innerHTML = PUSH_BELL_SVG;
      btn.setAttribute('aria-label', nativeApp.fcmToken ? '안드로이드 앱 알림 켜짐' : '안드로이드 앱 알림 준비 중');
      btn.disabled = true;
      btn.title = nativeApp.fcmToken
        ? '안드로이드 앱 알림 켜짐 — FCM 알림으로 잠금화면 통화 벨이 울립니다'
        : '안드로이드 앱 알림 준비 중… — FCM 알림으로 잠금화면 통화 벨이 울립니다';
      var needPerm = false;
      try { needPerm = (typeof nativeBridge.hasNotificationPermission === 'function') && !nativeBridge.hasNotificationPermission(); } catch (e) { /* noop */ }
      if (note) {
        note.hidden = !needPerm;
        note.textContent = needPerm ? '알림 권한을 허용하면 잠금화면에 영상 회의 초대가 울립니다.' : '';
      }
      return;
    }
    btn.classList.remove('is-on', 'is-denied', 'is-busy');
    btn.disabled = false;
    btn.innerHTML = PUSH_BELL_SVG;   // [WONIL CHAT COMPACT] 긴 알약 문구 → 종 아이콘(SVG, currentColor) 버튼 — 상태는 색·툴팁·aria-pressed 로
    var noteText = '', noteVisible = false;
    var titleText = '꺼진 화면 알림 꺼짐 — 클릭해서 켜기 (폰 화면이 꺼져 있어도 영상 회의 알림 받기)';
    if (isIOSNeedsHomeScreen()) {
      btn.setAttribute('aria-pressed', 'false');
      btn.setAttribute('aria-label', '꺼진 화면 알림 — 아이폰 홈 화면 추가 안내');
      titleText = '꺼진 화면 알림 — ' + IOS_ADD_HOME_HINT;
      noteText = IOS_ADD_HOME_HINT; noteVisible = true;
    } else if (!push.supported) {
      btn.setAttribute('aria-pressed', 'false');
      btn.setAttribute('aria-label', '이 브라우저는 꺼진 화면 알림을 지원하지 않습니다');
      titleText = '이 브라우저는 꺼진 화면 알림을 지원하지 않습니다';
      btn.disabled = true;
    } else if (push.permission === 'denied') {
      btn.classList.add('is-denied');
      btn.setAttribute('aria-pressed', 'false');
      btn.setAttribute('aria-label', '꺼진 화면 알림 차단됨 — 브라우저 설정에서 허용 필요');
      titleText = '꺼진 화면 알림 차단됨 — 주소창 왼쪽 사이트 설정(자물쇠) → 알림 → 허용';
      noteText = '주소창 왼쪽 사이트 설정(자물쇠) → 알림 → 허용으로 바꾼 뒤 다시 눌러 주세요.';
      noteVisible = true;
    } else if (push.subscribed) {
      btn.classList.add('is-on');
      btn.setAttribute('aria-pressed', 'true');
      btn.setAttribute('aria-label', '꺼진 화면 알림 켜짐 — 눌러서 끄기');
      titleText = '꺼진 화면 알림 켜짐 — 눌러서 끄기';
    } else {
      btn.setAttribute('aria-pressed', 'false');
      btn.setAttribute('aria-label', '꺼진 화면 알림 꺼짐 — 클릭해서 켜기');
    }
    btn.title = titleText;
    if (push.busy) { btn.classList.add('is-busy'); btn.disabled = true; }
    if (note) { note.hidden = !noteVisible; note.textContent = noteVisible ? noteText : ''; }
  }
  function ensureServiceWorker() {
    if (PREVIEW || !pushSupported()) return Promise.resolve(null);
    if (push.swReg) return Promise.resolve(push.swReg);
    if (push.swPromise) return push.swPromise;
    try {
      push.swPromise = navigator.serviceWorker.register(PUSH_SW_URL).then(function (reg) {
        push.swReg = reg;
        return reg;
      }).catch(function (err) {
        push.swPromise = null;
        console.warn('[wonilpro-chat] sw register failed:', err);
        return null;
      });
    } catch (err) {
      console.warn('[wonilpro-chat] sw register error:', err);
      return Promise.resolve(null);
    }
    return push.swPromise;
  }
  function waitServiceWorkerReady(timeoutMs) {
    return new Promise(function (resolve) {
      var done = false;
      var timer = setTimeout(function () { if (!done) { done = true; resolve(null); } }, timeoutMs || 5000);
      try {
        navigator.serviceWorker.ready.then(function (reg) {
          if (done) return; done = true; clearTimeout(timer); resolve(reg);
        }).catch(function () { if (!done) { done = true; clearTimeout(timer); resolve(null); } });
      } catch (e) { if (!done) { done = true; clearTimeout(timer); resolve(null); } }
    });
  }
  function refreshPushSubscriptionState() {
    if (PREVIEW) return;
    push.supported = pushSupported();
    try { push.permission = getNotifyPermission(); } catch (e) { push.permission = 'unsupported'; }
    if (!push.supported) { updatePushUI(); return; }
    ensureServiceWorker();
    if (!st.started || !currentProfile || !sb) { updatePushUI(); return; }
    if (push.syncing) return;
    push.syncing = true;
    var uid = myId();
    ensureServiceWorker().then(function (reg) {
      if (!reg) return null;
      return reg.pushManager.getSubscription();
    }).then(function (sub) {
      if (st.started && myId() !== uid) return null;
      if (!sub || !sub.endpoint) { push.sub = null; push.subscribed = false; return null; }
      push.sub = sub;
      return Promise.resolve(sb.from(PUSH_TABLE).select('id').eq('endpoint', sub.endpoint).maybeSingle()).then(function (res) {
        if (res && res.error) { console.warn('[wonilpro-chat] push state query failed:', res.error); push.subscribed = false; return; }
        push.subscribed = !!(res && res.data);
      });
    }).catch(function (err) {
      console.warn('[wonilpro-chat] push state sync failed:', err);
    }).then(function () {
      push.syncing = false;
      if (st.started && currentProfile && myId() === uid) {
        try { push.permission = getNotifyPermission(); } catch (e) { /* noop */ }
        updatePushUI();
      }
    });
  }
  function requestPushPermission() {
    var N = getNotifyApi();
    if (!N || typeof N.requestPermission !== 'function') return Promise.resolve('unsupported');
    return new Promise(function (resolve) {
      var settled = false;
      function finish(p) { if (!settled) { settled = true; resolve(p); } }
      try {
        var r = N.requestPermission(function (perm) { finish(perm); });
        if (r && typeof r.then === 'function') r.then(finish).catch(function () { finish('denied'); });
      } catch (e) { finish('denied'); }
    });
  }
  function upsertPushSubscription(sub) {
    var json = {};
    try { json = (sub && typeof sub.toJSON === 'function') ? sub.toJSON() : {}; } catch (e) { json = {}; }
    var keys = (json && json.keys) || {};
    var p256dh = keys.p256dh || '', auth = keys.auth || '';
    if (!sub || !sub.endpoint || !p256dh || !auth) return Promise.reject(new Error('구독 키를 읽지 못했습니다.'));
    var row = {
      user_id: myId(),
      endpoint: sub.endpoint,
      p256dh: p256dh,
      auth: auth,
      device_label: describeDevice(),
      updated_at: new Date().toISOString()
    };
    return Promise.resolve(sb.from(PUSH_TABLE).upsert(row, { onConflict: 'endpoint' })).then(function (res) {
      if (res && res.error) throw res.error;
      return res;
    });
  }
  function enablePush() {
    if (!st.started || !currentProfile) return;
    if (isIOSNeedsHomeScreen()) { showToast(IOS_ADD_HOME_HINT); updatePushUI(); return; }
    if (!push.supported) { showToast('이 브라우저는 꺼진 화면 알림을 지원하지 않습니다.'); return; }
    if (push.permission === 'denied') {
      showToast('알림이 차단되어 있습니다. 주소창 왼쪽 사이트 설정에서 알림을 허용으로 바꿔 주세요.');
      updatePushUI();
      return;
    }
    if (push.busy) return;
    push.busy = true; updatePushUI();
    requestPushPermission().then(function (perm) {
      push.permission = perm || getNotifyPermission();
      if (push.permission !== 'granted') {
        if (push.permission === 'denied') showToast('알림 권한이 거부되었습니다. 브라우저 설정에서 허용으로 바꿀 수 있습니다.');
        else showToast('알림 권한이 허용되지 않았습니다.');
        return null;
      }
      return ensureServiceWorker().then(function (reg) {
        return waitServiceWorkerReady(6000).then(function (readyReg) {
          var target = reg || readyReg;
          if (!target || !target.pushManager) throw new Error('서비스 워커를 준비하지 못했습니다.');
          return target.pushManager.getSubscription().then(function (existing) {
            if (existing) return existing;
            return target.pushManager.subscribe({
              userVisibleOnly: true,
              applicationServerKey: urlBase64ToUint8Array(PUSH_VAPID_PUBLIC_KEY)
            });
          });
        });
      }).then(function (sub) {
        if (!sub) return null;
        return upsertPushSubscription(sub).then(function () {
          push.sub = sub;
          push.subscribed = true;
          refreshNotifyHint();
          showToast('꺼진 화면 알림이 켜졌습니다. 이제 폰 화면이 꺼져 있어도 영상 회의 알림이 도착합니다.');
        });
      });
    }).catch(function (err) {
      console.warn('[wonilpro-chat] push enable failed:', err);
      if (typeof isAuthError === 'function' && isAuthError(err)) {
        return failToLogin('세션이 만료되었거나 접근 권한이 없어 로그인 화면으로 돌아왔습니다.');
      }
      var msg = String((err && err.message) || '');
      if (err && err.code === '23505') {
        showToast('다른 계정에서 이미 등록된 기기입니다. 이전 계정에서 알림을 끄거나 브라우저 알림을 초기화해 주세요.');
      } else if (/denied|permission/i.test(msg)) {
        showToast('알림 권한이 거부되었습니다. 브라우저 설정에서 알림을 허용으로 바꿔 주세요.');
      } else {
        showToast('꺼진 화면 알림을 켜지 못했습니다: ' + (msg || '브라우저 또는 네트워크 오류'));
      }
    }).then(function () {
      push.busy = false;
      try { push.permission = getNotifyPermission(); } catch (e) { /* noop */ }
      updatePushUI();
    });
  }
  function disablePush() {
    if (push.busy) return;
    push.busy = true; updatePushUI();
    var sub = push.sub;
    var endpoint = (sub && sub.endpoint) || '';
    var delRow = Promise.resolve();
    if (endpoint && sb && myId()) {
      delRow = Promise.resolve(sb.from(PUSH_TABLE).delete().eq('endpoint', endpoint)).then(function (res) {
        if (res && res.error) console.warn('[wonilpro-chat] push row delete failed:', res.error);
      }).catch(function (err) { console.warn('[wonilpro-chat] push row delete failed:', err); });
    }
    delRow.then(function () {
      if (sub && typeof sub.unsubscribe === 'function') {
        return Promise.resolve(sub.unsubscribe()).catch(function (err) { console.warn('[wonilpro-chat] unsubscribe failed:', err); });
      }
      return null;
    }).then(function () {
      push.sub = null;
      push.subscribed = false;
      showToast('꺼진 화면 알림이 꺼졌습니다.');
    }).catch(function (err) {
      console.warn('[wonilpro-chat] push disable failed:', err);
      showToast('꺼진 화면 알림을 끄지 못했습니다.');
    }).then(function () {
      push.busy = false;
      try { push.permission = getNotifyPermission(); } catch (e) { /* noop */ }
      updatePushUI();
    });
  }
  function onPushBtnClick() {
    if (!st.started || !currentProfile || push.busy) return;
    if (push.permission === 'denied') {
      showToast('알림이 차단되어 있습니다. 주소창 왼쪽 사이트 설정에서 알림을 허용으로 바꿔 주세요.');
      updatePushUI();
      return;
    }
    if (push.subscribed) disablePush(); else enablePush();
  }
  // Edge Function send-call-push 호출 — 실패해도 회의 입장은 막지 않고 조용히 warn
  function sendCallPush(roomId) {
    roomId = String(roomId || '');
    if (PREVIEW || !CALL_ROOM_RE.test(roomId)) return;
    if (!sb || !myId() || typeof SUPABASE_URL !== 'string' || typeof SUPABASE_ANON_KEY !== 'string') return;
    var senderEndpoint = (push.sub && push.sub.endpoint) ? push.sub.endpoint : '';
    Promise.resolve(sb.auth.getSession()).then(function (res) {
      var sess = res && res.data && res.data.session;
      var token = sess && sess.access_token ? sess.access_token : '';
      if (!token) return null;
      var body = { roomId: roomId };
      if (senderEndpoint) body.senderEndpoint = senderEndpoint;
      var senderFcmToken = getNativeFcmToken();   // 안드로이드 앱 발신 기기(자기 자신)는 FCM 발송에서 제외
      if (senderFcmToken) body.senderFcmToken = senderFcmToken;
      return fetch(SUPABASE_URL + PUSH_FN_PATH, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': SUPABASE_ANON_KEY,
          'Authorization': 'Bearer ' + token
        },
        body: JSON.stringify(body)
      });
    }).then(function (res) {
      if (res && !res.ok) console.warn('[wonilpro-chat] send-call-push failed:', res.status);
    }).catch(function (err) {
      console.warn('[wonilpro-chat] send-call-push error:', err);
    });
  }
  // 알림 탭 → '/?join=WonilRoom-...' 또는 sw.js postMessage({type:'wonil-join-call', roomId})
  function captureJoinFromUrl() {
    try {
      var url = new URL(window.location.href);
      var j = url.searchParams.get('join');
      if (!j || !CALL_ROOM_RE.test(j)) return '';
      url.searchParams.delete('join');
      var qs = url.searchParams.toString();
      var clean = url.pathname + (qs ? '?' + qs : '') + (url.hash || '');
      try { window.history.replaceState(null, '', clean); } catch (e) { /* noop */ }
      pendingJoinRoomId = j;
      try { window.sessionStorage.setItem(PENDING_JOIN_KEY, j); } catch (e) { /* noop */ }
      return j;
    } catch (e) { return ''; }
  }
  function clearPendingJoin() {
    pendingJoinRoomId = '';
    try { window.sessionStorage.removeItem(PENDING_JOIN_KEY); } catch (e) { /* noop */ }
  }
  function getPendingJoin() {
    if (pendingJoinRoomId && CALL_ROOM_RE.test(pendingJoinRoomId)) return pendingJoinRoomId;
    try {
      var saved = window.sessionStorage.getItem(PENDING_JOIN_KEY) || '';
      if (saved && CALL_ROOM_RE.test(saved)) { pendingJoinRoomId = saved; return saved; }
    } catch (e) { /* noop */ }
    return '';
  }
  function handleJoinCallRequest(roomId) {
    roomId = String(roomId || '');
    if (!CALL_ROOM_RE.test(roomId)) return false;
    if (st.started && currentProfile) {
      clearPendingJoin();
      hideCallConfirm();
      openCallModal(roomId);   // 로그인 완료 상태 → 확인 창 없이 바로 해당 방 입장
      return true;
    }
    pendingJoinRoomId = roomId;   // 로그인 전 → 로그인 직후 자동 입장하도록 임시 저장
    try { window.sessionStorage.setItem(PENDING_JOIN_KEY, roomId); } catch (e) { /* noop */ }
    return false;
  }
  function consumePendingJoin() {
    var rid = getPendingJoin();
    if (!rid || !st.started || !currentProfile) return false;
    clearPendingJoin();
    hideCallConfirm();
    openCallModal(rid);
    return true;
  }
  function bindServiceWorkerMessages() {
    try {
      if ('serviceWorker' in navigator && navigator.serviceWorker && typeof navigator.serviceWorker.addEventListener === 'function') {
        navigator.serviceWorker.addEventListener('message', function (ev) {
          var d = ev && ev.data;
          if (d && d.type === 'wonil-join-call') handleJoinCallRequest(String(d.roomId || ''));
        });
      }
    } catch (e) { /* noop */ }
    // 안드로이드 앱 네이티브 → 웹 이벤트 (FCM 토큰 갱신 · 알림 탭/딥링크 입장)
    try {
      window.addEventListener('wonil-native-fcm-token', function (ev) {
        var t = ev && ev.detail && ev.detail.token ? String(ev.detail.token) : '';
        if (t) { nativeApp.fcmToken = t; syncNativeFcmToken(); }
      });
      window.addEventListener('wonil-join-call', function (ev) {
        var rid = ev && ev.detail && ev.detail.roomId ? String(ev.detail.roomId) : '';
        if (rid) handleJoinCallRequest(rid);
      });
    } catch (e) { /* noop */ }
  }
  function stopRingToneNodes() {
    ringNodes.forEach(function (n) {
      try { n.stop(); } catch (e) { /* noop */ }
      try { n.disconnect(); } catch (e) { /* noop */ }
    });
    ringNodes = [];
  }
  function playRingBurst() {
    // 클래식 전화벨: 440Hz + 480Hz 듀얼 톤을 1.3초 울리고 2초 쉬는 패턴 (16Hz 진폭 변조 '따르르르—')
    if (st.soundMuted) return false;
    try {
      var ctx = getAudioCtx();
      if (!ctx) return false;
      if (ctx.state === 'suspended' && typeof ctx.resume === 'function') {
        try {
          var rp = ctx.resume();
          if (rp && typeof rp.catch === 'function') rp.catch(function () { /* noop */ });
        } catch (e) { /* noop */ }
      }
      var t0 = ctx.currentTime + 0.02;
      var dur = INCOMING_RING_ON_MS / 1000;
      var master = ctx.createGain();
      var toneMix = ctx.createGain();
      toneMix.gain.setValueAtTime(0.5, t0);
      INCOMING_RING_TONES.forEach(function (freq) {
        var osc = ctx.createOscillator();
        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, t0);
        osc.connect(toneMix);
        osc.start(t0);
        osc.stop(t0 + dur + 0.05);
        ringNodes.push(osc);
      });
      toneMix.connect(master);
      // 16Hz 트레몰로(진폭 변조)로 부드러운 '따르르르—' 벨 느낌
      var lfo = ctx.createOscillator();
      var lfoGain = ctx.createGain();
      lfo.type = 'sine';
      lfo.frequency.setValueAtTime(INCOMING_RING_TREMOLO_HZ, t0);
      lfoGain.gain.setValueAtTime(0.055, t0);
      lfo.connect(lfoGain);
      lfoGain.connect(master.gain);
      lfo.start(t0);
      lfo.stop(t0 + dur + 0.05);
      ringNodes.push(lfo);
      master.gain.setValueAtTime(0.0001, t0);
      master.gain.exponentialRampToValueAtTime(0.11, t0 + 0.04);
      master.gain.setValueAtTime(0.11, t0 + Math.max(0.05, dur - 0.08));
      master.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
      master.connect(ctx.destination);
      return true;
    } catch (e) {
      return false;
    }
  }
  function bumpIncomingGen() {
    incoming.gen = (incoming.gen || 0) + 1;
    return incoming.gen;
  }
  function clearIncomingAudio() {
    bumpIncomingGen();   // 지연 실행 중인 벨 타이머·audio.play() then·폴백 콜백을 모두 무효화
    if (incoming.bellDoneTimer) { clearTimeout(incoming.bellDoneTimer); incoming.bellDoneTimer = null; }
    if (incoming.ringTimer) { clearInterval(incoming.ringTimer); incoming.ringTimer = null; }
    stopRingToneNodes();
    var audio = incoming.audio;
    incoming.audio = null;
    incoming.audioPlaying = false;
    incoming.audioBlocked = false;
    if (audio) {
      try { audio.pause(); } catch (e) { /* noop */ }
      try { audio.currentTime = 0; } catch (e) { /* noop */ }
      try { audio.removeAttribute('src'); audio.load(); } catch (e) { /* noop */ }
    }
  }
  function startClassicFallbackLoop(gen) {
    if (incoming.ringTimer || !incoming.active || st.soundMuted) return;
    if (gen == null) gen = incoming.gen;
    if (gen !== incoming.gen) return;
    incoming.ringTimer = setInterval(function () {
      if (!incoming.active || gen !== incoming.gen) {
        if (incoming.ringTimer) { clearInterval(incoming.ringTimer); incoming.ringTimer = null; }
        return;
      }
      if (Date.now() >= incoming.expiresAt) { stopIncomingCall(); return; }
      if (!st.soundMuted) playRingBurst();
    }, INCOMING_RING_CYCLE_MS);
  }
  function startChallengeRingAudio(gen) {
    // 따르르릉 벨이 끝나자마자 챌린지 로고송 재생 (loop=false · 볼륨 0.85)
    if (gen == null) gen = incoming.gen;
    if (!incoming.active || gen !== incoming.gen || st.soundMuted) return;
    var A = window.Audio;
    if (typeof A !== 'function') { incoming.audioBlocked = true; startClassicFallbackLoop(gen); return; }
    var audio;
    try {
      audio = new A(INCOMING_RING_FILE);
      audio.loop = false;
      audio.volume = INCOMING_RING_AUDIO_VOLUME;
      audio.preload = 'auto';
    } catch (e) {
      incoming.audioBlocked = true;
      startClassicFallbackLoop(gen);
      return;
    }
    incoming.audio = audio;
    var fellBack = false;
    function useFallback() {
      if (fellBack || incoming.audio !== audio || !incoming.active || gen !== incoming.gen) return;
      fellBack = true;
      incoming.audioBlocked = true;
      incoming.audioPlaying = false;
      try { audio.pause(); } catch (e) { /* noop */ }
      try { audio.currentTime = 0; } catch (e) { /* noop */ }
      startClassicFallbackLoop(gen);   // 브라우저 정책·로드 실패 시 클래식 벨 반복 폴백 (콘솔 에러 없음)
    }
    try { audio.addEventListener('error', useFallback); } catch (e) { /* noop */ }
    var p = null;
    try { p = audio.play(); } catch (e) { useFallback(); return; }
    if (p && typeof p.then === 'function') {
      p.then(function () {
        if (incoming.audio !== audio) return;                    // 이미 정지됨
        if (!incoming.active || gen !== incoming.gen) {
          try { audio.pause(); audio.currentTime = 0; } catch (e) { /* noop */ }   // 정지 뒤 뒤늦게 시작된 재생 즉시 멈춤
          return;
        }
        incoming.audioPlaying = true;
      }).catch(function () { useFallback(); });
    } else {
      incoming.audioPlaying = true;
    }
  }
  function startIncomingRingtone() {
    clearIncomingAudio();
    if (st.soundMuted) return;
    if (nativeIsRinging()) return;   // 안드로이드 앱 수신 화면이 이미 우리 벨소리를 재생 중 → 중복 벨 방지
    var gen = incoming.gen;          // clearIncomingAudio 가 올린 새 세대 — 이 세대에서만 벨·로고송을 시작한다
    playRingBurst();   // 1) 따르르릉— 클래식 전화 벨소리 1회 (1.3초)
    incoming.bellDoneTimer = setTimeout(function () {
      incoming.bellDoneTimer = null;
      if (!incoming.active || gen !== incoming.gen) return;   // 벨 도중 정지됨 → 로고송 재생 금지
      startChallengeRingAudio(gen);   // 2) 끝나자마자 챌린지 로고송
    }, INCOMING_RING_START_DELAY_MS);
  }
  function vibrateIncomingPattern() {
    try {
      if (typeof navigator.vibrate === 'function') navigator.vibrate(INCOMING_VIBRATE_PATTERN.slice());
    } catch (e) { /* noop */ }
  }
  function startIncomingVibrate() {
    var gen = incoming.gen;
    if (incoming.vibrateTimer) { clearInterval(incoming.vibrateTimer); incoming.vibrateTimer = null; }
    vibrateIncomingPattern();
    incoming.vibrateTimer = setInterval(function () {
      if (!incoming.active || gen !== incoming.gen) {
        if (incoming.vibrateTimer) { clearInterval(incoming.vibrateTimer); incoming.vibrateTimer = null; }
        return;
      }
      if (Date.now() >= incoming.expiresAt) { stopIncomingCall(); return; }
      vibrateIncomingPattern();
    }, INCOMING_RING_CYCLE_MS);
  }
  function stopIncomingVibrate(force) {
    var had = !!incoming.vibrateTimer;
    if (incoming.vibrateTimer) { clearInterval(incoming.vibrateTimer); incoming.vibrateTimer = null; }
    if (!had && !force) return;   // 울고 있던 진동이 없으면 불필요한 vibrate(0) 호출 생략
    try {
      if (typeof navigator.vibrate === 'function') navigator.vibrate(0);
    } catch (e) { /* noop */ }
  }
  // ── 🔕 통화 종료(call-end) 신호 — 수신 벨·로고송을 원격에서도 즉시 정지 ──────────
  //  · 수신 기기: 방별 채널 'wonilpro-ring:<roomId>' 를 잠깐 구독해 두고, 발신자가 끊으면(call-end) stopIncomingCall()
  //  · 통화 중인 기기: 같은 채널을 구독해 두고, teardownCall()에서 call-end 를 브로드캐스트
  //  · 같은 브라우저의 다른 탭·창끼리는 BroadcastChannel('wonilpro-call-sync') 로도 즉시 공유
  function closeIncomingRingChannel() {
    var ch = incoming.ringChannel;
    incoming.ringChannel = null;
    if (ch) {
      try { if (sb && typeof sb.removeChannel === 'function') sb.removeChannel(ch); } catch (e) { /* noop */ }
    }
  }
  function subscribeIncomingRingChannel(roomId) {
    closeIncomingRingChannel();
    if (PREVIEW || !sb || !CALL_ROOM_RE.test(roomId)) return;
    var ch;
    try {
      ch = sb.channel(CALL_RING_CHANNEL_PREFIX + roomId, { config: { broadcast: { self: false } } });
    } catch (e) { return; }
    try {
      ch.on('broadcast', { event: 'call-end' }, function (msg) {
        if (incoming.ringChannel !== ch || !incoming.active) return;
        stopIncomingCall();   // 발신자가 통화를 끊었다 → 따르르릉·로고송·진동 즉시 정지
      });
    } catch (e) { /* noop */ }
    try { ch.subscribe(); } catch (e) { /* noop */ }
    incoming.ringChannel = ch;
  }
  function closeCallRingChannel() {
    var ch = call.ringChannel;
    call.ringChannel = null;
    if (ch) {
      try { if (sb && typeof sb.removeChannel === 'function') sb.removeChannel(ch); } catch (e) { /* noop */ }
    }
  }
  function subscribeCallRingChannel(roomId) {
    closeCallRingChannel();
    if (PREVIEW || !sb || !CALL_ROOM_RE.test(roomId)) return;
    var ch;
    try {
      ch = sb.channel(CALL_RING_CHANNEL_PREFIX + roomId, { config: { broadcast: { self: false } } });
    } catch (e) { return; }
    try { ch.subscribe(); } catch (e) { /* noop */ }
    call.ringChannel = ch;
  }
  function broadcastCallRingEnd(roomId) {
    var ch = call.ringChannel;
    if (!ch || !roomId) return;
    try {
      var r = ch.send({ type: 'broadcast', event: 'call-end', payload: { roomId: roomId, ts: Date.now() } });
      if (r && typeof r.catch === 'function') r.catch(function () { /* noop */ });
    } catch (e) { /* noop */ }
  }
  var callSyncCh = null;
  function getCallSyncChannel() {
    if (callSyncCh) return callSyncCh;
    try {
      if (typeof BroadcastChannel === 'function') {
        callSyncCh = new BroadcastChannel(CALL_SYNC_CHANNEL_NAME);
        callSyncCh.onmessage = function (ev) { onCallSyncMessage(ev && ev.data); };
      }
    } catch (e) { callSyncCh = null; }
    return callSyncCh;
  }
  function onCallSyncMessage(d) {
    if (!d || typeof d !== 'object') return;
    if (d.type === 'wonil-call-joined' || d.type === 'wonil-call-ended') {
      if (incoming.active) stopIncomingCall();   // 다른 탭에서 통화에 들어갔거나 끊었다 → 이 탭의 벨도 정지
      else nativeStopRing();
    }
  }
  function postCallSync(type, roomId) {
    var msg = { type: type, roomId: String(roomId || ''), ts: Date.now() };
    try {
      var ch = getCallSyncChannel();
      if (ch && typeof ch.postMessage === 'function') ch.postMessage(msg);
    } catch (e) { /* noop */ }
    try { window.localStorage.setItem(CALL_SYNC_LS_KEY, JSON.stringify(msg)); } catch (e) { /* noop */ }
  }
  function bindCallSyncFallback() {
    try {
      window.addEventListener('storage', function (ev) {
        if (!ev || ev.key !== CALL_SYNC_LS_KEY || !ev.newValue) return;
        try { onCallSyncMessage(JSON.parse(ev.newValue)); } catch (e) { /* noop */ }
      });
    } catch (e) { /* noop */ }
  }
  function showIncomingBanner(callerName) {
    if (!el.incomingBanner || !el.incomingText) return;
    el.incomingText.textContent = '📹 ' + (callerName || '참가자') + ' 님이 영상 회의를 시작했어요';
    el.incomingBanner.hidden = false;
  }
  function hideIncomingBanner() {
    if (el.incomingBanner) el.incomingBanner.hidden = true;
    if (el.incomingText) el.incomingText.textContent = '';
  }
  function showSystemCallNotification(roomId, callerName) {
    try {
      if (!document.hidden) return;   // 탭이 백그라운드일 때만 브라우저 시스템 알림
      var N = getNotifyApi();
      if (!N || N.permission !== 'granted') return;
      var n = new N(INCOMING_NOTIFY_TITLE, {
        body: (callerName || '참가자') + ' 님이 영상 회의를 시작했어요',
        tag: roomId
      });
      try {
        n.onclick = function () {
          try { window.focus(); } catch (e) { /* noop */ }
          try { n.close(); } catch (e) { /* noop */ }
          if (incoming.notification === n) incoming.notification = null;
          stopIncomingCall();
          if (CALL_ROOM_RE.test(roomId)) openCallModal(roomId);   // 클릭 → 탭 포커스 + 해당 방 즉시 입장
        };
      } catch (e) { /* noop */ }
      incoming.notification = n;
    } catch (e) { /* noop */ }
  }
  function triggerIncomingCall(roomId, callerName) {
    roomId = String(roomId || '');
    if (!CALL_ROOM_RE.test(roomId)) return false;
    if (!st.started || !currentProfile) return false;
    if (call.active && call.roomId === roomId) return false;   // 이미 그 방에 참여 중이면 울리지 않음
    if (incoming.active) stopIncomingCall();
    incoming.active = true;
    incoming.roomId = roomId;
    incoming.callerName = callerName || '참가자';
    incoming.startedAt = Date.now();
    incoming.expiresAt = incoming.startedAt + INCOMING_RING_TIMEOUT_MS;
    showIncomingBanner(incoming.callerName);
    startIncomingRingtone();
    startIncomingVibrate();
    subscribeIncomingRingChannel(roomId);   // 발신자가 끊으면(call-end) 벨·로고송 즉시 정지
    showSystemCallNotification(roomId, incoming.callerName);
    startTabBlink('call', 0);               // 🚨 영상 회의 호출 — 열린 탭이든 백그라운드 탭이든 수락/종료 전까지 가장 빠르게 탭 점멸
    incoming.timeoutTimer = setTimeout(function () {
      if (!incoming.active || incoming.roomId !== roomId) return;
      stopIncomingCall();   // 30초 경과 → 타이머·벨소리·진동·배너 모두 정리
    }, INCOMING_RING_TIMEOUT_MS);
    return true;
  }
  function stopIncomingCall() {
    var wasActive = incoming.active;
    incoming.active = false;   // 먼저 내려서 뒤늦게 도착한 타이머·play() then 이 벨을 다시 울리지 못하게
    if (incoming.timeoutTimer) { clearTimeout(incoming.timeoutTimer); incoming.timeoutTimer = null; }
    clearIncomingAudio();   // gen++ + <audio>.pause() + currentTime = 0 + src 제거 + 벨 타이머/오실레이터 정지
    closeIncomingRingChannel();
    stopIncomingVibrate(wasActive);
    nativeStopRing();      // 안드로이드 앱 네이티브 수신 화면 벨·진동도 정지 (브리지 있는 APK)
    if (incoming.notification) {
      try { incoming.notification.close(); } catch (e) { /* noop */ }
      incoming.notification = null;
    }
    hideIncomingBanner();
    incoming.roomId = null;
    incoming.callerName = '';
    syncTabBlink();   // 통화 호출 점멸 종료 — 아직 안 읽은 메시지가 있으면 메시지 깜빡임으로 자연 전환, 없으면 원본 복원
  }
  function getIncomingDebug() {
    return {
      active: incoming.active,
      roomId: incoming.roomId,
      callerName: incoming.callerName,
      startedAt: incoming.startedAt,
      expiresAt: incoming.expiresAt,
      bannerVisible: !!(el.incomingBanner && !el.incomingBanner.hidden),
      bannerText: el.incomingText ? el.incomingText.textContent : '',
      bellDoneTimer: !!incoming.bellDoneTimer,
      ringTimer: !!incoming.ringTimer,
      vibrateTimer: !!incoming.vibrateTimer,
      timeoutTimer: !!incoming.timeoutTimer,
      gen: incoming.gen || 0,
      ringChannel: !!incoming.ringChannel,
      audioPlaying: !!incoming.audioPlaying,
      audioBlocked: !!incoming.audioBlocked,
      notifyPermission: getNotifyPermission(),
      hintVisible: !!(el.notifyHint && !el.notifyHint.hidden)
    };
  }

  // ── 음성 입력 (Web Speech API · ko-KR) ──────────────────────────────────
  function getSpeechRecognition() {
    return window.SpeechRecognition || window.webkitSpeechRecognition || null;
  }
  function updateMicUI() {
    if (!el.micBtn) return;
    el.micBtn.classList.toggle('is-listening', !!st.listening);
    el.micBtn.setAttribute('aria-pressed', st.listening ? 'true' : 'false');
    el.micBtn.setAttribute('aria-label', st.listening ? '음성 입력 중지' : '음성으로 입력');
    el.micBtn.title = st.listening ? '듣는 중… 눌러서 중지' : '음성으로 입력 (한국어)';
  }
  function abortMic() {
    st.micSessionId = (st.micSessionId || 0) + 1;   // 대기 중인 getUserMedia 콜백이 뒤늦게 rec.start() 하지 못하게
    if (st.rec) { try { if (st.rec.abort) st.rec.abort(); else st.rec.stop(); } catch (e) { /* noop */ } }
    st.rec = null;
    st.listening = false;
    updateMicUI();
  }
  function startMic() {
    if (st.listening) {
      // 듣는 중 버튼을 다시 누르면 중지 (onend 에서 상태 정리)
      try { if (st.rec && st.rec.stop) st.rec.stop(); } catch (e) { /* noop */ }
      return;
    }
    var SR = getSpeechRecognition();
    if (!SR) {
      showToast('이 브라우저에서는 음성 입력을 지원하지 않습니다. Chrome·Edge·Safari 최신 버전에서 사용해 주세요.');
      return;
    }
    var rec;
    try { rec = new SR(); } catch (e) {
      showToast('이 브라우저에서는 음성 입력을 지원하지 않습니다.');
      return;
    }
    rec.lang = 'ko-KR';
    rec.interimResults = true;
    rec.continuous = false;
    rec.maxAlternatives = 1;
    var base = el.input ? (el.input.value || '') : '';
    if (base && !/\s$/.test(base)) base += ' ';
    st.micBase = base;
    st.micFinal = '';
    st.rec = rec;
    var sessionId = (st.micSessionId || 0) + 1;
    st.micSessionId = sessionId;
    var failed = false;
    rec.onstart = function () {
      if (st.rec !== rec) return;
      st.listening = true;
      updateMicUI();
    };
    rec.onresult = function (ev) {
      if (st.rec !== rec) return;
      var finalTxt = '';
      var interimTxt = '';
      try {
        for (var i = ev.resultIndex || 0; i < ev.results.length; i++) {
          var res = ev.results[i];
          var txt = (res && res[0] && res[0].transcript) ? res[0].transcript : '';
          if (res && res.isFinal) finalTxt += txt; else interimTxt += txt;
        }
      } catch (e) { /* noop */ }
      if (finalTxt) st.micFinal = (st.micFinal + finalTxt).replace(/^\s+/, '');
      if (el.input) {
        el.input.value = st.micBase + st.micFinal + interimTxt;
        autosize();
        updateSendState();
      }
    };
    rec.onerror = function (ev) {
      if (st.rec !== rec) return;
      var code = (ev && ev.error) || '';
      if (code === 'aborted') return;
      failed = true;
      if (code === 'not-allowed') {
        showToast('마이크 권한이 차단되어 있습니다 (not-allowed). 주소창 왼쪽 아이콘 → 마이크 → 허용 후 새로고침해 주세요.');
      } else if (code === 'service-not-allowed') {
        showToast('이 브라우저의 음성 인식 서비스가 제한되어 있습니다 (service-not-allowed). Chrome 정식판으로 열거나 PC는 Win+H · 폰은 키보드 마이크를 이용해 주세요.');
      } else if (code === 'audio-capture') {
        showToast('연결된 마이크를 찾을 수 없습니다 (audio-capture). 마이크·이어셋 연결 상태를 확인해 주세요.');
      } else if (code === 'no-speech') {
        showToast('음성이 들리지 않았습니다. 다시 눌러서 말씀해 주세요.');
      } else if (code === 'network') {
        showToast('음성 인식 연결에 실패했습니다 (network). 잠시 후 다시 시도해 주세요.');
      } else {
        showToast('음성 입력을 시작하지 못했습니다 (' + (code || 'unknown') + '). 잠시 후 다시 시도해 주세요.');
      }
    };
    rec.onend = function () {
      if (st.rec !== rec) return;   // 중단·교체된 이전 인식 세션은 무시
      st.rec = null;
      st.listening = false;
      updateMicUI();
      if (el.input) { autosize(); updateSendState(); }
      // 자동 전송하지 않음 — 인식된 텍스트를 입력창에 담아 두고 확인 후 '전송'을 누르게 함
      if (!failed && el.input) { try { el.input.focus(); } catch (e) { /* noop */ } }
    };
    function beginRecognition() {
      // getUserMedia 대기 중 패널이 닫히거나 세션이 바뀌었으면 rec.start() 하지 않음
      if (st.micSessionId !== sessionId || st.rec !== rec) return;
      try {
        rec.start();
        st.listening = true;   // onstart 전에도 즉시 빨간 펄스 상태로 반응
        updateMicUI();
      } catch (e) {
        if (st.rec === rec) {
          st.rec = null;
          st.listening = false;
          updateMicUI();
        }
        showToast('음성 입력을 시작하지 못했습니다. 잠시 후 다시 시도해 주세요.');
      }
    }
    var md = navigator.mediaDevices;
    if (md && typeof md.getUserMedia === 'function') {
      // 브라우저 네이티브 마이크 허용 팝업을 먼저 띄운다 (이미 허용 상태면 팝업 없이 즉시 통과)
      var gum;
      try {
        gum = md.getUserMedia({ audio: true });
      } catch (e) {
        gum = Promise.reject(e);
      }
      Promise.resolve(gum).then(function (stream) {
        // 임시 스트림은 즉시 정리하고 SpeechRecognition을 시작
        try {
          if (stream && stream.getTracks) {
            stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* noop */ } });
          }
        } catch (e) { /* noop */ }
        beginRecognition();
      }).catch(function (err) {
        if (st.micSessionId !== sessionId || st.rec !== rec) return;
        var name = (err && err.name) || '';
        st.rec = null;
        st.listening = false;
        updateMicUI();
        if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
          showToast('마이크 권한이 차단되어 있습니다 (not-allowed). 주소창 왼쪽 아이콘 → 마이크 → 허용 후 새로고침해 주세요.');
        } else if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
          showToast('연결된 마이크를 찾을 수 없습니다 (audio-capture).');
        } else {
          showToast('마이크를 열지 못했습니다 (' + (name || 'unknown') + ').');
        }
      });
    } else {
      // getUserMedia 미지원 구형 환경: 기존처럼 바로 시작
      beginRecognition();
    }
  }

  // ── 상단 알림 버튼 클릭 → 채팅 패널 열고 읽음 처리 ───────────────────────
  function onTopNotifyClick() {
    if (!st.started || !currentProfile) return;
    if (!IS_POPOUT && popout.open) { focusPopoutWindow(); return; }   // ↗ 별도 창이 열려 있으면 그 창을 앞으로
    if (!st.open) {
      openPanel();
    } else if (st.tab === 'dm') {
      scrollDmToBottom();
      if (!document.hidden) markDmRead(dm.selectedId);
    } else {
      scrollToBottom();
      if (!document.hidden) markVisibleRead();
    }
  }

  // ── 패널 열기/닫기 ───────────────────────────────────────────────────────
  function openPanel() {
    if (!st.started || !currentProfile || !el.panel) return;
    if (!IS_POPOUT && popout.open) { focusPopoutWindow(); return; }   // ↗ 별도 창이 열려 있으면 본 창 패널 대신 그 창을 앞으로
    st.open = true;
    win.minimized = false;
    if (el.dock) el.dock.hidden = true;
    if (el.root) el.root.classList.remove('is-minimized');
    el.panel.hidden = false;
    if (IS_POPOUT) {
      // 팝아웃: 별도 OS 창 전체를 채팅 패널이 100% 차지 (드래그·위치 저장 없음 · 포털 본문 숨김)
      document.body.classList.add('wc-popout-mode');
      clearWinInlinePos();
      clearLoginToast();
    } else if (isWinViewport()) applyWinPos();   // 마지막 드래그 위치 복원(화면 안으로 clamp)
    else clearWinInlinePos();            // 모바일(<=768px)은 전체 화면 CSS가 이기도록 인라인 좌표 제거
    if (isMobileViewport()) document.body.classList.add('wc-scroll-lock');
    renderMembers();
    renderTabs();
    renderMessages();
    renderDmPeers();
    renderDmBar();
    renderDmMessages();
    if (st.tab === 'dm') {
      scrollDmToBottom();
      if (!dm.loaded && !dm.loading) loadDmLive();
      else if (!document.hidden) markDmRead(dm.selectedId);
    } else {
      scrollToBottom();
      if (!document.hidden) markVisibleRead();
    }
    updatePanelUI();
    syncTypingDmChannel();
    renderTyping();
    setTimeout(function () { if (st.open && el.input) el.input.focus(); }, 30);
  }
  function closePanel() {
    if (IS_POPOUT) return;   // 팝아웃 창은 OS 창 자체를 닫는다 (↙ 다시 창 안으로 합치기 / 창 ✕)
    stopSelfTyping(true);   // ⌨️ 창 닫기 → 즉시 '입력 중' 해제
    teardownTypingDm(true);
    st.open = false;
    if (el.panel) el.panel.hidden = true;
    resetWinView();   // 최소화 도크 숨김 · 최대화 해제(저장된 드래그 위치는 유지)
    if (!isCallOpen()) document.body.classList.remove('wc-scroll-lock');
    abortMic();
    cancelDelete();
    updatePanelUI();
    renderTyping();
    if (el.fab && el.fab.focus) { try { el.fab.focus({ preventScroll: true }); } catch (e) { /* noop */ } }
  }
  function togglePanel() { if (st.open) closePanel(); else openPanel(); }

  // ── 🪟 [WONIL CHAT WIN] PC 창 컨트롤 (이동 · 최소화 · 최대화 · 닫기) ───────
  //  · PC(>=769px) 전용 — 모바일(<=768px)은 기존 전체 화면 채팅 그대로
  //  · 드래그 위치는 localStorage('wonilpro_chat_win_pos')에 좌표 2개만 저장 · 리사이즈 시 화면 안으로 clamp
  var WIN_POS_KEY = 'wonilpro_chat_win_pos';
  var WIN_MIN_WIDTH = 769;
  var WIN_MARGIN = 8;
  var win = { minimized: false, maximized: false, pos: null, drag: null };
  function isWinViewport() {
    try { return window.matchMedia('(min-width: ' + WIN_MIN_WIDTH + 'px)').matches; }
    catch (e) { return window.innerWidth >= WIN_MIN_WIDTH; }
  }
  function loadWinPos() {
    try {
      var raw = window.localStorage.getItem(WIN_POS_KEY);
      if (!raw) return null;
      var p = JSON.parse(raw);
      if (!p || typeof p.left !== 'number' || typeof p.top !== 'number' || !isFinite(p.left) || !isFinite(p.top)) return null;
      return { left: Math.round(p.left), top: Math.round(p.top) };
    } catch (e) { return null; }
  }
  function saveWinPos(p) {
    try { window.localStorage.setItem(WIN_POS_KEY, JSON.stringify({ left: Math.round(p.left), top: Math.round(p.top) })); } catch (e) { /* noop */ }
  }
  function clampWinPos(left, top) {
    if (!el.panel) return { left: left, top: top };
    var w = el.panel.offsetWidth || 340, h = el.panel.offsetHeight || 360;
    var vw = window.innerWidth || document.documentElement.clientWidth || 0;
    var vh = window.innerHeight || document.documentElement.clientHeight || 0;
    var maxL = Math.max(WIN_MARGIN, vw - w - WIN_MARGIN);
    var maxT = Math.max(WIN_MARGIN, vh - h - WIN_MARGIN);
    return {
      left: Math.round(Math.min(Math.max(WIN_MARGIN, left), maxL)),
      top: Math.round(Math.min(Math.max(WIN_MARGIN, top), maxT))
    };
  }
  function clearWinInlinePos() {
    if (!el.panel) return;
    el.panel.style.left = ''; el.panel.style.top = '';
    el.panel.style.right = ''; el.panel.style.bottom = '';
  }
  function applyWinPos() {
    if (IS_POPOUT || !el.panel || !isWinViewport() || win.maximized || win.minimized || !win.pos) return;
    var before = win.pos;
    var p = clampWinPos(win.pos.left, win.pos.top);
    win.pos = p;
    el.panel.style.left = p.left + 'px';
    el.panel.style.top = p.top + 'px';
    el.panel.style.right = 'auto';
    el.panel.style.bottom = 'auto';
    if (p.left !== before.left || p.top !== before.top) saveWinPos(p);
  }
  function updateWinButtons() {
    if (el.maxBtn) {
      el.maxBtn.textContent = win.maximized ? '❐' : '□';
      el.maxBtn.setAttribute('title', win.maximized ? '이전 크기로 복원' : '최대화');
      el.maxBtn.setAttribute('aria-label', win.maximized ? '이전 크기로 복원' : '최대화');
      el.maxBtn.setAttribute('aria-pressed', win.maximized ? 'true' : 'false');
    }
    if (el.dragBtn) el.dragBtn.setAttribute('aria-disabled', win.maximized ? 'true' : 'false');
    if (el.panel) el.panel.classList.toggle('is-max', !!win.maximized);
  }
  function setMaximized(on) {
    if (!isWinViewport()) on = false;
    win.maximized = !!on;
    if (win.maximized && win.drag) {
      win.drag = null;
      if (el.panel) el.panel.classList.remove('is-dragging');
    }
    updateWinButtons();
    if (!win.maximized) applyWinPos();
  }
  function toggleMaximize() {
    if (IS_POPOUT || !isWinViewport() || !st.open) return;
    setMaximized(!win.maximized);
  }
  function applyDockUI() {
    var total = totalUnread();
    if (el.dockBadge) {
      if (total > 0) { el.dockBadge.hidden = false; el.dockBadge.textContent = total > 99 ? '99+' : String(total); }
      else { el.dockBadge.hidden = true; el.dockBadge.textContent = '0'; }
    }
    if (el.dock) {
      el.dock.setAttribute('aria-label', total > 0 ? ('커뮤니케이션 채팅 복원 — 안 읽은 메시지 ' + total + '개') : '커뮤니케이션 채팅 복원');
      el.dock.setAttribute('title', total > 0 ? ('커뮤니케이션 채팅 복원 — 안 읽은 메시지 ' + total + '개') : '커뮤니케이션 채팅 복원');
    }
  }
  function updateDockOnline() {
    if (!el.dockOnline) return;
    var list = st.members || [];
    var n = list.filter(function (m) { return st.online.has(m.user_id); }).length;
    el.dockOnline.innerHTML = '<span class="wc-dot' + (n > 0 ? ' on' : '') + '"></span> 접속 ' + n + '명';
  }
  function minimizePanel() {
    if (IS_POPOUT || !st.started || !currentProfile || !el.panel || !st.open) return;
    if (!isWinViewport()) return;   // 모바일(<=768px)은 전체 화면 유지 — 최소화 없음
    stopSelfTyping(true);           // ⌨️ 최소화 → 즉시 '입력 중' 해제
    teardownTypingDm(true);
    st.open = false;                // 닫힘 상태와 동일하게 처리 → 최소화 중에도 새 메시지 배지가 실시간으로 쌓인다
    win.minimized = true;
    if (win.drag) { win.drag = null; if (el.panel) el.panel.classList.remove('is-dragging'); }
    el.panel.hidden = true;
    if (el.root) el.root.classList.add('is-minimized');   // 플로팅 💬 버튼 숨김
    if (el.dock) { el.dock.hidden = false; applyDockUI(); updateDockOnline(); }
    if (!isCallOpen()) document.body.classList.remove('wc-scroll-lock');
    abortMic();
    cancelDelete();
    updatePanelUI();
    renderTyping();
  }
  function restoreFromMinimize() {
    if (!win.minimized) return;
    win.minimized = false;
    if (el.dock) el.dock.hidden = true;
    if (el.root) el.root.classList.remove('is-minimized');
    openPanel();   // 원래 위치(인라인 좌표)·크기 그대로 복원 · 읽음 처리
  }
  function resetWinView() {
    win.minimized = false;
    win.maximized = false;
    win.drag = null;
    if (el.dock) el.dock.hidden = true;
    if (el.root) el.root.classList.remove('is-minimized');
    if (el.panel) el.panel.classList.remove('is-dragging', 'is-max');
    updateWinButtons();
  }

  // ── ↗ [WONIL CHAT POPOUT] 별도 OS 창(듀얼 모니터) 채팅 · 본 창 ↔ 팝아웃 동기화 ──
  //  · 본 창: ↗ 클릭 → window.open('/?chat_popout=1', 'wonilpro_chat_popout', CHAT_POPOUT_FEATURES)
  //      · 성공하면 본 창 패널은 숨기고(연결·알림 유지) 하단 슬림 안내 "채팅이 별도 창으로 열려 있습니다" 표시
  //      · 팝업 차단(window.open → null)이면 토스트 "브라우저 팝업 차단을 허용해 주세요"
  //  · 팝아웃 창: html.wc-popout + body.wc-popout-mode → 포털 본문·헤더 숨김 · 채팅 패널 100% · ↗ 버튼은 ↙ 합치기
  //  · 동기화 메시지(BroadcastChannel 'wonilpro_chat_sync'): popout:ready / popout:closed / popout:close / chat:ping
  var chatSync = { ch: null };
  var popout = { open: false, win: null, wasOpen: false, closing: false, watch: null };
  function isMainWithPopout() { return !IS_POPOUT && !!popout.open; }
  function isPopoutAlive() { return !!(popout.win && !popout.win.closed); }
  function clearLoginToast() {
    try { var tb = document.getElementById('toastBox'); if (tb) tb.classList.remove('show'); } catch (e) { /* noop */ }
  }
  function getChatSyncChannel() {
    if (chatSync.ch) return chatSync.ch;
    try {
      if (typeof BroadcastChannel === 'function') {
        chatSync.ch = new BroadcastChannel(CHAT_SYNC_CHANNEL_NAME);
        chatSync.ch.onmessage = function (ev) { onChatSyncMessage(ev && ev.data); };
      }
    } catch (e) { chatSync.ch = null; }
    return chatSync.ch;
  }
  function postChatSync(type, extra) {
    var msg = { type: type, ts: Date.now() };
    if (extra) { for (var k in extra) { if (Object.prototype.hasOwnProperty.call(extra, k)) msg[k] = extra[k]; } }
    try {
      var ch = getChatSyncChannel();
      if (ch && typeof ch.postMessage === 'function') ch.postMessage(msg);
    } catch (e) { /* noop */ }
    try { window.localStorage.setItem(CHAT_SYNC_LS_KEY, JSON.stringify(msg)); } catch (e) { /* noop */ }
  }
  function bindChatSyncFallback() {
    try {
      window.addEventListener('storage', function (ev) {
        if (!ev || ev.key !== CHAT_SYNC_LS_KEY || !ev.newValue) return;
        try { onChatSyncMessage(JSON.parse(ev.newValue)); } catch (e) { /* noop */ }
      });
    } catch (e) { /* noop */ }
  }
  function onChatSyncMessage(d) {
    if (!d || typeof d !== 'object') return;
    if (IS_POPOUT) {
      if (d.type === 'popout:close') mergeBackToMain();        // 본 창 "본 창으로 가져오기" → 이 창 닫기
      else if (d.type === 'chat:ping') postPopoutReady();        // 본 창 새로고침 후 "열려 있니?" → 응답
      return;
    }
    if (d.type === 'popout:ready') {
      if (st.started && currentProfile && !popout.open) { popout.wasOpen = !!st.open; setPopoutOpen(true); }
    } else if (d.type === 'popout:closed') {
      if (popout.open) setPopoutOpen(false);
    }
  }
  function postPopoutReady() {
    if (!IS_POPOUT || !st.started || !currentProfile) return;
    postChatSync('popout:ready', { popout: true });
  }
  function startPopoutWatch() {
    stopPopoutWatch();
    popout.watch = setInterval(function () {
      if (!popout.open) { stopPopoutWatch(); return; }
      // OS 창 ✕ 로 닫혀 브로드캐스트가 누락돼도 window.open 핸들의 closed 를 감시해 즉시 복원
      if (popout.win && popout.win.closed) setPopoutOpen(false);
    }, 400);
  }
  function stopPopoutWatch() {
    if (popout.watch) { try { clearInterval(popout.watch); } catch (e) { /* noop */ } popout.watch = null; }
  }
  function setPopoutOpen(on) {
    on = !!on;
    if (IS_POPOUT) return;
    popout.open = on;
    if (el.root) el.root.classList.toggle('is-popout-open', on);
    if (el.popoutNotice) el.popoutNotice.hidden = !on;
    if (on) {
      startPopoutWatch();
      if (st.open) closePanel();    // 본 창 패널은 숨기고(Realtime 연결·안 읽음 계산은 유지) 슬림 안내만 표시
      if (st.started && currentProfile) postChatSync('chat:ping');
    } else {
      stopPopoutWatch();
      popout.win = null;
      var reopen = popout.wasOpen;
      popout.wasOpen = false;
      refreshDmUnread();   // 별도 창에서 읽은 DM 안 읽음 수를 서버 기준으로 다시 맞춤
      if (reopen && st.started && currentProfile && !st.open) openPanel();
    }
    updatePanelUI();
  }
  function focusPopoutWindow() {
    if (isPopoutAlive()) { try { popout.win.focus(); return; } catch (e) { /* noop */ } }
    showToast('채팅이 별도 창으로 열려 있습니다');
  }
  function openChatPopout() {
    if (!st.started || !currentProfile) return;
    if (isPopoutAlive()) { try { popout.win.focus(); } catch (e) { /* noop */ } return; }   // 이미 열려 있으면 그 창 앞으로
    var w = null;
    try { w = window.open('/?' + CHAT_POPOUT_PARAM + '=1', CHAT_POPOUT_NAME, CHAT_POPOUT_FEATURES); }
    catch (e) { w = null; }
    if (!w) { showToast('브라우저 팝업 차단을 허용해 주세요'); return; }   // 팝업 차단 → 친절 안내
    popout.win = w;
    if (!popout.open) {
      popout.wasOpen = !!st.open;
      setPopoutOpen(true);
    }
    try { w.focus(); } catch (e) { /* noop */ }
  }
  function recallPopoutToMain() {
    if (IS_POPOUT) return;
    postChatSync('popout:close');   // 팝아웃 창이 스스로 닫고 popout:closed 를 보내면 본 창이 복원
  }
  function mergeBackToMain() {   // 팝아웃 창의 ↙ 다시 창 안으로 합치기 · Esc · 창 닫기
    if (!IS_POPOUT || popout.closing) return;
    popout.closing = true;
    postChatSync('popout:closed', { reason: 'merge' });
    try { window.close(); } catch (e) { /* noop */ }
    setTimeout(function () {   // 스크립트로 창을 못 닫는 환경 → 본 사이트로 이동해 자연 복귀
      try { window.location.replace('/'); } catch (e) { /* noop */ }
    }, 450);
  }
  function applyPopoutChrome() {
    if (!IS_POPOUT) return;
    try { document.documentElement.classList.add('wc-popout'); } catch (e) { /* noop */ }
    try { document.body.classList.add('wc-popout-mode'); } catch (e) { /* noop */ }
    BASE_TITLE = POPOUT_TITLE;
    document.title = POPOUT_TITLE;
    if (el.popBtn) {
      el.popBtn.textContent = '↙ 다시 창 안으로 합치기';
      el.popBtn.classList.add('is-merge');
      el.popBtn.setAttribute('title', '다시 창 안으로 합치기');
      el.popBtn.setAttribute('aria-label', '다시 창 안으로 합치기 — 이 창을 닫고 본 창 채팅으로 복귀');
      el.popBtn.setAttribute('aria-pressed', 'false');
    }
  }
  function onWinPointerDown(ev) {
    if (IS_POPOUT) return;   // 팝아웃 창은 OS 창을 직접 옮긴다 (창 내부 드래그 없음)
    if (!el.panel || !el.panelHead) return;
    if (!st.open || win.minimized || win.maximized || !isWinViewport()) return;
    if (ev.pointerType === 'mouse' && ev.button !== 0) return;
    var t = ev.target;
    var isHandle = !!(t && t.closest && t.closest('#wcDragBtn'));
    var isBtn = !!(t && t.closest && t.closest('button, a, input, textarea, select, label, [role="button"]'));
    if (isBtn && !isHandle) return;   // 버튼·배지 클릭은 드래그로 처리하지 않음
    var rect = el.panel.getBoundingClientRect();
    win.drag = { id: ev.pointerId, sx: ev.clientX, sy: ev.clientY, left: rect.left, top: rect.top, moved: false, handle: isHandle };
    el.panel.style.left = Math.round(rect.left) + 'px';
    el.panel.style.top = Math.round(rect.top) + 'px';
    el.panel.style.right = 'auto';
    el.panel.style.bottom = 'auto';
    el.panel.classList.add('is-dragging');
    try { el.panelHead.setPointerCapture(ev.pointerId); } catch (e) { /* noop */ }
    if (ev.preventDefault) ev.preventDefault();
  }
  function onWinPointerMove(ev) {
    var d = win.drag;
    if (!d || ev.pointerId !== d.id || !el.panel) return;
    var dx = ev.clientX - d.sx, dy = ev.clientY - d.sy;
    if (!d.moved && (Math.abs(dx) > 2 || Math.abs(dy) > 2)) d.moved = true;
    if (!d.moved) return;
    var p = clampWinPos(d.left + dx, d.top + dy);
    el.panel.style.left = p.left + 'px';
    el.panel.style.top = p.top + 'px';
    if (ev.preventDefault) ev.preventDefault();
  }
  function endWinDrag(ev) {
    var d = win.drag;
    if (!d || (ev && ev.pointerId !== undefined && ev.pointerId !== d.id)) return;
    win.drag = null;
    if (el.panel) el.panel.classList.remove('is-dragging');
    if (el.panelHead && ev && ev.pointerId !== undefined) { try { el.panelHead.releasePointerCapture(ev.pointerId); } catch (e) { /* noop */ } }
    if (d.moved && el.panel) {
      var r = el.panel.getBoundingClientRect();
      win.pos = clampWinPos(Math.round(r.left), Math.round(r.top));
      saveWinPos(win.pos);
    }
  }
  function onWinResize() {
    if (IS_POPOUT) return;   // 팝아웃은 항상 100% — 창 크기 변경에 따른 위치 보정 없음
    if (!el.panel) return;
    if (!isWinViewport()) {
      // PC → 모바일 폭(<=768px): 최소화·최대화 해제하고 기존 전체 화면 채팅으로 복귀
      if (win.maximized) setMaximized(false);
      clearWinInlinePos();
      if (win.minimized) {
        win.minimized = false;
        if (el.dock) el.dock.hidden = true;
        if (el.root) el.root.classList.remove('is-minimized');
        openPanel();
      }
      return;
    }
    if (win.maximized || win.minimized || el.panel.hidden) return;
    applyWinPos();   // 리사이즈 시 화면 안으로 자동 보정
  }

  // ── (과거 메시지 호환) 자료실 첨부 카드의 문서 열기만 유지 — 새 첨부 경로는 없음 ──
  function openAttachmentDoc(docId) {
    var arr = (typeof dataRoom !== 'undefined' && Array.isArray(dataRoom)) ? dataRoom : [];
    var idx = arr.findIndex(function (x) { return x && x.dbId === docId; });
    if (PREVIEW) {
      showToast('미리보기 모드에서는 문서 열람이 열리지 않습니다. (실서버에서는 서명 URL 뷰어로 연결)');
      return;
    }
    if (idx < 0) { showToast('자료실에서 삭제되었거나 열 수 없는 문서입니다.'); return; }
    if (typeof openDocViewer === 'function') openDocViewer(idx);
  }

  // ── 전송 ──────────────────────────────────────────────────────────────────
  function autosize() {
    if (!el.input) return;
    el.input.style.height = 'auto';
    var h = Math.min(el.input.scrollHeight, 96);
    el.input.style.height = Math.max(38, h) + 'px';
  }
  function handleSubmit(ev) {
    if (ev) ev.preventDefault();
    if (!st.started) return;
    if (st.tab === 'dm') {
      if (dm.busy || dm.error || !dm.selectedId || !dm.loaded) return;
      var dtext = (el.input.value || '').trim();
      if (!dtext) return;
      sendDmMessage(dtext);
      return;
    }
    if (st.busy || st.error) return;
    var text = (el.input.value || '').trim();
    if (!text) return;
    sendMessage(text);
  }
  function sendMessage(text) {
    stopSelfTyping(true);   // ⌨️ 전송 즉시 '입력 중' 해제
    st.busy = true;
    updateSendState();
    if (PREVIEW) {
      var m = {
        id: 'demo-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        room: ROOM, author_id: myId(), author_name: currentProfile.displayName, author_org: roleOrg(currentProfile.role),
        body: text, attachment: null, attachment_doc_id: null,
        read_by: [myId()], created_at: new Date().toISOString()
      };
      st.messages.push(m);
      st.messages.sort(sortByTime);
      el.input.value = '';
      autosize(); updateSendState();
      renderMessages(); scrollToBottom();
      st.busy = false; updateSendState();
      return;
    }
    var payload = { author_id: myId(), body: text };
    sb.from(TABLE).insert(payload).select().single().then(function (res) {
      if (res.error) throw res.error;
      upsertMessage(normalizeRow(res.data));
      el.input.value = '';
      autosize(); updateSendState();
      renderMessages(); scrollToBottom();
    }).catch(function (err) {
      console.warn('[wonilpro-chat] send failed:', err);
      if (typeof isAuthError === 'function' && isAuthError(err)) {
        return failToLogin('세션이 만료되었거나 접근 권한이 없어 로그인 화면으로 돌아왔습니다.');
      }
      showToast('메시지를 보내지 못했습니다: ' + String((err && err.message) || '권한 또는 네트워크 오류'));
    }).then(function () {
      st.busy = false; updateSendState();
    });
  }

  // ── 📹 영상 회의 (wonilpro.com 자체 무로그인 WebRTC · Supabase Realtime 시그널링) ──
  //  · 방 ID: WonilRoom-<영숫자 18자> (crypto.getRandomValues)
  //  · 채팅 호출 메시지: '📹 영상 회의가 시작되었습니다.\n#call:<roomId>' — 내부 마커만 화이트리스트 검증
  //  · 시그널링 채널 'wonilpro-call:<roomId>': Presence(이름·직급·소속·미디어 상태) + Broadcast(offer/answer/ice/bye)
  function randomRoomSuffix(len) {
    var out = '';
    var c = window.crypto || window.msCrypto;
    if (c && typeof c.getRandomValues === 'function') {
      var buf = new Uint8Array(64);
      while (out.length < len) {
        c.getRandomValues(buf);
        for (var i = 0; i < buf.length && out.length < len; i++) {
          if (buf[i] < 248) out += CALL_ALPHABET.charAt(buf[i] % CALL_ALPHABET.length);   // 62*4=248 (편향 제거)
        }
      }
    } else {
      while (out.length < len) out += CALL_ALPHABET.charAt(Math.floor(Math.random() * CALL_ALPHABET.length));
    }
    return out;
  }
  function makeCallRoomId() { return 'WonilRoom-' + randomRoomSuffix(CALL_ROOM_LEN); }
  function sendCallMessage(body) {
    if (!body) return;
    if (PREVIEW) {
      var m = {
        id: 'demo-call-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
        room: ROOM, author_id: myId(), author_name: currentProfile.displayName, author_org: roleOrg(currentProfile.role),
        body: body, attachment: null, attachment_doc_id: null,
        read_by: [myId()], created_at: new Date().toISOString()
      };
      st.messages.push(m);
      st.messages.sort(sortByTime);
      renderMessages(); scrollToBottom();
      return;
    }
    if (!sb || !myId()) return;
    sb.from(TABLE).insert({ author_id: myId(), body: body }).select().single().then(function (res) {
      if (res.error) throw res.error;
      upsertMessage(normalizeRow(res.data));
      renderMessages(); scrollToBottom();
    }).catch(function (err) {
      console.warn('[wonilpro-chat] call send failed:', err);
      if (typeof isAuthError === 'function' && isAuthError(err)) {
        return failToLogin('세션이 만료되었거나 접근 권한이 없어 로그인 화면으로 돌아왔습니다.');
      }
      showToast('영상 회의 호출 메시지를 보내지 못했습니다: ' + String((err && err.message) || '권한 또는 네트워크 오류'));
    });
  }
  // ── 📹 영상 회의 개설 확인 모달 (📹 버튼 실수 클릭 방지) ──────────────────────
  //  · 채팅 입력줄의 📹 버튼을 누르면 곧바로 방을 만들지 않고 "영상 회의를 개설하시겠습니까?"를 묻는다.
  //  · '개설' → startVideoCall() (방 생성 → #call 메시지 전송 → #wcCallModal 입장)
  //  · '취소' · 바깥 클릭 · Esc → 아무 것도 보내지 않고 닫는다.
  //  · 이미 개설된 방('📹 영상 회의 참여하기' 버튼 · 수신 배너 '참여하기')은 묻지 않고 바로 입장한다.
  function ensureCallConfirm() {
    if (el.callConfirm && document.body.contains(el.callConfirm)) return;
    var box = document.createElement('div');
    box.id = 'wcCallConfirm';
    box.className = 'wc-call-confirm';
    box.hidden = true;
    box.innerHTML =
      '<div class="wc-call-confirm-box" role="alertdialog" aria-modal="true" aria-labelledby="wcCallConfirmTitle" aria-describedby="wcCallConfirmMsg">' +
        '<div class="wc-call-confirm-ico" aria-hidden="true">📹</div>' +
        '<h3 id="wcCallConfirmTitle" class="wc-call-confirm-title">영상 회의를 개설하시겠습니까?</h3>' +
        '<p id="wcCallConfirmMsg" class="wc-call-confirm-msg">개설하면 공용 채팅 탭에 영상 회의 호출이 전송되고, 참여자들에게 수신 알림이 울립니다.</p>' +
        '<div class="wc-call-confirm-actions">' +
          '<button type="button" id="wcCallConfirmCancel" class="wc-btn-cancel">취소</button>' +
          '<button type="button" id="wcCallConfirmOk" class="wc-call-confirm-ok">개설</button>' +
        '</div>' +
      '</div>';
    document.body.appendChild(box);
    el.callConfirm = box;
    el.callConfirmCancel = box.querySelector('#wcCallConfirmCancel');
    el.callConfirmOk = box.querySelector('#wcCallConfirmOk');
    if (el.callConfirmCancel) el.callConfirmCancel.addEventListener('click', hideCallConfirm);
    if (el.callConfirmOk) el.callConfirmOk.addEventListener('click', confirmVideoCall);
    box.addEventListener('click', function (ev) { if (ev.target === box) hideCallConfirm(); });
  }
  function isCallConfirmOpen() { return !!(el.callConfirm && !el.callConfirm.hidden); }
  function openCallConfirm() {
    if (!st.started || !currentProfile || st.error) return;
    ensureCallConfirm();
    el.callConfirm.hidden = false;
    setTimeout(function () { if (isCallConfirmOpen() && el.callConfirmOk) { try { el.callConfirmOk.focus(); } catch (e) { /* noop */ } } }, 20);
  }
  function hideCallConfirm() {
    if (!el.callConfirm || el.callConfirm.hidden) return;
    el.callConfirm.hidden = true;
    if (el.videoBtn && st.open) { try { el.videoBtn.focus({ preventScroll: true }); } catch (e) { /* noop */ } }
  }
  function confirmVideoCall() {
    hideCallConfirm();
    startVideoCall();
  }
  // 이 탭에서 직접 개설한 영상 회의 방 ID — 같은 계정의 다른 기기·다른 탭에서 시작한 호출은 수신 알림을 울려야 하고,
  // 이 탭이 방금 보낸 호출만 제외하기 위한 메모리 기록(서버·브라우저 저장소에 남기지 않음).
  var selfInitiatedCallRooms = Object.create(null);
  function startVideoCall() {
    if (!st.started || st.error) return;
    var now = Date.now();
    if (now - (st.lastCallAt || 0) < CALL_COOLDOWN_MS) return;   // 실수 연타 방지 · 2초 쿨다운
    st.lastCallAt = now;
    var roomId = makeCallRoomId();
    selfInitiatedCallRooms[roomId] = now;
    sendCallMessage('📹 영상 회의가 시작되었습니다.\n#call:' + roomId);
    joinCall(roomId);   // 새 탭 없이 페이지 안 #wcCallModal 로 바로 입장
    sendCallPush(roomId);   // 꺼진 화면·닫힌 브라우저에도 도착하도록 OS 웹 푸시 발송 (실패해도 입장은 그대로)
    return roomId;
  }

  // ── 영상 회의: 모달 · 로컬 미디어 · 참여자 타일 ─────────────────────────────
  function getRTC() { return window.RTCPeerConnection || window.webkitRTCPeerConnection || null; }
  function isCallOpen() { return !!(el.callModal && !el.callModal.hidden); }
  function stopStream(stream) {
    if (!stream) return;
    try { stream.getTracks().forEach(function (t) { try { t.stop(); } catch (e) { /* noop */ } }); } catch (e) { /* noop */ }
  }
  function setCallMax(on) {
    if (!el.callModal) return;
    el.callModal.classList.toggle('is-max', !!on);
    if (el.callMaxBtn) {
      el.callMaxBtn.textContent = on ? '축소' : '최대화';
      el.callMaxBtn.setAttribute('aria-label', on ? '축소' : '최대화');
      el.callMaxBtn.setAttribute('title', on ? '축소' : '최대화');
      el.callMaxBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
    }
  }
  function showCallNotice(text) {
    if (!el.callNotice) return;
    el.callNotice.textContent = text || '';
    el.callNotice.hidden = !text;
  }
  function showCallModal() {
    if (!el.callModal) return;
    setCallMax(false);
    el.callModal.hidden = false;
    document.body.classList.add('wc-scroll-lock');
    setTimeout(function () { if (el.callCloseBtn) el.callCloseBtn.focus(); }, 20);
  }
  function callSelfMeta() {
    var role = currentProfile ? currentProfile.role : 'viewer';
    var mem = (st.members || []).filter(function (x) { return x.user_id === myId(); })[0] || {};
    return {
      name: (currentProfile && currentProfile.displayName) || '이름 없음',
      position: (currentProfile && currentProfile.position) || roleOrg(role),
      org: mem.org || 'WONIL PROJECT',
      role: role
    };
  }
  function callPresencePayload() {
    var m = callSelfMeta();
    return {
      user_id: myId(),
      conn_id: call.connId,
      name: m.name,
      position: m.position,
      org: m.org,
      role: m.role,
      mic_on: !!(call.micOn && call.hasAudio),
      cam_on: !!(call.camOn && call.hasVideo),
      screen: !!call.screenStream,
      recv_only: !!call.recvOnly,
      joined_at: call.joinedAt || Date.now()
    };
  }
  function trackCallPresence() {
    if (!call.active || !call.channel || !call.channelReady) return;
    try {
      var p = call.channel.track(callPresencePayload());
      if (p && typeof p.catch === 'function') p.catch(function () { /* noop */ });
    } catch (e) { /* noop */ }
  }
  function acquireCallMedia() {
    var md = navigator.mediaDevices;
    if (!md || typeof md.getUserMedia !== 'function') return Promise.resolve({ stream: null });
    return Promise.resolve()
      .then(function () { return md.getUserMedia({ audio: true, video: true }); })
      .catch(function () {
        // 카메라가 없거나 권한이 거부되면 마이크만으로 재시도
        return Promise.resolve()
          .then(function () { return md.getUserMedia({ audio: true }); })
          .catch(function () { return null; });
      })
      .then(function (stream) { return { stream: stream || null }; })
      .catch(function () { return { stream: null }; });
  }
  function joinCall(roomId) {
    roomId = String(roomId || '');
    if (!CALL_ROOM_RE.test(roomId)) return false;            // 화이트리스트(WonilRoom-...) 외 차단
    if (!el.callModal || !el.callGrid) return false;
    stopIncomingCall();   // 수신 벨소리·진동·배너 즉시 정지 (참여하기·다른 경로 입장 포함)
    if (call.active && call.roomId === roomId) { requestCallWakeLock(); showCallModal(); return true; }
    if (call.active) teardownCall();
    postCallSync('wonil-call-joined', roomId);   // 같은 브라우저 다른 탭의 수신 벨도 정지
    var token = ++call.joinToken;
    call.active = true;
    call.roomId = roomId;
    call.connId = 'c' + randomRoomSuffix(15);
    call.joinedAt = Date.now();
    call.channel = null; call.channelReady = false;
    call.localStream = null; call.screenStream = null;
    call.micOn = false; call.camOn = false; call.hasAudio = false; call.hasVideo = false;
    call.recvOnly = false;
    call.peers = {}; call.remote = {};
    requestCallWakeLock();   // 통화 중 화면 꺼짐·잠금 방지 (Screen Wake Lock · 안드로이드 FLAG_KEEP_SCREEN_ON)
    subscribeCallRingChannel(roomId);   // 끊을 때(teardownCall) 이 방 수신 기기들의 벨을 즉시 정지하는 call-end 신호용
    showCallNotice('');
    showCallModal();
    updateCallControls();
    renderCallGrid();
    acquireCallMedia().then(function (res) {
      if (!call.active || call.joinToken !== token) {
        stopStream(res && res.stream);
        return;
      }
      if (res && res.stream) {
        call.localStream = res.stream;
        call.hasAudio = res.stream.getAudioTracks().length > 0;
        call.hasVideo = res.stream.getVideoTracks().length > 0;
        call.micOn = call.hasAudio;
        call.camOn = call.hasVideo;
        call.recvOnly = !call.hasAudio && !call.hasVideo;
        res.stream.getTracks().forEach(function (t) {
          try { t.addEventListener('ended', function () { onCallTrackEnded(t); }); } catch (e) { /* noop */ }
        });
      } else {
        call.recvOnly = true;   // 마이크/카메라 없음 — 보기·듣기(수신 전용) 모드
      }
      subscribeCallChannel(roomId, token);
      updateCallControls();
      renderCallGrid();
    });
    return true;
  }
  function openCallModal(roomId) {
    roomId = String(roomId || '');
    if (!CALL_ROOM_RE.test(roomId)) return false;
    return joinCall(roomId);
  }
  function closeCallModal() { teardownCall(); }
  function onCallTrackEnded(track) {
    if (!call.active) return;
    if (track && track.kind === 'audio') { call.hasAudio = false; call.micOn = false; }
    if (track && track.kind === 'video') { call.hasVideo = false; call.camOn = false; }
    if (!call.hasAudio && !call.hasVideo) call.recvOnly = true;
    trackCallPresence();
    updateCallControls();
    renderCallGrid();
  }
  function setCallMic(on) {
    if (!call.active || !call.hasAudio) return;
    call.micOn = !!on;
    if (call.localStream) call.localStream.getAudioTracks().forEach(function (t) { try { t.enabled = call.micOn; } catch (e) { /* noop */ } });
    trackCallPresence();
    updateCallControls();
    renderCallGrid();
  }
  function setCallCam(on) {
    if (!call.active || !call.hasVideo) return;
    call.camOn = !!on;
    if (call.localStream) call.localStream.getVideoTracks().forEach(function (t) { try { t.enabled = call.camOn; } catch (e) { /* noop */ } });
    trackCallPresence();
    updateCallControls();
    renderCallGrid();
  }
  function toggleCallShare() {
    if (!call.active) return;
    if (call.screenStream) { stopCallShare(); return; }
    var md = navigator.mediaDevices;
    if (!md || typeof md.getDisplayMedia !== 'function') return;
    Promise.resolve().then(function () { return md.getDisplayMedia({ video: true, audio: false }); }).then(function (stream) {
      if (!call.active) { stopStream(stream); return; }
      call.screenStream = stream;
      var track = stream.getVideoTracks()[0];
      if (track) {
        try { track.addEventListener('ended', function () { if (call.screenStream === stream) stopCallShare(); }); } catch (e) { /* noop */ }
      }
      // 이미 연결된 모든 피어의 비디오 송신 트랙을 화면 공유 트랙으로 교체
      Object.keys(call.peers).forEach(function (id) {
        var peer = call.peers[id];
        if (!peer || peer.closed) return;
        var replaced = false;
        try {
          peer.pc.getSenders().forEach(function (s) {
            if (!replaced && s && s.track && s.track.kind === 'video') {
              replaced = true;
              var rp = s.replaceTrack(track);
              if (rp && typeof rp.catch === 'function') rp.catch(function () { /* noop */ });
            }
          });
        } catch (e) { /* noop */ }
        if (!replaced && track) {
          try { peer.pc.addTrack(track, stream); startPeerOffer(peer); } catch (e) { /* noop */ }
        }
      });
      trackCallPresence();
      updateCallControls();
      renderCallGrid();
    }).catch(function (err) {
      if (err && (err.name === 'NotAllowedError' || err.name === 'AbortError')) return;   // 사용자 취소
      showToast('화면 공유를 시작하지 못했습니다.');
    });
  }
  function stopCallShare() {
    var stream = call.screenStream;
    if (!stream) return;
    call.screenStream = null;
    var screenTrack = null;
    try { screenTrack = stream.getVideoTracks()[0] || null; } catch (e) { /* noop */ }
    var camTrack = null;
    try { if (call.localStream) camTrack = call.localStream.getVideoTracks()[0] || null; } catch (e) { /* noop */ }
    Object.keys(call.peers).forEach(function (id) {
      var peer = call.peers[id];
      if (!peer || peer.closed) return;
      try {
        peer.pc.getSenders().forEach(function (s) {
          if (s && s.track && s.track === screenTrack) {
            var rp = s.replaceTrack(camTrack || null);
            if (rp && typeof rp.catch === 'function') rp.catch(function () { /* noop */ });
          }
        });
      } catch (e) { /* noop */ }
    });
    stopStream(stream);
    trackCallPresence();
    updateCallControls();
    renderCallGrid();
  }

  // ── 영상 회의: 시그널링(Realtime Broadcast + Presence) ─────────────────────
  function subscribeCallChannel(roomId, token) {
    if (!sb || !currentProfile) return;
    var ch;
    try {
      ch = sb.channel(CALL_CHANNEL_PREFIX + roomId, {
        config: { presence: { key: myId() }, broadcast: { self: false } }
      });
    } catch (e) {
      showCallNotice('영상 회의 연결을 시작하지 못했습니다.');
      return;
    }
    function guard(fn) {
      return function (arg) {
        if (!call.active || call.joinToken !== token || call.channel !== ch) return;
        fn(arg);
      };
    }
    ch.on('presence', { event: 'sync' }, guard(function () { onCallPresenceSync(ch); }))
      .on('presence', { event: 'join' }, guard(function () { onCallPresenceSync(ch); }))
      .on('presence', { event: 'leave' }, guard(function () { onCallPresenceSync(ch); }));
    CALL_SIGNAL_EVENTS.forEach(function (evt) {
      ch.on('broadcast', { event: evt }, guard(function (msg) {
        var d = (msg && msg.payload) ? msg.payload : msg;
        if (d) handleCallSignal(d, evt);
      }));
    });
    ch.subscribe(function (status) {
      if (!call.active || call.joinToken !== token || call.channel !== ch) return;
      if (status === 'SUBSCRIBED') {
        call.channelReady = true;
        trackCallPresence();
        onCallPresenceSync(ch);
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
        showCallNotice('영상 회의 연결이 불안정합니다. 잠시 후 다시 시도해 주세요.');
      }
    });
    call.channel = ch;
  }
  function sendCallSignal(targetId, evt, data) {
    if (!call.active || !call.channel || !call.channelReady) return;
    var payload = {};
    if (data) { Object.keys(data).forEach(function (k) { payload[k] = data[k]; }); }
    payload.from = call.connId;
    payload.to = targetId;
    try {
      var r = call.channel.send({ type: 'broadcast', event: evt, payload: payload });
      if (r && typeof r.catch === 'function') r.catch(function () { /* noop */ });
    } catch (e) { /* noop */ }
  }
  function onCallPresenceSync(ch) {
    if (!call.active) return;
    var stateObj = {};
    try { stateObj = (ch && typeof ch.presenceState === 'function') ? (ch.presenceState() || {}) : {}; } catch (e) { stateObj = {}; }
    var seen = {};
    Object.keys(stateObj).forEach(function (key) {
      var arr = stateObj[key] || [];
      arr.forEach(function (p) {
        if (!p || !p.conn_id || p.conn_id === call.connId) return;
        seen[p.conn_id] = p;
        var peer = call.peers[p.conn_id];
        if (peer) {
          peer.meta = p; peer.hadPresence = true;
        } else if (String(call.connId) < String(p.conn_id)) {
          // conn_id 정렬상 앞쪽이 offer 를 시작한다 (deterministic — 초기 glare 없음)
          peer = createPeer(p.conn_id, p);
          if (peer) { peer.meta = p; peer.hadPresence = true; startPeerOffer(peer); }
        }
        // 반대쪽은 상대 offer 가 오면 그때 createPeer + answer
      });
    });
    // presence 에서 사라진 참가자 정리 (시그널만 먼저 도착해 presence 확인 전인 피어는 유지)
    Object.keys(call.peers).forEach(function (id) {
      var p = call.peers[id];
      if (p && p.hadPresence && !seen[id]) removePeer(id);
    });
    call.remote = seen;
    renderCallGrid();
    updateCallControls();
  }
  function startPeerOffer(peer) {
    if (!peer || peer.closed || !call.active || !peer.pc) return;
    if (peer.offering || peer.pc.signalingState !== 'stable') return;
    peer.offering = true;
    var pc = peer.pc;
    (async function () {
      try {
        var offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        if (peer.closed) return;
        sendCallSignal(peer.id, 'offer', { sdp: pc.localDescription });
      } catch (err) {
        console.warn('[wonilpro-call] offer failed:', err);
      } finally {
        peer.offering = false;
      }
    })();
  }
  function attachLocalMediaToPeer(pc) {
    var hasAudio = false, hasVideo = false;
    if (call.localStream) {
      call.localStream.getTracks().forEach(function (t) {
        try {
          pc.addTrack(t, call.localStream);
          if (t.kind === 'audio') hasAudio = true;
          if (t.kind === 'video') hasVideo = true;
        } catch (e) { /* noop */ }
      });
    }
    if (call.screenStream) {
      call.screenStream.getTracks().forEach(function (t) {
        try { pc.addTrack(t, call.screenStream); if (t.kind === 'video') hasVideo = true; } catch (e) { /* noop */ }
      });
    }
    // 없는 종류는 recvonly 트랜시버로 수신 전용 (마이크/카메라 없는 PC 포함)
    try {
      if (!hasAudio) pc.addTransceiver('audio', { direction: 'recvonly' });
      if (!hasVideo) pc.addTransceiver('video', { direction: 'recvonly' });
    } catch (e) { /* noop */ }
  }
  function createPeer(peerId, meta) {
    var RTC = getRTC();
    if (!RTC || call.peers[peerId] || !call.active) return call.peers[peerId] || null;
    var pc;
    try { pc = new RTC({ iceServers: CALL_ICE_SERVERS }); } catch (e) { return null; }
    var peer = {
      id: peerId, pc: pc, meta: meta || {},
      polite: String(call.connId) > String(peerId),   // 재협상 충돌 시 polite 쪽만 rollback
      offering: false, ignoreOffer: false,
      pendingIce: [], queue: Promise.resolve(), stream: null,
      hadPresence: !!(meta && meta.conn_id), closed: false
    };
    call.peers[peerId] = peer;
    if (!call.remote[peerId]) call.remote[peerId] = meta || {};
    try {
      pc.onicecandidate = function (ev) {
        if (peer.closed || !ev || !ev.candidate) return;
        var cand = ev.candidate && typeof ev.candidate.toJSON === 'function' ? ev.candidate.toJSON() : ev.candidate;
        sendCallSignal(peerId, 'ice', { candidate: cand });
      };
      pc.ontrack = function (ev) {
        if (peer.closed) return;
        if (!peer.stream) { try { peer.stream = new MediaStream(); } catch (e) { peer.stream = null; } }
        if (peer.stream && ev.track && peer.stream.getTracks().indexOf(ev.track) === -1) {
          try { peer.stream.addTrack(ev.track); } catch (e) { /* noop */ }
        }
        if (ev.track) {
          try {
            ev.track.addEventListener('ended', function () { renderCallGrid(); });
            ev.track.addEventListener('mute', function () { renderCallGrid(); });
            ev.track.addEventListener('unmute', function () { renderCallGrid(); });
          } catch (e) { /* noop */ }
        }
        renderCallGrid();
      };
      pc.onconnectionstatechange = function () { if (!peer.closed) { renderCallGrid(); updateCallControls(); } };
      pc.oniceconnectionstatechange = function () { if (!peer.closed) renderCallGrid(); };
      attachLocalMediaToPeer(pc);
    } catch (e) {
      console.warn('[wonilpro-call] createPeer failed:', e);
    }
    return peer;
  }
  function closePeer(peerId) {
    var peer = call.peers[peerId];
    if (!peer) return;
    peer.closed = true;
    try {
      peer.pc.onicecandidate = null;
      peer.pc.ontrack = null;
      peer.pc.onconnectionstatechange = null;
      peer.pc.oniceconnectionstatechange = null;
    } catch (e) { /* noop */ }
    try { peer.pc.close(); } catch (e) { /* noop */ }
    delete call.peers[peerId];
  }
  function removePeer(peerId) {
    try { delete call.remote[peerId]; } catch (e) { /* noop */ }
    if (call.peers[peerId]) closePeer(peerId);
    renderCallGrid();
    updateCallControls();
  }
  function handleCallSignal(msg, evtType) {
    if (!msg || !call.active) return;
    if (msg.from === call.connId) return;
    if (msg.to && msg.to !== call.connId) return;
    var type = msg.type || evtType;
    if (type === 'bye') { removePeer(msg.from); return; }
    if (!msg.from) return;
    var peer = call.peers[msg.from];
    if (!peer) {
      if (type !== 'offer') return;   // offer 를 받을 때 피어를 만든다
      peer = createPeer(msg.from, call.remote[msg.from] || msg.meta || {});
    }
    if (!peer) return;
    // 피어별 시그널 처리 직렬화 (offer/answer/ice 순서 보장)
    peer.queue = (peer.queue || Promise.resolve()).then(function () {
      return processCallSignal(peer, msg, type);
    }).catch(function (err) {
      console.warn('[wonilpro-call] signal error:', err);
    });
  }
  async function processCallSignal(peer, msg, type) {
    if (peer.closed || !call.active) return;
    var pc = peer.pc;
    if (type === 'offer') {
      var offer = msg.sdp;
      if (!offer || offer.type !== 'offer') return;
      // 재협상 충돌: 이미 내 offer 가 진행 중이면 polite 쪽만 rollback 후 수락, impolite 는 무시
      var collision = pc.signalingState !== 'stable' && pc.signalingState !== 'have-remote-offer';
      if (collision && !peer.polite) { peer.ignoreOffer = true; return; }
      peer.ignoreOffer = false;
      await pc.setRemoteDescription(offer);   // polite + have-local-offer → 자동 rollback
      await flushPeerIce(peer);
      await pc.setLocalDescription();
      if (!peer.closed) sendCallSignal(peer.id, 'answer', { sdp: pc.localDescription });
    } else if (type === 'answer') {
      var answer = msg.sdp;
      if (!answer || answer.type !== 'answer') return;
      if (pc.signalingState !== 'have-local-offer') return;
      peer.ignoreOffer = false;
      await pc.setRemoteDescription(answer);
      await flushPeerIce(peer);
    } else if (type === 'ice') {
      if (!msg.candidate || peer.ignoreOffer) return;
      if (!pc.remoteDescription || !pc.remoteDescription.type) { peer.pendingIce.push(msg.candidate); return; }
      try { await pc.addIceCandidate(msg.candidate); }
      catch (err) { peer.pendingIce.push(msg.candidate); }
    }
  }
  async function flushPeerIce(peer) {
    if (peer.closed) return;
    var list = peer.pendingIce.splice(0);
    for (var i = 0; i < list.length; i++) {
      try { await peer.pc.addIceCandidate(list[i]); } catch (e) { /* noop */ }
    }
  }
  function teardownCall() {
    var wasActive = call.active;
    var endedRoom = call.roomId;
    call.joinToken++;
    // 0) 통화 종료 신호 — 이 기기·같은 방 수신 기기·다른 탭의 벨·로고송을 모두 즉시 정지
    broadcastCallRingEnd(endedRoom);
    closeCallRingChannel();
    if (endedRoom) postCallSync('wonil-call-ended', endedRoom);
    stopIncomingCall();
    releaseCallWakeLock();   // 통화 종료 → 화면 꺼짐 방지 해제 (Wake Lock release · 안드로이드 FLAG_KEEP_SCREEN_ON 해제)
    // 1) 상대에게 bye 알림
    if (call.channel && call.channelReady) {
      Object.keys(call.peers).forEach(function (id) { try { sendCallSignal(id, 'bye', {}); } catch (e) { /* noop */ } });
    }
    // 2) 모든 PeerConnection 종료
    Object.keys(call.peers).forEach(function (id) { closePeer(id); });
    call.peers = {}; call.remote = {};
    // 3) 로컬 미디어 트랙 정지 (마이크·카메라·화면 공유 점유 즉시 해제)
    stopStream(call.localStream); call.localStream = null;
    stopStream(call.screenStream); call.screenStream = null;
    // 4) 시그널링 채널 정리
    var ch = call.channel; call.channel = null; call.channelReady = false;
    if (ch) {
      try { if (typeof ch.untrack === 'function') ch.untrack(); } catch (e) { /* noop */ }
      try { if (sb && typeof sb.removeChannel === 'function') sb.removeChannel(ch); } catch (e) { /* noop */ }
    }
    call.active = false;
    call.roomId = null; call.connId = null;
    call.micOn = false; call.camOn = false; call.hasAudio = false; call.hasVideo = false; call.recvOnly = false;
    // 5) UI 초기화
    if (el.callGrid) el.callGrid.innerHTML = '';
    showCallNotice('');
    if (el.callModal) el.callModal.hidden = true;
    setCallMax(false);
    if (!(st.open && isMobileViewport())) document.body.classList.remove('wc-scroll-lock');
    updateCallControls();
    if (wasActive) renderCallGrid();
  }

  // ── 영상 회의: 참여자 타일 렌더링 · 컨트롤 상태 ────────────────────────────
  function hashMod(str, n) {
    var h = 0; str = String(str || '');
    for (var i = 0; i < str.length; i++) h = (h * 31 + str.charCodeAt(i)) >>> 0;
    return h % n;
  }
  function callTileList() {
    var list = [];
    var myMeta = callSelfMeta();
    list.push({
      id: 'self', connId: call.connId, isMe: true,
      name: myMeta.name, position: myMeta.position, org: myMeta.org,
      stream: call.localStream, screenStream: call.screenStream,
      micOn: !!(call.micOn && call.hasAudio),
      camOn: !!(call.camOn && call.hasVideo),
      screen: !!call.screenStream,
      recvOnly: !!call.recvOnly,
      connected: true
    });
    var ids = {};
    Object.keys(call.remote || {}).forEach(function (id) { ids[id] = true; });
    Object.keys(call.peers || {}).forEach(function (id) { ids[id] = true; });
    Object.keys(ids).forEach(function (cid) {
      if (cid === call.connId) return;
      var meta = call.remote[cid] || (call.peers[cid] && call.peers[cid].meta) || {};
      var peer = call.peers[cid];
      list.push({
        id: 'r-' + cid, connId: cid, isMe: false,
        name: meta.name || '참가자', position: meta.position || '', org: meta.org || '',
        stream: peer && peer.stream ? peer.stream : null,
        screenStream: null,
        micOn: meta.mic_on !== false,
        camOn: meta.cam_on !== false,
        screen: !!meta.screen,
        recvOnly: !!meta.recv_only,
        connected: !!(peer && peer.pc && peer.pc.connectionState === 'connected')
      });
    });
    return list;
  }
  function tileHasVideo(t) {
    try {
      if (t.isMe) {
        if (t.screenStream) return true;
        if (!t.camOn || !t.stream) return false;
        return t.stream.getVideoTracks().some(function (x) { return x.readyState === 'live' && x.enabled; });
      }
      if (!t.stream) return false;
      if (!t.camOn && !t.screen) return false;
      return t.stream.getVideoTracks().some(function (x) { return x.readyState === 'live'; });
    } catch (e) { return false; }
  }
  function renderCallGrid() {
    if (!el.callGrid) return;
    var list = call.active ? callTileList() : [];
    var n = list.length;
    if (el.callCount) el.callCount.textContent = call.active ? (n + '명') : '1명';
    el.callGrid.setAttribute('data-count', String(n || 1));
    if (!n) { el.callGrid.innerHTML = ''; return; }
    var existing = {};
    Array.prototype.slice.call(el.callGrid.children).forEach(function (node) {
      var id = node.getAttribute('data-peer-id');
      if (id) existing[id] = node;
    });
    var keep = {};
    list.forEach(function (t) {
      keep[t.id] = true;
      var tile = existing[t.id];
      if (!tile) {
        tile = document.createElement('div');
        tile.className = 'wc-call-tile';
        tile.setAttribute('data-peer-id', t.id);
        tile.innerHTML =
          '<video class="wc-call-video" autoplay playsinline></video>' +
          '<div class="wc-call-avatar" aria-hidden="true"><span class="wc-call-initial"></span></div>' +
          '<div class="wc-call-name"><span class="wc-call-nm"></span><span class="wc-call-pos"></span></div>' +
          '<span class="wc-call-muted" hidden>🔇</span>' +
          '<span class="wc-call-sharing" hidden>🖥 화면 공유</span>' +
          '<span class="wc-call-state" hidden></span>';
        el.callGrid.appendChild(tile);
      }
      var video = tile.querySelector('.wc-call-video');
      var avatar = tile.querySelector('.wc-call-avatar');
      var initialEl = tile.querySelector('.wc-call-initial');
      var nmEl = tile.querySelector('.wc-call-nm');
      var posEl = tile.querySelector('.wc-call-pos');
      var mutedEl = tile.querySelector('.wc-call-muted');
      var shareEl = tile.querySelector('.wc-call-sharing');
      var stateEl = tile.querySelector('.wc-call-state');
      var hasVideo = tileHasVideo(t);
      var useStream = t.isMe && t.screenStream ? t.screenStream : t.stream;
      try {
        if (hasVideo && useStream) {
          if (video.srcObject !== useStream) video.srcObject = useStream;
          video.hidden = false;
          video.muted = !!t.isMe;   // 내 소리 에코 방지
          if (t.isMe) { var pp = video.play(); if (pp && typeof pp.catch === 'function') pp.catch(function () { /* noop */ }); }
        } else {
          if (video.srcObject) video.srcObject = null;
          video.hidden = true;
        }
      } catch (e) { /* noop */ }
      if (avatar) {
        avatar.hidden = hasVideo;
        avatar.className = 'wc-call-avatar wc-av-' + hashMod(t.connId || t.id, 6);
      }
      if (initialEl) initialEl.textContent = String(t.name || '?').trim().charAt(0) || '?';
      if (nmEl) nmEl.textContent = t.name || '참가자';
      if (posEl) posEl.textContent = [t.position, t.org].filter(Boolean).join(' · ');
      if (mutedEl) mutedEl.hidden = !!t.micOn;
      if (shareEl) shareEl.hidden = !t.screen;
      if (stateEl) {
        var showState = !t.isMe && !t.connected;
        stateEl.hidden = !showState;
        stateEl.textContent = showState ? '연결 중…' : '';
      }
      tile.classList.toggle('is-me', !!t.isMe);
      tile.classList.toggle('no-video', !hasVideo);
      tile.classList.toggle('is-sharing', !!t.screen);
      tile.setAttribute('data-peer-kind', t.recvOnly ? 'recvonly' : 'media');
    });
    Object.keys(existing).forEach(function (id) {
      if (!keep[id]) { try { existing[id].remove(); } catch (e) { /* noop */ } }
    });
  }
  function setCallBtnText(btn, icon, label) {
    if (!btn) return;
    var icoEl = btn.querySelector('.wc-call-ico');
    var lblEl = btn.querySelector('.wc-call-lbl');
    if (icoEl) icoEl.textContent = icon;
    if (lblEl) lblEl.textContent = label;
    else btn.textContent = icon + ' ' + label;
    btn.setAttribute('aria-label', label);
    btn.setAttribute('title', label);
  }
  function updateCallControls() {
    if (!el.callModal) return;
    // 수신 전용(장치 없음) 안내
    if (call.active && call.recvOnly) showCallNotice('마이크/카메라 없음 — 보기·듣기 모드');
    else if (!call.active) showCallNotice('');
    var micUsable = !!(call.active && call.hasAudio);
    if (el.callMicBtn) {
      el.callMicBtn.disabled = !micUsable;
      el.callMicBtn.setAttribute('aria-pressed', call.micOn ? 'true' : 'false');
      setCallBtnText(el.callMicBtn, call.micOn ? '🎤' : '🔇', !micUsable ? (call.active ? '마이크 없음' : '마이크 끄기') : (call.micOn ? '마이크 끄기' : '마이크 켜기'));
    }
    var camUsable = !!(call.active && call.hasVideo);
    if (el.callCamBtn) {
      el.callCamBtn.disabled = !camUsable;
      el.callCamBtn.setAttribute('aria-pressed', call.camOn ? 'true' : 'false');
      setCallBtnText(el.callCamBtn, call.camOn ? '📷' : '🚫', !camUsable ? (call.active ? '카메라 없음' : '카메라 끄기') : (call.camOn ? '카메라 끄기' : '카메라 켜기'));
    }
    if (el.callShareBtn) {
      var canShare = !!(navigator.mediaDevices && typeof navigator.mediaDevices.getDisplayMedia === 'function');
      el.callShareBtn.hidden = !canShare;
      el.callShareBtn.disabled = !(call.active && canShare);
      el.callShareBtn.setAttribute('aria-pressed', call.screenStream ? 'true' : 'false');
      setCallBtnText(el.callShareBtn, '🖥', call.screenStream ? '화면 공유 중지' : '화면 공유');
    }
  }
  function getCallDebug() {
    return {
      active: call.active, roomId: call.roomId, connId: call.connId,
      recvOnly: call.recvOnly, micOn: call.micOn, camOn: call.camOn,
      hasAudio: call.hasAudio, hasVideo: call.hasVideo,
      screen: !!call.screenStream, channelReady: call.channelReady,
      wakeLock: { supported: wakeLockSupported(), held: !!wakeLockState.sentinel, requesting: !!wakeLockState.requesting, nativeKeepScreenOn: !!wakeLockState.nativeOn },
      participants: call.active ? callTileList().length : 0,
      localTracks: call.localStream ? call.localStream.getTracks().map(function (t) { return { kind: t.kind, enabled: t.enabled, readyState: t.readyState }; }) : [],
      peers: Object.keys(call.peers).map(function (id) {
        var p = call.peers[id];
        var recvKinds = [];
        try {
          recvKinds = p.pc.getReceivers().filter(function (r) { return r.track; }).map(function (r) { return r.track.kind + ':' + r.track.readyState + ':' + (r.track.muted ? 'muted' : 'live'); });
        } catch (e) { /* noop */ }
        return {
          id: id, polite: p.polite,
          connectionState: p.pc.connectionState, iceConnectionState: p.pc.iceConnectionState,
          signalingState: p.pc.signalingState, hasStream: !!p.stream, recvKinds: recvKinds
        };
      })
    };
  }

  // ── 관리자 삭제 (재확인 다이얼로그) ────────────────────────────────────────
  function askDelete(id) {
    if (!isAdmin()) return;
    var m = st.messages.filter(function (x) { return x.id === id; })[0];
    if (!m) return;
    st.confirmMode = 'public';
    st.confirmId = id;
    dm.confirmId = null;
    if (el.confirmTitle) el.confirmTitle.textContent = '메시지를 삭제할까요?';
    if (el.confirmMsg) el.confirmMsg.textContent = '이 메시지는 모든 참여자의 화면에서 즉시 사라지며 복구할 수 없습니다.';
    if (el.confirm) el.confirm.hidden = false;
    setTimeout(function () { if (el.confirmOk) el.confirmOk.focus(); }, 20);
  }
  // 🔒 지정 채팅: 본인이 보낸 메시지만 삭제 가능 (RLS DELETE: sender_id = auth.uid())
  function askDmDelete(id) {
    var m = dm.messages.filter(function (x) { return x.id === id; })[0];
    if (!m || m.sender_id !== myId()) return;
    st.confirmMode = 'dm';
    dm.confirmId = id;
    st.confirmId = null;
    if (el.confirmTitle) el.confirmTitle.textContent = '비공개 메시지를 삭제할까요?';
    if (el.confirmMsg) el.confirmMsg.textContent = '이 메시지는 나와 상대방의 화면에서 즉시 사라지며 복구할 수 없습니다.';
    if (el.confirm) el.confirm.hidden = false;
    setTimeout(function () { if (el.confirmOk) el.confirmOk.focus(); }, 20);
  }
  function cancelDelete() {
    st.confirmId = null;
    dm.confirmId = null;
    if (el.confirm) el.confirm.hidden = true;
  }
  function confirmDelete() {
    var isDm = st.confirmMode === 'dm';
    var id = isDm ? dm.confirmId : st.confirmId;
    if (!id) return;
    cancelDelete();
    if (isDm) {
      if (PREVIEW) {
        dm.messages = dm.messages.filter(function (x) { return x.id !== id; });
        recomputeDmUnread();
        renderDmMessages(); renderDmPeers(); applyUnreadUI();
        showToast('메시지가 삭제되었습니다. (미리보기)');
        return;
      }
      sb.from(DM_TABLE).delete().eq('id', id).then(function (res) {
        if (res.error) throw res.error;
        dm.messages = dm.messages.filter(function (x) { return x.id !== id; });
        recomputeDmUnread();
        renderDmMessages(); renderDmPeers(); applyUnreadUI();
        showToast('메시지가 삭제되었습니다.');
      }).catch(function (err) {
        console.warn('[wonilpro-chat] dm delete failed:', err);
        if (typeof isAuthError === 'function' && isAuthError(err)) {
          return failToLogin('세션이 만료되었거나 접근 권한이 없어 로그인 화면으로 돌아왔습니다.');
        }
        showToast('삭제하지 못했습니다: ' + String((err && err.message) || '권한 또는 네트워크 오류'));
      });
      return;
    }
    if (PREVIEW) {
      st.messages = st.messages.filter(function (x) { return x.id !== id; });
      renderMessages();
      showToast('메시지가 삭제되었습니다. (미리보기)');
      return;
    }
    sb.from(TABLE).delete().eq('id', id).then(function (res) {
      if (res.error) throw res.error;
      st.messages = st.messages.filter(function (x) { return x.id !== id; });
      renderMessages();
      showToast('메시지가 삭제되었습니다.');
    }).catch(function (err) {
      console.warn('[wonilpro-chat] delete failed:', err);
      if (typeof isAuthError === 'function' && isAuthError(err)) {
        return failToLogin('세션이 만료되었거나 접근 권한이 없어 로그인 화면으로 돌아왔습니다.');
      }
      showToast('삭제하지 못했습니다: ' + String((err && err.message) || '권한 또는 네트워크 오류'));
    });
  }

  // ── 실시간(실서버) ────────────────────────────────────────────────────────
  function onRealtimeInsert(row) {
    if (!row) return;
    var m = normalizeRow(row);
    if (!m.id) return;
    if (st.messages.some(function (x) { return x.id === m.id; })) return;
    st.messages.push(m);
    st.messages.sort(sortByTime);
    var mine = m.author_id === myId();
    if (!mine && isMainWithPopout()) {
      // ↗ 별도 창이 열려 있는 동안은 그 창이 알림·안 읽음·차임을 담당 (본 창은 조용히 목록만 유지)
      renderMessages();
      return;
    }
    // 🔔 새로 도착한 영상 회의 호출 메시지(#call:WonilRoom-...) → 수신 알림 (과거 이력·이 탭이 보낸 호출 제외)
    //  · 다른 사용자 발송(!mine): 항상 수신 알림
    //  · 같은 계정(mine): 이 탭에서 직접 개설한 방이 아니면 다른 기기·다른 탭에서 시작한 호출로 보고 수신 알림
    //    (PC·휴대폰을 같은 계정으로 로그인해 테스트해도 서로 울리도록 · 이 탭이 보낸 호출은 울리지 않음)
    var incomingRing = false;
    var callRoomId = findCallRoomInBody(m.body);
    if (callRoomId) {
      var sentByThisTab = mine && !!selfInitiatedCallRooms[callRoomId];
      if (!sentByThisTab) incomingRing = triggerIncomingCall(callRoomId, m.author_name || '참가자');
    }
    if (!mine && (!st.open || document.hidden || st.tab !== 'public')) {
      st.unread += 1;
      applyUnreadUI();
      if (!incomingRing) playChime(false);   // 영상 회의 수신 벨이 울릴 때는 채팅 단발 차임 생략
    } else if (!mine) {
      m.read_by = Array.from(new Set((m.read_by || []).concat(myId())));
      markReadLive([m.id]);
      renderMessages();
      scrollToBottom();
    } else {
      renderMessages();
      scrollToBottom();
    }
  }
  function onRealtimeUpdate(row) {
    if (!row || !row.id) return;
    var m = normalizeRow(row);
    for (var i = 0; i < st.messages.length; i++) {
      if (st.messages[i].id === m.id) { st.messages[i] = m; break; }
    }
    renderMessages();
  }
  function onRealtimeDelete(oldRow) {
    if (!oldRow || !oldRow.id) return;
    st.messages = st.messages.filter(function (x) { return x.id !== oldRow.id; });
    renderMessages();
  }
  function teardownLive() {
    if (st.channel && sb) {
      try { st.channel.untrack(); } catch (e) { /* noop */ }
      try { sb.removeChannel(st.channel); } catch (e) { /* noop */ }
    }
    st.channel = null;
  }
  function subscribeLive() {
    if (PREVIEW || !sb || !currentProfile) return;
    teardownLive();
    var ch = sb.channel(CHANNEL, { config: { presence: { key: myId() } } });
    ch.on('postgres_changes', { event: 'INSERT', schema: 'public', table: TABLE }, function (payload) { onRealtimeInsert(payload && payload.new); })
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: TABLE }, function (payload) { onRealtimeUpdate(payload && payload.new); })
      .on('postgres_changes', { event: 'DELETE', schema: 'public', table: TABLE }, function (payload) { onRealtimeDelete(payload && payload.old); })
      .on('presence', { event: 'sync' }, function () { updateOnlineFromPresence(ch); })
      .subscribe(function (status) {
        if (status === 'SUBSCRIBED' && currentProfile) {
          try {
            ch.track({
              user_id: myId(), name: currentProfile.displayName,
              org: roleOrg(currentProfile.role), role: currentProfile.role
            });
          } catch (e) { /* noop */ }
        }
      });
    st.channel = ch;
  }
  function loadLive() {
    if (PREVIEW || !sb || !currentProfile) return;
    st.loading = true; st.loaded = false; st.error = '';
    renderMessages();
    Promise.all([
      sb.rpc('wonilpro_chat_members'),
      sb.from(TABLE).select('*').eq('room', ROOM).order('created_at', { ascending: true }).limit(300)
    ]).then(function (results) {
      var mRes = results[0], rRes = results[1];
      if (mRes.error) throw mRes.error;
      if (rRes.error) throw rRes.error;
      st.members = (Array.isArray(mRes.data) ? mRes.data : []).map(function (p) {
        return {
          user_id: p.user_id,
          name: p.display_name || p.email || '이름 없음',
          org: p.org || roleOrg(p.role),
          role: p.role
        };
      });
      st.messages = (rRes.data || []).map(normalizeRow).sort(sortByTime);
      st.online = new Set(st.members.filter(function (m) { return m.user_id === myId(); }).map(function (m) { return m.user_id; }));
      st.loaded = true; st.loading = false;
      renderMembers();
      notifyPresenceChange();
      renderMessages();
      scrollToBottom();
      subscribeLive();
      subscribeDmLive();
      subscribeTypingPublic();   // ⌨️ 공용 채팅 입력 중 표시 (Broadcast · DB 무변경)
      refreshDmUnread();
      if (st.open && !document.hidden && st.tab === 'public') markVisibleRead();
    }).catch(function (err) {
      st.loading = false; st.loaded = true;
      console.warn('[wonilpro-chat] load failed:', err);
      if (typeof isAuthError === 'function' && isAuthError(err)) {
        return failToLogin('세션이 만료되었거나 접근 권한이 없어 로그인 화면으로 돌아왔습니다.');
      }
      st.error = '채팅 테이블이 아직 준비되지 않았거나 일시적인 오류입니다. 관리자에게 SQL 마이그레이션 적용을 확인해 주세요.';
      renderMessages();
    });
  }

  // ── 미리보기 전용 데모 동작 ────────────────────────────────────────────────
  function injectIncoming(optionalText) {
    if (!PREVIEW || !st.started) return null;
    var other = (st.members || []).filter(function (x) { return x.user_id !== myId(); })[0] ||
      { user_id: 'preview-kimminsu', name: '김민수', org: '투자 검토' };
    var text = optionalText || DEMO_INCOMING_TEXTS[demoIncomingIdx % DEMO_INCOMING_TEXTS.length];
    demoIncomingIdx += 1;
    var m = {
      id: 'demo-in-' + Date.now() + '-' + Math.random().toString(36).slice(2, 7),
      room: ROOM, author_id: other.user_id, author_name: other.name, author_org: other.org,
      body: text, attachment: null, attachment_doc_id: null,
      read_by: [other.user_id], created_at: new Date().toISOString()
    };
    st.messages.push(m);
    st.messages.sort(sortByTime);
    if (!st.open || document.hidden) {
      st.unread += 1;
      applyUnreadUI();
      playChime(false);
    } else {
      m.read_by = m.read_by.concat(myId());
      renderMessages();
      scrollToBottom();
    }
    return m;
  }
  function simulateRead() {
    if (!PREVIEW) return;
    var me = myId();
    var others = (st.members || []).filter(function (x) { return x.user_id !== me; }).map(function (x) { return x.user_id; });
    st.messages.forEach(function (m) {
      if (m.author_id === me) {
        m.read_by = Array.from(new Set((m.read_by || []).concat(others)));
      }
    });
    renderMessages();
  }

  // ── 시작/종료/화면 전환 훅 ─────────────────────────────────────────────────
  function start() {
    if (!currentProfile || !el.root) return;
    var uid = currentProfile.userId;
    if (st.started && st.startedFor === uid) return;
    teardownLive();
    closeCallModal();   // 사용자가 바뀌면 진행 중이던 영상 회의도 정리
    stopIncomingCall();
    hideCallConfirm();
    st.started = true; st.startedFor = uid;
    st.open = false; st.unread = 0; st.lastCallAt = 0; st.confirmId = null;
    st.error = '';
    st.tab = 'public'; st.confirmMode = 'public';
    teardownDmLive();
    // ⌨️ 입력 중 상태 초기화 (이전 사용자·세션의 채널·타이머 정리)
    stopSelfTyping(false);
    stopTypingTicker();
    teardownTypingPublic();
    teardownTypingDm(false);
    dm.peers = []; dm.unread = {}; dm.unreadTotal = 0; dm.selectedId = null;
    dm.messages = []; dm.loaded = false; dm.loading = false; dm.loadedFor = null; dm.error = ''; dm.busy = false; dm.confirmId = null;
    if (!PREVIEW) { st.messages = []; st.members = []; st.online = new Set(); st.loaded = false; notifyPresenceChange(); }
    if (el.panel) el.panel.hidden = true;
    resetWinView();
    document.body.classList.remove('wc-scroll-lock');
    applyUnreadUI();
    updatePanelUI();
    renderTabs();
    refreshNotifyHint();
    renderMembers();
    renderMessages();
    renderDmPeers();
    renderDmBar();
    renderDmMessages();
    renderTyping();
    updatePushUI();
    if (!PREVIEW) {
      loadLive();
      refreshPushSubscriptionState();
      appRelease.row = null; appRelease.loading = false; appRelease.downloading = false;
      updateAppDownloadUI();
      loadAppRelease();
      scheduleNativeTokenSync();
      setTimeout(function () { consumePendingJoin(); }, 0);   // 알림 탭으로 진입한 ?join=... 방 바로 입장
    }
    if (IS_POPOUT) {
      applyPopoutChrome();
      openPanel();   // 팝아웃 창: 로그인 즉시 포털 숨김 + 채팅 패널 100% 자동 표시
      setTimeout(clearLoginToast, 0);   // 로그인 직후 토스트가 채팅 입력줄을 가리지 않게
    } else {
      postChatSync('chat:ping');   // 본 창: 이미 열려 있는 팝아웃 창이 있으면 ready 응답 → 별도 창 안내 표시
    }
  }
  function hardReset() {
    teardownLive();
    teardownDmLive();
    stopSelfTyping(false);
    stopTypingTicker();
    teardownTypingPublic();
    teardownTypingDm(false);
    st.started = false; st.startedFor = null;
    st.open = false; st.unread = 0; st.lastCallAt = 0; st.confirmId = null;
    st.tab = 'public'; st.confirmMode = 'public';
    st.messages = []; st.members = []; st.online = new Set();
    st.loaded = false; st.loading = false; st.error = ''; st.busy = false;
    dm.peers = []; dm.unread = {}; dm.unreadTotal = 0; dm.selectedId = null;
    dm.messages = []; dm.loaded = false; dm.loading = false; dm.loadedFor = null; dm.error = ''; dm.busy = false; dm.confirmId = null;
    notifyPresenceChange();
    abortMic();
    closeCallModal();
    stopIncomingCall();
    hideCallConfirm();
    clearPendingJoin();
    push.subscribed = false; push.busy = false; push.syncing = false;
    nativeApp.fcmToken = ''; nativeApp.tokenSyncing = false;
    appRelease.row = null; appRelease.loading = false; appRelease.downloading = false;
    refreshNotifyHint();
    updatePushUI();
    updateAppDownloadUI();
    document.body.classList.remove('wc-scroll-lock');
    if (el.panel) el.panel.hidden = true;
    resetWinView();
    if (el.confirm) el.confirm.hidden = true;
    if (el.list) el.list.innerHTML = '';
    if (el.dmList) el.dmList.innerHTML = '';
    if (el.dmPeers) el.dmPeers.innerHTML = '';
    if (el.dmBar) el.dmBar.hidden = true;
    if (el.members) el.members.innerHTML = '';
    if (el.input) el.input.value = '';
    applyUnreadUI();
    updatePanelUI();
    renderTabs();
    renderTyping();
  }
  function onViewChange(view) {
    if (!el.root) return;
    var loggedIn = !!currentProfile && (view === 'portal' || view === 'adminDashboard');
    el.root.hidden = !loggedIn;
    if (IS_POPOUT) {
      // 팝아웃 창: 로그인 전에는 포털 로그인 화면 대신 전용 안내(#wcPopoutGate)만 보여 준다
      try { document.body.classList.toggle('wc-popout-login', !loggedIn); } catch (e) { /* noop */ }
      if (el.popoutGate) el.popoutGate.hidden = loggedIn;
      if (!loggedIn) { if (st.started) hardReset(); return; }
      start();
      return;
    }
    if (!loggedIn) {
      if (st.started) hardReset();
      return;
    }
    start();
  }

  // ── 미리보기 부팅 (실서버 Supabase 미호출) ─────────────────────────────────
  function bootPreview() {
    var D = window.WONIL_CHAT_PREVIEW_DATA;
    if (!D) {
      showLoginError('미리보기 데이터를 불러오지 못했습니다.');
      showView('login');
      return;
    }
    var t = D.tables;
    buildState(t.wonilpro_companies, t.wonilpro_org_roles, t.wonilpro_risks, t.wonilpro_questions, t.wonilpro_documents);
    selectedId = companyOrder[0] || null;
    currentProfile = {
      userId: D.me.user_id, email: D.me.email, role: D.me.role, displayName: D.me.name
    };
    st.members = (D.members || []).map(function (m) {
      return { user_id: m.user_id, name: m.name, org: m.org, role: m.role };
    });
    st.messages = (D.messages || []).map(normalizeRow).sort(sortByTime);
    st.online = new Set((D.members || []).filter(function (m) { return m.online; }).map(function (m) { return m.user_id; }));
    st.loaded = true; st.loading = false; st.error = '';
    st.started = false; st.startedFor = null;
    showView('portal');
    refreshMainSite();
    try { window.scrollTo(0, 0); } catch (e) { /* noop */ }
  }
  function previewLogin() {
    if (!PREVIEW) return;
    bootPreview();
    showToast('미리보기 모드 · 예시 계정(태승 / 총괄 관리자)으로 로그인되었습니다.');
  }

  // ── 이벤트 바인딩 ─────────────────────────────────────────────────────────
  function bindEvents() {
    if (!el.root) return;
    if (el.fab) el.fab.addEventListener('click', togglePanel);
    if (el.close) el.close.addEventListener('click', closePanel);
    // [WONIL CHAT WIN] PC 창 컨트롤 — 최소화 · 최대화/복원 · 도크 복원 · 헤더 드래그 이동
    if (el.minBtn) el.minBtn.addEventListener('click', function (ev) { ev.preventDefault(); minimizePanel(); });
    if (el.maxBtn) el.maxBtn.addEventListener('click', function (ev) { ev.preventDefault(); toggleMaximize(); });
    // [WONIL CHAT POPOUT] ↗ 새 창으로 열기(본 창) ↔ ↙ 다시 창 안으로 합치기(팝아웃 창)
    if (el.popBtn) el.popBtn.addEventListener('click', function (ev) {
      ev.preventDefault();
      if (IS_POPOUT) mergeBackToMain(); else openChatPopout();
    });
    if (el.popoutRecallBtn) el.popoutRecallBtn.addEventListener('click', recallPopoutToMain);
    if (el.popoutGateCloseBtn) el.popoutGateCloseBtn.addEventListener('click', function () { try { window.close(); } catch (e) { /* noop */ } });
    if (el.dock) el.dock.addEventListener('click', restoreFromMinimize);
    if (el.panelHead) {
      el.panelHead.addEventListener('pointerdown', onWinPointerDown);
      el.panelHead.addEventListener('pointermove', onWinPointerMove);
      el.panelHead.addEventListener('pointerup', endWinDrag);
      el.panelHead.addEventListener('pointercancel', endWinDrag);
    }
    window.addEventListener('resize', onWinResize);
    // [WONIL COMM CHAT] 2탭 전환 — 💬 공용 채팅 / 🔒 지정 채팅(1:1 비공개)
    if (el.tabPublic) el.tabPublic.addEventListener('click', function () { setTab('public'); });
    if (el.tabDm) el.tabDm.addEventListener('click', function () { setTab('dm'); });
    if (el.dmPeers) el.dmPeers.addEventListener('click', function (ev) {
      var pb = ev.target.closest ? ev.target.closest('[data-dm-peer]') : null;
      if (pb) { ev.preventDefault(); selectDmPeer(pb.getAttribute('data-dm-peer')); }
    });
    if (el.dmList) el.dmList.addEventListener('click', function (ev) {
      var db = ev.target.closest ? ev.target.closest('[data-dm-del]') : null;
      if (db) { ev.preventDefault(); askDmDelete(db.getAttribute('data-dm-del')); }
    });
    // 상단 헤더 알림 버튼(포털 PC · 포털 모바일 · 어드민): 클릭하면 채팅 바로 열고 읽음 처리
    (el.topBtns || []).forEach(function (btn) { btn.addEventListener('click', onTopNotifyClick); });
    // 알림음 ON/OFF 토글
    if (el.soundBtn) el.soundBtn.addEventListener('click', function () {
      st.soundMuted = !st.soundMuted;
      saveSoundPref();
      updateSoundBtn();
      if (!st.soundMuted) { unlockAudio(); refreshNotifyHint(); }
    });
    // 영상 회의 수신 배너 버튼: 참여하기 → 벨·진동 중지 + #wcCallModal 입장 / 닫기 → 즉시 중지
    if (el.incomingJoinBtn) el.incomingJoinBtn.addEventListener('click', function () {
      var rid = incoming.roomId;
      stopIncomingCall();
      if (rid && CALL_ROOM_RE.test(rid)) openCallModal(rid);
    });
    if (el.incomingCloseBtn) el.incomingCloseBtn.addEventListener('click', function () {
      stopIncomingCall();
    });
    if (el.notifyAllowBtn) el.notifyAllowBtn.addEventListener('click', requestNotifyPermission);
    if (el.notifyDismissBtn) el.notifyDismissBtn.addEventListener('click', dismissNotifyHint);
    if (el.pushBtn) el.pushBtn.addEventListener('click', onPushBtnClick);
    (el.appBtns || []).forEach(function (btn) { btn.addEventListener('click', handleAppDownloadClick); });
    // 영상 회의 버튼 (📹 — 입력창 맨 왼쪽) → "영상 회의를 개설하시겠습니까?" 확인 후 #wcCallModal 입장
    if (el.videoBtn) el.videoBtn.addEventListener('click', openCallConfirm);   // 열기 전에 "영상 회의를 개설하시겠습니까?" 확인
    // 영상 회의 모달 버튼 (최대화/축소 · 나가기 · 마이크 · 카메라 · 화면 공유)
    if (el.callMaxBtn) el.callMaxBtn.addEventListener('click', function () {
      setCallMax(!(el.callModal && el.callModal.classList.contains('is-max')));
    });
    if (el.callCloseBtn) el.callCloseBtn.addEventListener('click', closeCallModal);
    if (el.callLeaveBtn) el.callLeaveBtn.addEventListener('click', closeCallModal);
    if (el.callMicBtn) el.callMicBtn.addEventListener('click', function () { setCallMic(!call.micOn); });
    if (el.callCamBtn) el.callCamBtn.addEventListener('click', function () { setCallCam(!call.camOn); });
    if (el.callShareBtn) el.callShareBtn.addEventListener('click', toggleCallShare);
    // 음성 입력 버튼
    if (el.micBtn) el.micBtn.addEventListener('click', startMic);
    // 브라우저 자동재생 정책: 첫 상호작용에 AudioContext 잠금 해제
    ['pointerdown', 'touchstart', 'keydown'].forEach(function (evt) {
      document.addEventListener(evt, unlockAudio, { passive: true });
    });
    if (el.input) {
      el.input.addEventListener('input', function () { autosize(); updateSendState(); onTypingInput(); });
      el.input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          if (!el.send.disabled) handleSubmit();
        }
      });
    }
    if (el.form) el.form.addEventListener('submit', handleSubmit);
    if (el.list) el.list.addEventListener('click', function (ev) {
      // 호출 메시지의 '📹 영상 회의 참여하기' 버튼 → 자체 영상 회의(#wcCallModal)로 입장
      var callBtn = ev.target.closest ? ev.target.closest('button.wc-call-btn[data-call-room]') : null;
      if (callBtn) {
        ev.preventDefault();
        var roomId = callBtn.getAttribute('data-call-room') || '';
        if (CALL_ROOM_RE.test(roomId)) openCallModal(roomId);   // 화이트리스트 검증 통과 시에만 입장
        return;
      }
      var delBtn = ev.target.closest ? ev.target.closest('[data-del]') : null;
      if (delBtn) { ev.preventDefault(); askDelete(delBtn.getAttribute('data-del')); return; }
      var openBtn = ev.target.closest ? ev.target.closest('[data-open-doc]') : null;
      if (openBtn) { ev.preventDefault(); openAttachmentDoc(openBtn.getAttribute('data-open-doc')); }
    });
    if (el.confirmCancel) el.confirmCancel.addEventListener('click', cancelDelete);
    if (el.confirmOk) el.confirmOk.addEventListener('click', confirmDelete);
    if (el.confirm) el.confirm.addEventListener('click', function (ev) { if (ev.target === el.confirm) cancelDelete(); });
    if (el.demoIncoming) el.demoIncoming.addEventListener('click', function () { injectIncoming(); renderMessages(); scrollToBottom(); });
    if (el.demoRead) el.demoRead.addEventListener('click', simulateRead);
    // 미리보기 전용: "새 메시지(닫힘+소리) 테스트" — 패널을 닫은 뒤 새 메시지 도착을 시뮬레이션(알림음 + 상단 배지 ↑)
    if (el.demoAlert) el.demoAlert.addEventListener('click', function () {
      if (!PREVIEW || !st.started) return;
      if (st.open) closePanel();
      setTimeout(function () {
        injectIncoming();
        renderMessages();
        scrollToBottom();
        if (!st.open && st.unread > 0) {
          showToast('새 메시지 ' + st.unread + '건 — 상단 채팅 알림을 눌러 확인하세요. (알림음 ' + (st.soundMuted ? '꺼짐' : '켜짐') + ')');
        }
      }, 160);
    });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) { stopSelfTyping(true); return; }   // ⌨️ 탭 숨김 → 즉시 '입력 중' 해제
      if (call.active) requestCallWakeLock();   // 화면이 다시 보일 때 통화 중이면 화면 꺼짐 방지 재요청 (숨김 시 브라우저가 자동 해제)
      if (incoming.active && isCallOpen()) stopIncomingCall();   // 통화 모임이 열려 있는데 벨이 남아 있으면 정지
      if (st.open) { if (st.tab === 'dm') markDmRead(dm.selectedId); else markVisibleRead(); }
      syncTabBlink();   // 채팅이 열려 읽음 처리됐으면 즉시 종료 · 아니면 상태에 맞게 유지 (통화 호출 중이면 계속 점멸)
      try { push.permission = getNotifyPermission(); } catch (e) { /* noop */ }
      updatePushUI();
    });
    window.addEventListener('focus', function () {
      // 탭에 포커스가 돌아오면 읽음/패널 상태에 맞춰 깜빡임을 정리 (채팅창이 닫혀 있으면 계속 깜박임)
      syncTabBlink();
    });
    // 페이지 이탈·새로고침·앱 전환 시 수신 벨·로고송·진동이 남아 울리지 않도록 정리
    window.addEventListener('pagehide', function () {
      stopSelfTyping(true);   // ⌨️ 페이지 이탈 직전 '입력 중' 해제 시도
      if (IS_POPOUT) postChatSync('popout:closed', { reason: 'unload' });   // ↗ 팝아웃 창이 닫히면 본 창 복원
      var rid = call.active ? call.roomId : '';
      if (rid) { broadcastCallRingEnd(rid); postCallSync('wonil-call-ended', rid); }
      closeCallRingChannel();
      releaseCallWakeLock();   // 페이지 이탈·새로고침 시 화면 꺼짐 방지 해제
      if (incoming.active) stopIncomingCall();
      else nativeStopRing();
      stopTabBlink();          // 탭 깜빡임 타이머 누수 없이 정리
    });
    window.addEventListener('beforeunload', function () {
      stopSelfTyping(true);
      if (IS_POPOUT) postChatSync('popout:closed', { reason: 'unload' });
      if (incoming.active) stopIncomingCall();
      stopTabBlink();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape') return;
      if (isCallConfirmOpen()) { hideCallConfirm(); return; }   // 개설 확인 모달 Esc → 취소
      if (el.confirm && !el.confirm.hidden) { cancelDelete(); return; }
      if (isCallOpen()) return;   // 영상 회의 오버레이 중에는 뒤의 채팅 패널을 건드리지 않는다 (나가기는 버튼으로)
      if (st.open && !IS_POPOUT) closePanel();   // 팝아웃 창은 OS 창 ✕ · ↙ 합치기로만 닫는다 (Esc 무시)
    });
  }

  function init() {
    cacheEls();
    if (IS_POPOUT) applyPopoutChrome();   // 팝아웃 창: 첫 실행부터 body.wc-popout-mode (포털 숨김 · 채팅 100%)
    win.pos = loadWinPos();   // [WONIL CHAT WIN] 마지막 드래그 위치(좌표만 저장)
    captureOriginalIcons();   // 탭 깜빡임을 위해 원래 파비콘 href 저장
    bindEvents();
    getCallSyncChannel();
    bindCallSyncFallback();
    getChatSyncChannel();     // [WONIL CHAT POPOUT] 본 창 ↔ 팝아웃 창 동기화(BroadcastChannel 'wonilpro_chat_sync')
    bindChatSyncFallback();
    loadSoundPref();
    loadNotifyHintPref();
    captureJoinFromUrl();        // 알림 탭 → /?join=WonilRoom-... (로그인 전이면 sessionStorage 에 보관)
    bindServiceWorkerMessages(); // sw.js → postMessage({type:'wonil-join-call'})
    if (el.root) el.root.hidden = true;
    applyUnreadUI();
    updatePanelUI();
    updateMicUI();
    updateCallControls();
    refreshNotifyHint();
    updatePushUI();
    updateAppDownloadUI();
  }

  // 스크립트는 </body> 직전에 실행되므로 채팅 마크업은 이미 파싱되어 있다.
  init();

  window.WonilChat = {
    isPreviewMode: function () { return PREVIEW; },
    bootPreview: bootPreview,
    previewLogin: previewLogin,
    onViewChange: onViewChange,
    hardReset: hardReset,
    openPanel: openPanel,
    closePanel: closePanel,
    setTab: setTab,
    selectDmPeer: selectDmPeer,
    getDmState: function () {
      return {
        tab: st.tab,
        selectedId: dm.selectedId,
        peers: dm.peers.slice(),
        unread: Object.assign({}, dm.unread),
        unreadTotal: dm.unreadTotal,
        loaded: !!dm.loaded,
        loading: !!dm.loading,
        error: dm.error,
        messages: dm.messages.map(function (m) {
          return { id: m.id, room_key: m.room_key, sender_id: m.sender_id, recipient_id: m.recipient_id, sender_name: m.sender_name, sender_org: m.sender_org, body: m.body, read_by: m.read_by.slice(), created_at: m.created_at };
        })
      };
    },
    openCallModal: openCallModal,
    closeCallModal: closeCallModal,
    openCallConfirm: openCallConfirm,
    closeCallConfirm: hideCallConfirm,
    joinCall: joinCall,
    getCallState: getCallDebug,
    getIncomingCallState: getIncomingDebug,
    getTabBlinkState: getTabBlinkDebug,
    getPushState: function () {
      return {
        supported: !!push.supported,
        permission: getNotifyPermission(),
        subscribed: !!push.subscribed,
        busy: !!push.busy,
        endpoint: (push.sub && push.sub.endpoint) ? push.sub.endpoint : '',
        iosNeedsHomeScreen: isIOSNeedsHomeScreen(),
        buttonText: el.pushBtn ? el.pushBtn.textContent : '',
        buttonDisabled: !!(el.pushBtn && el.pushBtn.disabled),
        noteText: (el.pushNote && !el.pushNote.hidden) ? el.pushNote.textContent : '',
        rowHidden: el.pushRow ? !!el.pushRow.hidden : true,
        pendingJoin: getPendingJoin()
      };
    },
    getNativeState: function () {
      return { available: isNativeApp(), hasToken: !!nativeApp.fcmToken, appVersion: getNativeAppVersion() };
    },
    getAppReleaseState: function () {
      return { row: appRelease.row, loading: !!appRelease.loading, downloading: !!appRelease.downloading };
    },
    getTypingState: function () {
      var now = Date.now(), pub = {}, dmMap = {};
      Object.keys(typing.public).forEach(function (k) {
        if (typing.public[k] && typing.public[k].expiresAt > now) pub[k] = { name: typing.public[k].name, expiresAt: typing.public[k].expiresAt };
      });
      Object.keys(typing.dm).forEach(function (k) {
        if (typing.dm[k] && typing.dm[k].expiresAt > now) dmMap[k] = { name: typing.dm[k].name, expiresAt: typing.dm[k].expiresAt };
      });
      return {
        selfActive: !!selfTyping.active,
        selfRoomKey: selfTyping.roomKey,
        publicMap: pub,
        dmMap: dmMap,
        publicChannel: typing.channels.public ? TYPING_PUBLIC_CHANNEL : '',
        dmChannel: typing.channels.dm ? typingDmChannelNameFromKey(typing.channels.dmRoomKey) : '',
        dmRoomKey: typing.channels.dmRoomKey || '',
        label: (el.typingTxt ? el.typingTxt.textContent : ''),
        active: !!(el.typing && el.typing.classList.contains('is-on'))
      };
    },
    getWindowState: function () {
      var p = el.panel ? el.panel.getBoundingClientRect() : null;
      return {
        supported: isWinViewport(),
        minimized: !!win.minimized,
        maximized: !!win.maximized,
        dragging: !!win.drag,
        dockHidden: el.dock ? !!el.dock.hidden : null,
        dockText: el.dock ? el.dock.textContent.replace(/\s+/g, ' ').trim() : '',
        dockBadge: (el.dockBadge && !el.dockBadge.hidden) ? el.dockBadge.textContent : '',
        pos: win.pos ? { left: win.pos.left, top: win.pos.top } : null,
        rect: p ? { x: Math.round(p.x), y: Math.round(p.y), w: Math.round(p.width), h: Math.round(p.height), right: Math.round(p.right), bottom: Math.round(p.bottom) } : null,
        maxBtnTitle: el.maxBtn ? el.maxBtn.getAttribute('title') : '',
        maxBtnText: el.maxBtn ? el.maxBtn.textContent : ''
      };
    },
    getPopoutState: function () {
      var btnRect = el.popBtn ? el.popBtn.getBoundingClientRect() : null;
      var fabRect = el.fab ? el.fab.getBoundingClientRect() : null;
      return {
        isPopout: IS_POPOUT,
        open: !!popout.open,
        wasOpen: !!popout.wasOpen,
        hasWindow: isPopoutAlive(),
        bodyPopout: document.body.classList.contains('wc-popout-mode'),
        htmlPopout: document.documentElement.classList.contains('wc-popout'),
        rootPopoutOpen: !!(el.root && el.root.classList.contains('is-popout-open')),
        noticeHidden: el.popoutNotice ? !!el.popoutNotice.hidden : null,
        noticeText: el.popoutNotice ? el.popoutNotice.textContent.replace(/\s+/g, ' ').trim() : '',
        popBtnText: el.popBtn ? el.popBtn.textContent.trim() : '',
        popBtnTitle: el.popBtn ? (el.popBtn.getAttribute('title') || '') : '',
        popBtnAria: el.popBtn ? (el.popBtn.getAttribute('aria-label') || '') : '',
        popBtnVisible: !!(btnRect && btnRect.width > 0 && btnRect.height > 0),
        fabVisible: !!(fabRect && fabRect.width > 0 && fabRect.height > 0),
        gateShown: el.popoutGate ? !el.popoutGate.hidden : false,
        title: document.title,
        syncChannel: CHAT_SYNC_CHANNEL_NAME
      };
    },
    loadAppRelease: loadAppRelease,
    downloadAppRelease: handleAppDownloadClick,
    getOnlineIds: getOnlineIds,
    onPresenceChange: onPresenceChange,
    _preview: { injectIncoming: injectIncoming, simulateRead: simulateRead, playChime: playChime, state: st }
  };
})();
