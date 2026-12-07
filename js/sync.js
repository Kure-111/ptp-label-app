/* 送信係。端末内の送信待ち列（IndexedDB）を見て、順に送る。window.PTP.sync */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});
  var U = PTP.util, api = PTP.api, store = PTP.store, settings = PTP.settings;
  var mkErr = api.mkErr;

  var CHUNK_B = 4 * 1024 * 1024;          // 256KiB の倍数（方式B）
  var CHUNK_A = 6 * 256 * 1024;           // 1.5MiB（方式A。base64 で約2MB）
  var running = { image: false, label: false, session: false };
  var progress = { photoId: null, ratio: 0 };
  var blocked = null;                      // {kind:'auth'|'locked', message}
  var timer = null;
  var sessionPromises = {};
  var lastEmit = 0;

  function now() { return Date.now(); }
  function backoff(count) { return Math.min(300, 5 * Math.pow(2, Math.max(0, count - 1))) * 1000; }
  function emitSoon() {
    var t = now();
    if (t - lastEmit > 120) { lastEmit = t; PTP.emit('sync', {}); }
  }

  // ------------------------------------------------------------ 正解 JSON（設計書 §4 + §14.3）
  function clampInt(v, lo, hi) { return Math.max(lo, Math.min(hi, Math.round(v))); }
  function buildLabelJson(p, sess) {
    var L = p.label;
    var objects = L.objects.map(function (o, i) {
      var x0 = clampInt(o.x0, 0, p.width), y0 = clampInt(o.y0, 0, p.height);
      var x1 = clampInt(o.x1, 0, p.width), y1 = clampInt(o.y1, 0, p.height);
      return {
        index: i + 1,
        name: o.name,
        name_source: o.nameSource,
        catalog_priority: o.nameSource === 'catalog' ? o.catalogPriority : null,
        bbox_xyxy: [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)],
        form: o.form,
        side: o.side,
        box_source: o.boxSource,
        confidence: '人手',
        note: o.note || ''
      };
    });
    return {
      schema_version: 1,
      image: 'images/' + p.photoId + '.jpg',
      width: p.width,
      height: p.height,
      coord_space: 'exif_oriented',
      order_rule: '上段右→左、下段右→左',
      photo_id: p.photoId,
      session_id: sess.remoteId,
      purpose: sess.purpose,
      captured_at: p.capturedAt,
      labeled_at: L.labeledAt,
      photographer: sess.photographer,
      device: navigator.userAgent.slice(0, 300),
      source_sha256: p.sha256,
      no_personal_info_confirmed: true,
      exif_orientation: p.orientation,
      raw_width: p.rawWidth,
      raw_height: p.rawHeight,
      size_check: p.sizeCheck,
      app_version: PTP.VERSION,
      objects: objects
    };
  }
  function buildSessionJson(s) {
    var n = store.photos().filter(function (p) { return p.sessionKey === s.key; }).length;
    return {
      schema_version: 1,
      session_id: s.remoteId,
      purpose: s.purpose,
      photographer: s.photographer,
      device_id: settings.get().deviceId,
      device: navigator.userAgent.slice(0, 300),
      started_at: s.startedAt,
      ended_at: s.endedAt || null,
      photo_count: n,
      app_version: PTP.VERSION
    };
  }

  // ------------------------------------------------------------ セッション登録
  function ensureRemote(key) {
    var s = store.session(key);
    if (!s) return Promise.reject(mkErr('server', 'セッションが端末内にありません。'));
    if (s.remoteId) return Promise.resolve(s);
    if (sessionPromises[key]) return sessionPromises[key];
    var pr = api.call('startSession', {
      purpose: s.purpose, photographer: s.photographer, deviceId: settings.get().deviceId,
      device: navigator.userAgent.slice(0, 300), startedAt: s.startedAt, clientKey: s.key, appVersion: PTP.VERSION
    }).then(function (r) {
      s.remoteId = r.sessionId;
      return store.saveSession(s);
    }).then(function (x) { delete sessionPromises[key]; return x; }, function (e) { delete sessionPromises[key]; throw e; });
    sessionPromises[key] = pr;
    return pr;
  }

  // ------------------------------------------------------------ 画像
  function setProgress(p, ratio) {
    progress.photoId = p.photoId;
    progress.ratio = Math.max(0, Math.min(1, ratio));
    emitSoon();
  }

  /**
   * 直接 PUT が失敗したとき、通信断か CORS 等かを区別する。
   * 一時的な通信断で方式Aに固定されないよう、「この GAS で直接 PUT が一度でも通ったことがある」なら通信断とみなし、
   * 一度も通ったことがない場合も、2回続けて失敗し、かつ GAS には届くときだけ CORS 等と判断する。
   */
  function classify(e, p) {
    if (e.kind !== 'net' || e.status !== 0) return Promise.resolve(e);
    if (navigator.onLine === false) return Promise.resolve(e);
    var s = settings.get();
    if (s.bOkFor === s.gasUrl) return Promise.resolve(e);
    p.img.corsSuspect = (p.img.corsSuspect || 0) + 1;
    if (p.img.corsSuspect < 2) return store.savePhoto(p).then(function () { return e; });
    return api.call('ping', {}, { timeoutMs: 15000 }).then(function () {
      return mkErr('cors', 'Google への直接送信が受け付けられません（方式Bが使えません）。');
    }, function () { return e; });
  }
  function noteBOk(p) {
    var s = settings.get();
    p.img.corsSuspect = 0;
    if (s.bOkFor !== s.gasUrl) settings.set({ bOkFor: s.gasUrl });
  }

  function putStatus(u, total) {
    return api.put(u.uri, null, { 'Content-Range': 'bytes */' + total }, null, 30000);
  }

  function uploadB(p, blob, sess) {
    var u = p.img, total = blob.size;
    if (u.method !== 'B') { u.method = 'B'; u.uri = null; u.offset = 0; }
    var stalls = 0;

    function create() {
      return api.call('createUploadSession', {
        purpose: sess.purpose, sessionId: sess.remoteId, photoId: p.photoId, size: total, origin: location.origin
      }).then(function (r) {
        if (r.alreadyUploaded) { u.state = 'sent'; return store.savePhoto(p).then(function () { return true; }); }
        u.uri = r.uri; u.offset = 0; u.state = 'uploading'; u.startedAt = now();
        return store.savePhoto(p).then(function () { return false; });
      });
    }

    function loop() {
      if (u.offset >= total) { u.state = 'sent'; return store.savePhoto(p); }
      var start = u.offset, end = Math.min(start + CHUNK_B, total);
      return api.put(u.uri, blob.slice(start, end),
        { 'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + total },
        function (loaded) { setProgress(p, (start + loaded) / total); }
      ).then(function (r) {
        noteBOk(p);
        if (r.status === 200 || r.status === 201) { u.offset = total; return store.savePhoto(p).then(loop); }
        if (r.status === 308) {
          var got = api.parseRange(r.range);
          u.offset = got != null ? got : end;       // Range が読めないときは、送ったかけらが全部届いたと見なす
          if (u.offset <= start) { if (++stalls > 2) throw mkErr('server', '送信が進みません。'); }
          return store.savePhoto(p).then(loop);
        }
        if (r.status === 404 || r.status === 410) {
          u.uri = null; u.offset = 0;
          return store.savePhoto(p).then(function () { throw mkErr('net', '送り先の期限が切れました。作り直します。'); });
        }
        throw mkErr('server', '送信が HTTP ' + r.status + ' で拒否されました。');
      }, function (e) { return classify(e, p).then(function (e2) { throw e2; }); });
    }

    function resume() {
      // 途中まで送ったセッションがあれば、どこまで届いたかを問い合わせる
      return putStatus(u, total).then(function (r) {
        noteBOk(p);
        if (r.status === 200 || r.status === 201) { u.offset = total; u.state = 'sent'; return store.savePhoto(p).then(function () { return 'done'; }); }
        if (r.status === 308) {
          var got = api.parseRange(r.range);
          if (got == null) { u.uri = null; u.offset = 0; return 'fresh'; }   // 読めない → 最初から
          u.offset = got; return 'go';
        }
        u.uri = null; u.offset = 0; return 'fresh';
      }, function (e) { return classify(e, p).then(function (e2) { throw e2; }); });
    }

    var first = u.uri ? resume() : Promise.resolve('fresh');
    return first.then(function (mode) {
      if (mode === 'done') return null;
      if (mode === 'fresh') return create().then(function (already) { return already ? null : loop(); });
      return loop();
    });
  }

  function uploadA(p, blob, sess) {
    var u = p.img, total = blob.size;
    if (u.method !== 'A') { u.method = 'A'; u.uri = null; u.offset = 0; }
    u.state = 'uploading';
    var lost = 0, stalls = 0;
    function loop() {
      if (u.offset >= total) { u.state = 'sent'; return store.savePhoto(p); }
      var start = u.offset, end = Math.min(start + CHUNK_A, total);
      return api.blobToBase64(blob.slice(start, end)).then(function (data) {
        return api.call('uploadBase64', {
          purpose: sess.purpose, sessionId: sess.remoteId, photoId: p.photoId, total: total, offset: start, data: data
        }, { timeoutMs: 120000 });
      }).then(function (r) {
        if (r.done) { u.offset = total; }
        else {
          u.offset = r.received;
          if (u.offset <= start && ++stalls > 2) throw mkErr('server', '送信が進みません。');
        }
        setProgress(p, u.offset / total);
        return store.savePhoto(p).then(loop);
      }, function (e) {
        if (e.kind === 'session_lost' && ++lost <= 3) {
          u.offset = 0;
          return store.savePhoto(p).then(loop);
        }
        throw e;
      });
    }
    return loop();
  }

  function processImage(p) {
    var sess, blob;
    return ensureRemote(p.sessionKey).then(function (s) {
      sess = s;
      return store.getBlob(p.photoId);
    }).then(function (b) {
      blob = b;
      if (!blob) throw mkErr('server', '端末内に写真の原本がありません。');
      if (p.img.state === 'sent') return null;
      setProgress(p, p.img.offset ? p.img.offset / blob.size : 0);
      if (settings.effectiveMethod() === 'B') {
        return uploadB(p, blob, sess).catch(function (e) {
          if (e.kind === 'cors' && settings.get().method === 'auto') {
            settings.set({ learnedMethod: 'A', learnedFor: settings.get().gasUrl });
            p.img.uri = null; p.img.offset = 0; p.img.method = null;
            return uploadA(p, blob, sess);
          }
          throw e;
        });
      }
      return uploadA(p, blob, sess);
    }).then(function () {
      return api.call('verifyFile', { purpose: sess.purpose, sessionId: sess.remoteId, photoId: p.photoId, kind: 'image' });
    }).then(function (v) {
      if (v.exists && Number(v.size) === blob.size) {
        p.img.state = 'verified'; p.img.verifiedAt = now(); p.err = null;
        return store.savePhoto(p);
      }
      p.img.state = 'queued'; p.img.uri = null; p.img.offset = 0;
      return store.savePhoto(p).then(function () {
        throw mkErr('server', '到着確認で大きさが合いませんでした。送り直します。');
      });
    }).then(function () {
      progress.photoId = null;
      return sweepOne(p);
    });
  }

  /** 到着確認済みの原本は、設定がオンなら端末から消す */
  function sweepOne(p) {
    if (p.img.state === 'verified' && !p.blobDeleted && settings.get().autoDelete) {
      return store.deleteBlob(p.photoId).then(function () {
        p.blobDeleted = true;
        return store.savePhoto(p);
      });
    }
    return Promise.resolve();
  }
  function sweep() {
    return store.photos().reduce(function (pr, p) { return pr.then(function () { return sweepOne(p); }); }, Promise.resolve());
  }

  // ------------------------------------------------------------ 正解 JSON・セッション
  function processLabel(p) {
    var sess, text, ver = p.labelVersion;
    return ensureRemote(p.sessionKey).then(function (s) {
      sess = s;
      text = JSON.stringify(buildLabelJson(p, sess), null, 2);
      return api.call('saveLabel', { purpose: sess.purpose, sessionId: sess.remoteId, photoId: p.photoId, json: text });
    }).then(function () {
      return api.call('verifyFile', { purpose: sess.purpose, sessionId: sess.remoteId, photoId: p.photoId, kind: 'label' });
    }).then(function (v) {
      if (!v.exists || Number(v.size) !== U.utf8Len(text)) throw mkErr('server', '正解JSONの到着確認で大きさが合いませんでした。');
      p.labelSentVersion = ver;
      p.labelState = (p.labelVersion === ver) ? 'verified' : 'pending';
      p.labelErr = null;
      return store.savePhoto(p);
    });
  }

  function processSession(s) {
    return ensureRemote(s.key).then(function (r) {
      var text = JSON.stringify(buildSessionJson(r), null, 2);
      return api.call('saveSessionJson', { purpose: r.purpose, sessionId: r.remoteId, json: text }).then(function () {
        r.endSent = true;
        return store.saveSession(r);
      });
    });
  }

  // ------------------------------------------------------------ 順番決め・ループ
  function ready(err) { return !err || err.nextAt <= now(); }
  function oldestFirst() { return store.photos().slice().reverse(); }
  function pickImage() {
    return oldestFirst().find(function (p) { return p.img.state !== 'verified' && ready(p.err); }) || null;
  }
  function pickLabel() {
    return oldestFirst().find(function (p) {
      return p.label && p.img.state === 'verified' && p.labelVersion > p.labelSentVersion && ready(p.labelErr);
    }) || null;
  }
  function pickSession() {
    return store.sessions().find(function (s) { return s.endedAt && !s.endSent && (!s.err || s.err.nextAt <= now()); }) || null;
  }

  function handleError(target, field, e, save) {
    if (e.kind === 'config') return Promise.resolve();
    if (e.kind === 'auth') {
      blocked = { kind: 'auth', message: e.message };
      return Promise.resolve();
    }
    var prev = target[field];
    var count = (prev ? prev.count : 0) + 1;
    var wait = e.kind === 'locked' ? 10 * 60 * 1000 : backoff(count);
    target[field] = { kind: e.kind, message: e.message, count: count, nextAt: now() + wait, at: now() };
    return save(target);
  }

  function pump(kind) {
    if (running[kind]) return;
    if (!settings.configured() || blocked) return;
    if (navigator.onLine === false) return;
    var task = kind === 'image' ? pickImage() : kind === 'label' ? pickLabel() : pickSession();
    if (!task) return;
    running[kind] = true;
    var run, field, save;
    if (kind === 'image') { run = processImage; field = 'err'; save = store.savePhoto; }
    else if (kind === 'label') { run = processLabel; field = 'labelErr'; save = store.savePhoto; }
    else { run = processSession; field = 'err'; save = store.saveSession; }
    run(task).then(null, function (e) {
      if (kind === 'image' && progress.photoId === task.photoId) progress.photoId = null;
      return handleError(task, field, e, save);
    }).then(function () {
      running[kind] = false;
      PTP.emit('sync', {});
      pump(kind);
      scheduleNext();
    }, function () {
      running[kind] = false;
    });
  }

  function scheduleNext() {
    if (timer) { clearTimeout(timer); timer = null; }
    var t = Infinity;
    store.photos().forEach(function (p) {
      if (p.err && p.img.state !== 'verified') t = Math.min(t, p.err.nextAt);
      if (p.labelErr && p.labelVersion > p.labelSentVersion) t = Math.min(t, p.labelErr.nextAt);
    });
    store.sessions().forEach(function (s) { if (s.err && !s.endSent) t = Math.min(t, s.err.nextAt); });
    if (t !== Infinity) {
      timer = setTimeout(kick, Math.max(500, t - now() + 100));
    }
  }

  /** 送信を進める。force=true なら失敗後の待ち時間を無視して今すぐ試す（auth は除く） */
  function kick(force) {
    if (force === true) {
      store.photos().forEach(function (p) {
        if (p.err) p.err.nextAt = 0;
        if (p.labelErr) p.labelErr.nextAt = 0;
      });
      store.sessions().forEach(function (s) { if (s.err) s.err.nextAt = 0; });
      if (blocked && blocked.kind !== 'auth') blocked = null;
    }
    pump('image'); pump('label'); pump('session');
    sweep();
    PTP.emit('sync', {});
  }

  function summary() {
    var photos = store.photos();
    var sent = 0, pending = 0, failed = 0, bytesTotal = 0, bytesSent = 0, labelsPending = 0;
    photos.forEach(function (p) {
      var imgOk = p.img.state === 'verified';
      bytesTotal += p.size;
      if (imgOk) { sent++; bytesSent += p.size; }
      else {
        pending++;
        var cur = (progress.photoId === p.photoId) ? progress.ratio * p.size : (p.img.offset || 0);
        bytesSent += Math.min(p.size, cur);
        if (p.err) failed++;
      }
      if (p.label) {
        if (p.labelVersion > p.labelSentVersion) { labelsPending++; if (p.labelErr) failed++; }
      }
    });
    return {
      photos: photos.length, sent: sent, pending: pending, labelsPending: labelsPending, failed: failed,
      bytesTotal: bytesTotal, bytesSent: bytesSent,
      unsent: pending + labelsPending,
      current: progress.photoId ? { photoId: progress.photoId, ratio: progress.ratio } : null,
      blocked: blocked, online: navigator.onLine !== false, configured: settings.configured(),
      method: settings.effectiveMethod()
    };
  }

  PTP.on('settings', function () { blocked = null; kick(true); });
  window.addEventListener('online', function () { kick(true); });
  window.addEventListener('offline', function () { PTP.emit('sync', {}); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') kick(true); });
  setInterval(function () { kick(false); }, 20000);

  PTP.sync = { kick: kick, summary: summary, buildLabelJson: buildLabelJson, buildSessionJson: buildSessionJson, ensureRemote: ensureRemote };
})();
