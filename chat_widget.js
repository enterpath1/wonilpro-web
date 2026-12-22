/* ============================================================================
   WONIL PROJECT — 공용 한 방 실시간 채팅 위젯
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
  var BASE_TITLE = document.title;
  var SOUND_MUTED_KEY = 'wonilpro_chat_sound_muted';
  var CHIME_COOLDOWN_MS = 1500;
  // ── 📹 영상 회의 호출 (Jitsi Meet · 추측 불가능한 방 이름 · 엄격한 URL 화이트리스트) ──
  var CALL_URL_RE = /^https:\/\/meet\.jit\.si\/WonilProject-[A-Za-z0-9_-]+$/;
  var CALL_URL_FIND_RE = /https:\/\/meet\.jit\.si\/WonilProject-[A-Za-z0-9_-]+/g;
  var CALL_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  var CALL_ROOM_LEN = 18;
  var CALL_COOLDOWN_MS = 2000;

  // ── 런타임 상태 ───────────────────────────────────────────────────────────
  var st = {
    started: false,
    startedFor: null,
    open: false,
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
    try { return window.matchMedia('(max-width: 1023px)').matches; } catch (e) { return window.innerWidth < 1024; }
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
    el.close = document.getElementById('wcClose');
    el.online = document.getElementById('wcOnline');
    el.members = document.getElementById('wcMembers');
    el.demo = document.getElementById('wcDemo');
    el.demoIncoming = document.getElementById('wcDemoIncoming');
    el.demoRead = document.getElementById('wcDemoRead');
    el.list = document.getElementById('wcList');
    el.form = document.getElementById('wcForm');
    el.videoBtn = document.getElementById('wcVideoBtn');
    el.input = document.getElementById('wcInput');
    el.send = document.getElementById('wcSend');
    el.confirm = document.getElementById('wcConfirm');
    el.confirmMsg = document.getElementById('wcConfirmMsg');
    el.confirmCancel = document.getElementById('wcConfirmCancel');
    el.confirmOk = document.getElementById('wcConfirmOk');
    // 페이지 안 영상 회의 오버레이 모달
    el.callModal = document.getElementById('wcCallModal');
    el.callDialog = document.getElementById('wcCallDialog');
    el.callFrame = document.getElementById('wcCallFrame');
    el.callMaxBtn = document.getElementById('wcCallMaxBtn');
    el.callCloseBtn = document.getElementById('wcCallCloseBtn');
    el.callNewTab = document.getElementById('wcCallNewTab');
  }

  // ── 제목·버튼 배지 ────────────────────────────────────────────────────────
  function setTitle(n) {
    document.title = n > 0 ? '(' + n + ') ' + BASE_TITLE : BASE_TITLE;
  }
  function applyUnreadUI() {
    setTitle(st.unread);
    if (el.fabBadge) {
      if (st.unread > 0) {
        el.fabBadge.hidden = false;
        el.fabBadge.textContent = st.unread > 99 ? '99+' : String(st.unread);
      } else {
        el.fabBadge.hidden = true;
        el.fabBadge.textContent = '0';
      }
    }
    // 상단 헤더(포털 PC · 포털 모바일 · 어드민) 알림 버튼 배지/펄스 연동
    (el.topBtns || []).forEach(function (btn) {
      var badge = btn.querySelector('.wc-topbtn-badge');
      if (st.unread > 0) {
        btn.classList.add('has-unread');
        if (badge) { badge.hidden = false; badge.textContent = st.unread > 99 ? '99+' : String(st.unread); }
        btn.setAttribute('title', '공용 채팅 — 새 메시지 ' + st.unread + '개');
        btn.setAttribute('aria-label', '공용 채팅 — 새 메시지 ' + st.unread + '개');
      } else {
        btn.classList.remove('has-unread');
        if (badge) { badge.hidden = true; badge.textContent = '0'; }
        btn.setAttribute('title', '공용 채팅');
        btn.setAttribute('aria-label', '공용 채팅 열기');
      }
      btn.setAttribute('aria-expanded', st.open ? 'true' : 'false');
    });
  }

  // ── 패널/입력 UI 상태 ─────────────────────────────────────────────────────
  function updateSendState() {
    if (!el.send || !el.input) return;
    var hasText = el.input.value.trim().length > 0;
    el.send.disabled = !(st.started && !st.busy && !st.error && hasText);
  }
  function updatePanelUI() {
    if (!el.panel) return;
    if (el.demo) el.demo.hidden = !PREVIEW;
    if (el.fab) {
      el.fab.setAttribute('aria-expanded', st.open ? 'true' : 'false');
      el.fab.setAttribute('aria-label', st.open ? '공용 채팅 닫기' : '공용 채팅 열기');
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
    if (!list.length) {
      el.members.innerHTML = '<span class="wc-members-empty">참여자 불러오는 중...</span>';
      return;
    }
    el.members.innerHTML = list.map(function (m) {
      var on = st.online.has(m.user_id);
      var me = m.user_id === myId();
      return '<span class="wc-member' + (me ? ' is-me' : '') + '" title="' + (on ? '접속 중' : '오프라인') + '">' +
        '<span class="wc-dot' + (on ? ' on' : '') + '"></span>' +
        '<span>' + escHtml(m.name) + ' / ' + escHtml(m.org) + '</span>' +
        (me ? '<span class="wc-member-tag">나</span>' : '') +
        '</span>';
    }).join('');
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
  function renderBubbleBody(body) {
    // 본문 안의 https://meet.jit.si/WonilProject-... 만 엄격한 화이트리스트로 검증해
    // '📹 영상 회의 참여하기' 링크 버튼으로 바꾼다. 그 밖의 링크·스킴은 전부 일반 텍스트(escHtml).
    var s = String(body == null ? '' : body);
    var out = '', last = 0, m;
    CALL_URL_FIND_RE.lastIndex = 0;
    while ((m = CALL_URL_FIND_RE.exec(s))) {
      var url = m[0];
      var start = m.index, end = start + url.length;
      var prevCh = start > 0 ? s.charAt(start - 1) : '';
      var nextCh = end < s.length ? s.charAt(end) : '';
      var boundary = (!prevCh || /\s/.test(prevCh)) && (!nextCh || /\s/.test(nextCh));
      if (CALL_URL_RE.test(url) && boundary) {
        out += escHtml(s.slice(last, start)) +
          '<a class="wc-call-btn" href="' + escHtml(url) + '" target="_blank" rel="noopener noreferrer">📹 영상 회의 참여하기</a>';
        last = end;
      }
    }
    return out + escHtml(s.slice(last));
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
  function markVisibleRead() {
    if (st.unread > 0) { st.unread = 0; applyUnreadUI(); }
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
    if (!st.open) {
      openPanel();
    } else {
      scrollToBottom();
      if (!document.hidden) markVisibleRead();
    }
  }

  // ── 패널 열기/닫기 ───────────────────────────────────────────────────────
  function openPanel() {
    if (!st.started || !currentProfile || !el.panel) return;
    st.open = true;
    el.panel.hidden = false;
    if (isMobileViewport()) document.body.classList.add('wc-scroll-lock');
    renderMembers();
    renderMessages();
    scrollToBottom();
    updatePanelUI();
    if (!document.hidden) markVisibleRead();
    setTimeout(function () { if (st.open && el.input) el.input.focus(); }, 30);
  }
  function closePanel() {
    st.open = false;
    if (el.panel) el.panel.hidden = true;
    if (!isCallOpen()) document.body.classList.remove('wc-scroll-lock');
    abortMic();
    cancelDelete();
    updatePanelUI();
    if (el.fab && el.fab.focus) { try { el.fab.focus({ preventScroll: true }); } catch (e) { /* noop */ } }
  }
  function togglePanel() { if (st.open) closePanel(); else openPanel(); }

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
    if (!st.started || st.busy || st.error) return;
    var text = (el.input.value || '').trim();
    if (!text) return;
    sendMessage(text);
  }
  function sendMessage(text) {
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

  // ── 📹 영상 회의 호출 (전체 호출) ──────────────────────────────────────────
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
  function makeCallRoomUrl() {
    return 'https://meet.jit.si/WonilProject-' + randomRoomSuffix(CALL_ROOM_LEN);
  }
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
  function startVideoCall() {
    if (!st.started || st.error) return;
    var now = Date.now();
    if (now - (st.lastCallAt || 0) < CALL_COOLDOWN_MS) return;   // 실수 연타 방지 · 2초 쿨다운
    st.lastCallAt = now;
    var roomUrl = makeCallRoomUrl();
    sendCallMessage('📹 영상 회의가 시작되었습니다.\n' + roomUrl);
    openCallModal(roomUrl);   // 새 탭 대신 페이지 안 오버레이(#wcCallModal)로 바로 입장
    return roomUrl;
  }

  // ── 📹 페이지 안 영상 회의 오버레이 (Jitsi Meet iframe) ────────────────────
  // 방 URL 은 채팅 메시지에는 그대로 보내고(화이트리스트 그대로 통과), iframe 로딩 때만
  // 불필요한 "앱 열기" 딥링크·사전 입장 화면·워터마크를 해시 파라미터로 끈다.
  var CALL_FRAME_HASH = '#config.disableDeepLinking=true&config.prejoinPageEnabled=false&interfaceConfig.SHOW_JITSI_WATERMARK=false';
  function isCallOpen() { return !!(el.callModal && !el.callModal.hidden); }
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
  function openCallModal(roomUrl) {
    roomUrl = String(roomUrl || '');
    if (!CALL_URL_RE.test(roomUrl)) return false;          // 화이트리스트(meet.jit.si/WonilProject-...) 외 차단
    if (!el.callModal || !el.callFrame) return false;
    try { el.callFrame.src = roomUrl + CALL_FRAME_HASH; } catch (e) { return false; }
    if (el.callNewTab) el.callNewTab.setAttribute('href', roomUrl);
    setCallMax(false);
    el.callModal.hidden = false;
    document.body.classList.add('wc-scroll-lock');
    setTimeout(function () { if (el.callCloseBtn) el.callCloseBtn.focus(); }, 20);
    return true;
  }
  function closeCallModal() {
    if (!el.callModal || el.callModal.hidden) return;
    if (el.callFrame) {
      try { el.callFrame.src = 'about:blank'; } catch (e) { /* noop */ }   // 마이크·카메라 점유 즉시 해제
    }
    if (el.callNewTab) el.callNewTab.setAttribute('href', '#');
    setCallMax(false);
    el.callModal.hidden = true;
    if (!(st.open && isMobileViewport())) document.body.classList.remove('wc-scroll-lock');
  }

  // ── 관리자 삭제 (재확인 다이얼로그) ────────────────────────────────────────
  function askDelete(id) {
    if (!isAdmin()) return;
    var m = st.messages.filter(function (x) { return x.id === id; })[0];
    if (!m) return;
    st.confirmId = id;
    if (el.confirm) el.confirm.hidden = false;
    setTimeout(function () { if (el.confirmOk) el.confirmOk.focus(); }, 20);
  }
  function cancelDelete() {
    st.confirmId = null;
    if (el.confirm) el.confirm.hidden = true;
  }
  function confirmDelete() {
    var id = st.confirmId;
    if (!id) return;
    cancelDelete();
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
    if (!mine && (!st.open || document.hidden)) {
      st.unread += 1;
      applyUnreadUI();
      playChime(false);   // 채팅창이 닫혀 있거나 다른 탭을 보고 있을 때만 알림음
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
      if (st.open && !document.hidden) markVisibleRead();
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
    st.started = true; st.startedFor = uid;
    st.open = false; st.unread = 0; st.lastCallAt = 0; st.confirmId = null;
    st.error = '';
    if (!PREVIEW) { st.messages = []; st.members = []; st.online = new Set(); st.loaded = false; notifyPresenceChange(); }
    if (el.panel) el.panel.hidden = true;
    document.body.classList.remove('wc-scroll-lock');
    applyUnreadUI();
    updatePanelUI();
    renderMembers();
    renderMessages();
    if (!PREVIEW) loadLive();
  }
  function hardReset() {
    teardownLive();
    st.started = false; st.startedFor = null;
    st.open = false; st.unread = 0; st.lastCallAt = 0; st.confirmId = null;
    st.messages = []; st.members = []; st.online = new Set();
    st.loaded = false; st.loading = false; st.error = ''; st.busy = false;
    notifyPresenceChange();
    abortMic();
    closeCallModal();
    document.body.classList.remove('wc-scroll-lock');
    if (el.panel) el.panel.hidden = true;
    if (el.confirm) el.confirm.hidden = true;
    if (el.list) el.list.innerHTML = '';
    if (el.members) el.members.innerHTML = '';
    if (el.input) el.input.value = '';
    applyUnreadUI();
    updatePanelUI();
  }
  function onViewChange(view) {
    if (!el.root) return;
    var loggedIn = !!currentProfile && (view === 'portal' || view === 'adminDashboard');
    el.root.hidden = !loggedIn;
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
    // 상단 헤더 알림 버튼(포털 PC · 포털 모바일 · 어드민): 클릭하면 채팅 바로 열고 읽음 처리
    (el.topBtns || []).forEach(function (btn) { btn.addEventListener('click', onTopNotifyClick); });
    // 알림음 ON/OFF 토글
    if (el.soundBtn) el.soundBtn.addEventListener('click', function () {
      st.soundMuted = !st.soundMuted;
      saveSoundPref();
      updateSoundBtn();
      if (!st.soundMuted) unlockAudio();
    });
    // 영상 회의 버튼 (📹 — 입력창 맨 왼쪽) → 페이지 안 오버레이로 바로 입장
    if (el.videoBtn) el.videoBtn.addEventListener('click', startVideoCall);
    // 영상 회의 오버레이 버튼 (최대화/축소 · 나가기)
    if (el.callMaxBtn) el.callMaxBtn.addEventListener('click', function () {
      setCallMax(!(el.callModal && el.callModal.classList.contains('is-max')));
    });
    if (el.callCloseBtn) el.callCloseBtn.addEventListener('click', closeCallModal);
    // 음성 입력 버튼
    if (el.micBtn) el.micBtn.addEventListener('click', startMic);
    // 브라우저 자동재생 정책: 첫 상호작용에 AudioContext 잠금 해제
    ['pointerdown', 'touchstart', 'keydown'].forEach(function (evt) {
      document.addEventListener(evt, unlockAudio, { passive: true });
    });
    if (el.input) {
      el.input.addEventListener('input', function () { autosize(); updateSendState(); });
      el.input.addEventListener('keydown', function (ev) {
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          if (!el.send.disabled) handleSubmit();
        }
      });
    }
    if (el.form) el.form.addEventListener('submit', handleSubmit);
    if (el.list) el.list.addEventListener('click', function (ev) {
      // 호출 메시지의 '📹 영상 회의 참여하기' → 새 탭 대신 같은 오버레이로 입장
      var callLink = ev.target.closest ? ev.target.closest('a.wc-call-btn') : null;
      if (callLink) {
        if (ev.metaKey || ev.ctrlKey || ev.shiftKey || ev.altKey) return;   // 보조 클릭은 새 탭 열기 유지
        ev.preventDefault();
        var href = callLink.getAttribute('href') || '';
        if (CALL_URL_RE.test(href)) openCallModal(href);   // 화이트리스트 검증 통과 시에만 오픈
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
      if (!document.hidden && st.open) markVisibleRead();
    });
    document.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Escape') return;
      if (el.confirm && !el.confirm.hidden) { cancelDelete(); return; }
      if (isCallOpen()) return;   // 영상 회의 오버레이 중에는 뒤의 채팅 패널을 건드리지 않는다 (나가기는 버튼으로)
      if (st.open) closePanel();
    });
  }

  function init() {
    cacheEls();
    bindEvents();
    loadSoundPref();
    if (el.root) el.root.hidden = true;
    applyUnreadUI();
    updatePanelUI();
    updateMicUI();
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
    openCallModal: openCallModal,
    closeCallModal: closeCallModal,
    getOnlineIds: getOnlineIds,
    onPresenceChange: onPresenceChange,
    _preview: { injectIncoming: injectIncoming, simulateRead: simulateRead, playChime: playChime, state: st }
  };
})();
