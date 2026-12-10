/* service worker: アプリ本体をキャッシュして、オフラインでも開けるようにする。
 * 同じ配信元のファイルは「ネットワーク優先、だめならキャッシュ」。
 * GAS や Google への通信（別オリジン・GET 以外）には手を出さない。 */
var CACHE = 'ptp-app-v1.7.0';
var FILES = [
  './', 'index.html', 'app.css', 'detect.js', 'manifest.webmanifest', 'drug_list.json',
  'js/util.js', 'js/qr.js', 'js/exif.js', 'js/store.js', 'js/api.js', 'js/crops.js', 'js/annot.js', 'js/crop_worker.js', 'js/sync.js', 'js/labeler.js', 'js/app.js',
  'icons/icon-192.png', 'icons/icon-512.png', 'icons/apple-touch-icon.png'
];

self.addEventListener('install', function (e) {
  e.waitUntil(caches.open(CACHE).then(function (c) {
    // 1つ欠けても全体を失敗させない
    return Promise.all(FILES.map(function (f) { return c.add(f).catch(function () {}); }));
  }).then(function () { return self.skipWaiting(); }));
});

self.addEventListener('activate', function (e) {
  e.waitUntil(caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) { return k.indexOf('ptp-app-') === 0 && k !== CACHE; })
      .map(function (k) { return caches.delete(k); }));
  }).then(function () { return self.clients.claim(); }));
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  // ブラウザの HTTP キャッシュ（GitHub Pages は最大10分）に古い版が残らないよう、毎回サーバーに確認する
  e.respondWith(fetch(req.url, { cache: 'no-cache', credentials: 'same-origin' }).then(function (res) {
    if (res && res.ok) {
      var copy = res.clone();
      caches.open(CACHE).then(function (c) { c.put(req, copy); });
    }
    return res;
  }).catch(function () {
    return caches.match(req, { ignoreSearch: true }).then(function (hit) {
      if (hit) return hit;
      if (req.mode === 'navigate') return caches.match('index.html');
      return Response.error();
    });
  }));
});
