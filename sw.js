/* ============================================================================
   WONIL PROJECT — Service Worker (PWA + 꺼진 화면 웹 푸시)
   ----------------------------------------------------------------------------
   · /sw.js : 사이트 루트 스코프('/')로 등록된다.
   · push : Supabase Edge Function send-call-push 가 보낸 JSON
            { title, body, roomId, callerName, url } 을 OS 알림으로 띄운다.
              → 폰 화면이 꺼져 있거나 브라우저가 닫혀 있어도 소리·진동과 함께 도착
              → 알림을 탭하면 이미 열린 wonilpro.com 탭으로 포커스 + 해당 방 입장 메시지,
                열린 탭이 없으면 '/?join=<roomId>' 로 새 창을 연다.
   · 캐시/오프라인 저장 없음 (자료는 항상 서버에서, 인증은 앱이 처리).
   ========================================================================== */
'use strict';

var ICON_URL = '/assets/icon-192.png';
var BADGE_URL = '/assets/icon-192.png';
var CALL_ROOM_RE = /^WonilRoom-[A-Za-z0-9_-]{8,40}$/;
var DEFAULT_TITLE = 'WONIL PROJECT 영상 회의';
var DEFAULT_BODY = '영상 회의가 시작되었어요. 탭해서 바로 참여하세요.';

self.addEventListener('install', function (event) {
  // 새 서비스 워커를 기다리지 않고 바로 활성화
  try { self.skipWaiting(); } catch (e) { /* noop */ }
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    (typeof self.clients.claim === 'function' ? self.clients.claim() : Promise.resolve())
      .catch(function () { /* noop */ })
  );
});

function buildJoinUrl(roomId, fallback) {
  if (CALL_ROOM_RE.test(roomId)) {
    try { return new URL('/?join=' + encodeURIComponent(roomId), self.location.origin).href; }
    catch (e) { return '/?join=' + encodeURIComponent(roomId); }
  }
  if (typeof fallback === 'string' && fallback.charAt(0) === '/' && fallback.charAt(1) !== '/') {
    try { return new URL(fallback, self.location.origin).href; }
    catch (e) { return fallback; }
  }
  return self.location.origin + '/';
}

self.addEventListener('push', function (event) {
  var data = {};
  try {
    data = event.data ? event.data.json() : {};
  } catch (e) {
    data = { body: event.data ? event.data.text() : '' };
  }
  if (!data || typeof data !== 'object') data = {};

  var roomId = typeof data.roomId === 'string' ? data.roomId : '';
  var validRoom = CALL_ROOM_RE.test(roomId) ? roomId : '';
  var title = (typeof data.title === 'string' && data.title.trim()) ? data.title.trim() : DEFAULT_TITLE;
  var body = (typeof data.body === 'string' && data.body.trim()) ? data.body.trim() : DEFAULT_BODY;
  // data.url 은 사이트 안 상대 경로('/?join=WonilRoom-...') — 알림 탭 시 self.location.origin 기준으로 연다
  var dataUrl = validRoom
    ? ('/?join=' + encodeURIComponent(validRoom))
    : (typeof data.url === 'string' && data.url.charAt(0) === '/' && data.url.charAt(1) !== '/' ? data.url : '/');

  var options = {
    body: body,
    icon: ICON_URL,
    badge: BADGE_URL,
    tag: validRoom ? ('wonil-call-' + validRoom) : 'wonil-call',
    renotify: true,
    requireInteraction: true,
    vibrate: [250, 120, 250, 120, 400],
    data: { url: dataUrl, roomId: validRoom },
    actions: [{ action: 'join', title: '영상 회의 참여' }],
    silent: false
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

self.addEventListener('notificationclick', function (event) {
  var notification = event.notification || {};
  var data = notification.data || {};
  try { notification.close(); } catch (e) { /* noop */ }
  var roomId = typeof data.roomId === 'string' && CALL_ROOM_RE.test(data.roomId) ? data.roomId : '';
  var url = buildJoinUrl(roomId, (typeof data.url === 'string' && data.url) ? data.url : '/');

  event.waitUntil((async function () {
    var origin = self.location.origin;
    var clientList = [];
    try {
      clientList = (await self.clients.matchAll({ type: 'window', includeUncontrolled: true })) || [];
    } catch (e) {
      clientList = [];
    }

    // 이미 열린 https://wonilpro.com/ 탭이 있으면 포커스 + 방 입장 메시지
    for (var i = 0; i < clientList.length; i++) {
      var client = clientList[i];
      try {
        var clientUrl = new URL(client.url);
        if (clientUrl.origin !== origin) continue;
        var target = client;
        if (typeof client.focus === 'function') {
          try {
            var focused = await client.focus();
            if (focused) target = focused;
          } catch (e) { /* focus 실패해도 postMessage 는 보낸다 */ }
        }
        if (roomId && typeof target.postMessage === 'function') {
          target.postMessage({ type: 'wonil-join-call', roomId: roomId });
        } else if (typeof target.navigate === 'function') {
          try { await target.navigate(url); } catch (e) { /* noop */ }
        }
        return;
      } catch (e) { /* 다음 창 확인 */ }
    }

    // 열린 탭이 없으면 새 창으로 입장 URL 열기
    if (self.clients && typeof self.clients.openWindow === 'function') {
      try { await self.clients.openWindow(url); } catch (e) { /* noop */ }
    }
  })());
});
