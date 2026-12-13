/* 端末内の保存（IndexedDB）と設定（localStorage）。window.PTP.store / PTP.settings */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});
  var U = PTP.util;

  // ------------------------------------------------------------ 設定
  var SKEY = 'ptp.settings.v1';
  // 研究者の GAS（API）。URL は秘密ではない（合言葉で守る）ので既定値として固定する。
  var DEFAULT_GAS_URL = 'https://script.google.com/macros/s/AKfycbyB--3upUVedts9tX8D7E31Smw_NlZnSZRH9UTRDK_9ZcKlJ6vW2iVEj4pMm3OnMKyRTw/exec';
  var defaults = {
    gasUrl: DEFAULT_GAS_URL, pass: '', photographer: '', autoDelete: false,
    method: 'auto',          // auto | B | A
    learnedMethod: null,     // auto のとき、この GAS では A が必要と分かった場合に 'A'
    learnedFor: '',          // learnedMethod を学んだ GAS URL
    bOkFor: '',              // 直接 PUT が一度でも通った GAS URL（通信断を CORS と取り違えないため）
    deviceId: '', activeSession: null, recent: [], lastForm: 'フル', lastSide: '表', lastLabels: [], lastPurpose: null
  };
  var cache = null;
  function load() {
    var o = {};
    try { o = JSON.parse(localStorage.getItem(SKEY) || '{}') || {}; } catch (e) { o = {}; }
    cache = Object.assign({}, defaults, o);
    // 1.9.1以前は自動削除が既定だった。更新時も送信キュー再開前に一度だけ解除する。
    if (!cache.originalRetentionV1) {
      cache.autoDelete = false;
      cache.originalRetentionV1 = true;
      persist();
    }
    if (!cache.gasUrl) cache.gasUrl = DEFAULT_GAS_URL;
    if (!cache.deviceId) {
      cache.deviceId = U.randHex(4);
      persist();
    }
    return cache;
  }
  function persist() {
    try { localStorage.setItem(SKEY, JSON.stringify(cache)); } catch (e) { /* 容量・プライベートモード */ }
  }
  var settings = {
    get: function () { return cache || load(); },
    set: function (patch, opts) {
      var s = settings.get();
      Object.assign(s, patch);
      persist();
      if (!(opts && opts.silent)) PTP.emit('settings', s);
      return s;
    },
    configured: function () {
      var s = settings.get();
      return !!(s.gasUrl && s.pass);
    },
    /** 送信に使う方式。A/B 固定か、自動（学習済みならそれ）。 */
    effectiveMethod: function () {
      var s = settings.get();
      if (s.method === 'A' || s.method === 'B') return s.method;
      if (s.learnedMethod && s.learnedFor === s.gasUrl) return s.learnedMethod;
      return 'B';
    },
    /** 1 日ごとの連番（端末内）。写真ID の連番に使う */
    nextSeq: function (dayKey) {
      var k = 'ptp.seq.' + dayKey;
      var n = 0;
      try { n = parseInt(localStorage.getItem(k) || '0', 10) || 0; } catch (e) { n = 0; }
      n += 1;
      try { localStorage.setItem(k, String(n)); } catch (e) { /* 無視 */ }
      return n;
    }
  };

  // ------------------------------------------------------------ IndexedDB
  var DB_NAME = 'ptp-capture';
  var dbp = null;
  function open() {
    if (dbp) return dbp;
    dbp = new Promise(function (resolve, reject) {
      var req = indexedDB.open(DB_NAME, 3);
      req.onupgradeneeded = function (ev) {
        var db = req.result;
        if (ev.oldVersion < 1) {
          db.createObjectStore('photos', { keyPath: 'photoId' });   // 撮影ごとのメタ（小さい）
          db.createObjectStore('blobs', { keyPath: 'photoId' });    // JPEG 原本
          db.createObjectStore('views', { keyPath: 'photoId' });    // ラベル付け用の縮小画像
          db.createObjectStore('sessions', { keyPath: 'key' });
        }
        if (ev.oldVersion < 2) {
          db.createObjectStore('crops', { keyPath: 'key' });        // 送信待ちの切り出し PNG
        }
        if (ev.oldVersion < 3) {
          db.createObjectStore('annots', { keyPath: 'photoId' });   // 送信待ちの枠つき画像（複数評価用。JPEG。v1.7.0）
        }
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error); };
    });
    return dbp;
  }
  function tx(store, mode, fn) {
    return open().then(function (db) {
      return new Promise(function (resolve, reject) {
        var t = db.transaction(store, mode);
        var res;
        var r = fn(t.objectStore(store));
        if (r && 'onsuccess' in r) r.onsuccess = function () { res = r.result; };
        t.oncomplete = function () { resolve(res); };
        // Safari ではリクエストの error が先に伝播し、この時点の t.error は null の場合がある。
        var requestError;
        t.onerror = function (event) { requestError = event.target && event.target.error; };
        t.onabort = function () { reject(requestError || t.error || new Error('端末内の保存処理が中断されました。')); };
      });
    });
  }

  // メモリ上のメタ一覧（画面表示を速くする）
  var photos = new Map();
  var sessions = new Map();
  var ready = false;

  var store = {
    init: function () {
      return open().then(function () {
        return Promise.all([tx('photos', 'readonly', function (s) { return s.getAll(); }),
                            tx('sessions', 'readonly', function (s) { return s.getAll(); })]);
      }).then(function (r) {
        // 旧い用途名（評価用）で端末内に残っているデータは、複数評価用 として扱う。
        // 切り出しのファイル名は GAS が通し番号を振って決める（v1.5.0）。旧構造の名前は捨てて、送るときに付け直す
        r[0].forEach(function (p) {
          p.purpose = p.purpose ? U.normPurpose(p.purpose) : null;   // v1.6.0: 撮影のときは用途が無い（保存で選ぶ）
          // ドライブに何かを送った可能性がある用途（v1.6.0 の sentPurpose）。古い端末データは、送信の跡があればその用途とみなす
          if (p.sentPurpose === undefined) {
            var started = p.img && (p.img.state !== 'queued' || p.img.uri || p.img.offset);
            p.sentPurpose = (p.purpose && !U.isRetiredPurpose(p.purpose) && (started || p.err || p.labelSentVersion >= 0)) ? p.purpose : null;
          }
          (p.crops || []).forEach(function (c) { c.file = U.normCropFile(c.file); });
          photos.set(p.photoId, p);
        });
        // セッション情報はドライブに送らなくなった（v1.5.0）。終えたセッションは「送信済み」として扱う
        r[1].forEach(function (s) {
          s.purpose = s.purpose ? U.normPurpose(s.purpose) : null;
          if (s.endedAt) s.endSent = true;
          if (!s.remoteId) s.remoteId = s.startedAt ? s.startedAt.replace(/[-:]/g, '').replace('T', '_').slice(0, 15) : s.key;
          sessions.set(s.key, s);
        });
        ready = true;
      });
    },
    photos: function () { return Array.from(photos.values()).sort(function (a, b) { return b.createdAt - a.createdAt; }); },
    photo: function (id) { return photos.get(id) || null; },
    sessions: function () { return Array.from(sessions.values()).sort(function (a, b) { return b.startedMs - a.startedMs; }); },
    session: function (key) { return sessions.get(key) || null; },

    // 原本と復旧用メタデータは一緒に確定する。既存ストアをそのまま使う。
    addOriginal: function (p, blob) {
      return open().then(function (db) {
        return new Promise(function (resolve, reject) {
          var t = db.transaction(['blobs', 'photos'], 'readwrite');
          t.onabort = function () { reject(t.error || new Error('abort')); };
          t.oncomplete = function () { photos.set(p.photoId, p); resolve(); };
          try {
            t.objectStore('blobs').add({ photoId: p.photoId, blob: blob });
            t.objectStore('photos').add(p);
          } catch (e) { t.abort(); reject(e); }
        });
      });
    },
    savePhoto: function (p) {
      photos.set(p.photoId, p);
      return tx('photos', 'readwrite', function (s) { return s.put(p); }).catch(function (err) {
        // 再起動後に読み出した Blob を再保存できない場合も、送信位置と正解は記録する。
        // 原本と表示用画像は別ストアに残し、メモリ上のサムネイルも維持する。
        if (!p.thumb || (err && err.name === 'ConstraintError')) throw err;
        return tx('photos', 'readwrite', function (s) {
          return s.put(Object.assign({}, p, { thumb: null }));
        });
      }).then(function () {
        PTP.emit('photos', { photoId: p.photoId });
        return p;
      });
    },
    saveSession: function (s) {
      sessions.set(s.key, s);
      return tx('sessions', 'readwrite', function (st) { return st.put(s); }).then(function () {
        PTP.emit('sessions', { key: s.key });
        return s;
      });
    },
    putBlob: function (photoId, blob) {
      return tx('blobs', 'readwrite', function (s) { return s.put({ photoId: photoId, blob: blob }); });
    },
    getBlob: function (photoId) {
      return tx('blobs', 'readonly', function (s) { return s.get(photoId); }).then(function (r) { return r ? r.blob : null; });
    },
    hasBlob: function (photoId) {
      return tx('blobs', 'readonly', function (s) { return s.getKey ? s.getKey(photoId) : s.get(photoId); }).then(function (r) { return r !== undefined; });
    },
    deleteBlob: function (photoId) {
      return tx('blobs', 'readwrite', function (s) { return s.delete(photoId); });
    },
    putView: function (photoId, blob) {
      return tx('views', 'readwrite', function (s) { return s.put({ photoId: photoId, blob: blob }); });
    },
    getView: function (photoId) {
      return tx('views', 'readonly', function (s) { return s.get(photoId); }).then(function (r) { return r ? r.blob : null; });
    },
    putCrop: function (key, blob) {
      return tx('crops', 'readwrite', function (s) { return s.put({ key: key, blob: blob }); });
    },
    putCrops: function (entries) {
      if (!entries || !entries.length) return Promise.resolve();
      return tx('crops', 'readwrite', function (s) {
        for (var i = 0; i < entries.length; i++) s.put({ key: entries[i].key, blob: entries[i].blob });
      });
    },
    putAnnot: function (photoId, blob) {
      return tx('annots', 'readwrite', function (s) { return s.put({ photoId: photoId, blob: blob }); });
    },
    getAnnot: function (photoId) {
      return tx('annots', 'readonly', function (s) { return s.get(photoId); }).then(function (r) { return r ? r.blob : null; });
    },
    deleteAnnot: function (photoId) {
      return tx('annots', 'readwrite', function (s) { return s.delete(photoId); });
    },
    getCrop: function (key) {
      return tx('crops', 'readonly', function (s) { return s.get(key); }).then(function (r) { return r ? r.blob : null; });
    },
    deleteCrop: function (key) {
      return tx('crops', 'readwrite', function (s) { return s.delete(key); });
    },
    deleteCrops: function (keys) {
      if (!keys || !keys.length) return Promise.resolve();
      return tx('crops', 'readwrite', function (s) {
        for (var i = 0; i < keys.length; i++) s.delete(keys[i]);
      });
    }
  };

  settings.DEFAULT_GAS_URL = DEFAULT_GAS_URL;
  PTP.settings = settings;
  PTP.store = store;
  settings.get();
})();
