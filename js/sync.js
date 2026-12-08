/* 送信係。端末内の送信待ち列（IndexedDB）を見て、順に送る。window.PTP.sync */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});
  var U = PTP.util, api = PTP.api, store = PTP.store, settings = PTP.settings;
  var mkErr = api.mkErr;

  var CHUNK_B = 4 * 1024 * 1024;          // 256KiB の倍数（方式B）
  var CHUNK_A = 6 * 256 * 1024;           // 1.5MiB（方式A。base64 で約2MB）
  var running = { image: false, label: false, crop: 0, session: false };
  var inFlightCrops = new Set();          // 並列送信中の切り出し key
  var trashingPhotos = new Set();         // trashStep 実行中の photoId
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
  /** 切り出しの状態（正解JSONの crop_status）: sent | pending | skipped_too_large | skipped_no_original | skipped_error | not_made */
  function cropStatusOf(c) {
    if (!c) return 'not_made';
    if (c.state === 'verified') return 'sent';
    if (c.state === 'skipped') return c.status;
    return 'pending';
  }
  function cropTerminal(c) { return c.state === 'verified' || c.state === 'skipped'; }
  function cropsOf(p) { return p.crops || []; }
  function cropsLeft(p) { return cropsOf(p).filter(function (c) { return !cropTerminal(c); }).length; }
  function cropsWork(p) { return cropsLeft(p) > 0 || !!(p.cropTrash && p.cropTrash.length); }
  /** 送った JSON に入っていた切り出しの状態と、いまの状態が違うか（切り出しが終わったら、drive_id 入りでもう一度送る） */
  function cropSig(p) {
    return cropsOf(p).map(function (c) { return c.state + ':' + c.status + ':' + (c.driveId || ''); }).join('|');
  }
  function labelPending(p) {
    if (!p.label) return false;
    if (p.labelVersion > p.labelSentVersion) return true;
    return cropsLeft(p) === 0 && !(p.cropTrash && p.cropTrash.length) && cropSig(p) !== p.labelSentCropSig;
  }

  function buildLabelJson(p, sess) {
    var L = p.label;
    var objects = L.objects.map(function (o, i) {
      var c = cropsOf(p)[i];
      return {
        index: i + 1,
        name: o.name,
        name_source: o.nameSource,
        catalog_priority: o.nameSource === 'catalog' ? o.catalogPriority : null,
        bbox_xyxy: U.bboxInt(o, p.width, p.height),
        form: o.form,
        side: o.side,
        box_source: o.boxSource,
        confidence: '人手',
        crop_file: c ? U.normCropFile(c.file) : U.cropRelPath(o, p.purpose, p.photoId, i + 1),
        crop_drive_id: c && c.state === 'verified' ? c.driveId : null,
        crop_status: cropStatusOf(c),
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
      purpose: U.normPurpose(sess.purpose),
      scene: U.sceneOf(sess.purpose),
      captured_at: p.capturedAt,
      labeled_at: L.labeledAt,
      photographer: sess.photographer || '',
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
      purpose: U.normPurpose(s.purpose),
      photographer: s.photographer || '',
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
      purpose: U.normPurpose(s.purpose), photographer: s.photographer || '', deviceId: settings.get().deviceId,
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
   * T は送る物（写真または切り出し）の「送信の窓口」: {u: 状態(uri/offset/method/state/corsSuspect), save(), create(total), callA(offset,total,data), progress(ratio)}
   */
  function classify(e, T) {
    if (e.kind !== 'net' || e.status !== 0) return Promise.resolve(e);
    if (navigator.onLine === false) return Promise.resolve(e);
    var s = settings.get();
    if (s.bOkFor === s.gasUrl) return Promise.resolve(e);
    T.u.corsSuspect = (T.u.corsSuspect || 0) + 1;
    if (T.u.corsSuspect < 2) return T.save().then(function () { return e; });
    return api.call('ping', {}, { timeoutMs: 15000 }).then(function () {
      return mkErr('cors', 'Google への直接送信が受け付けられません（方式Bが使えません）。');
    }, function () { return e; });
  }
  function noteBOk(T) {
    var s = settings.get();
    T.u.corsSuspect = 0;
    if (s.bOkFor !== s.gasUrl) settings.set({ bOkFor: s.gasUrl });
  }

  function putStatus(u, total) {
    return api.put(u.uri, null, { 'Content-Range': 'bytes */' + total }, null, 30000);
  }

  function uploadB(T, blob) {
    var u = T.u, total = blob.size;
    if (u.method !== 'B') { u.method = 'B'; u.uri = null; u.offset = 0; }
    var stalls = 0;

    function create() {
      return T.create(total).then(function (r) {
        if (r.alreadyUploaded) { u.state = 'sent'; return T.save().then(function () { return true; }); }
        u.uri = r.uri; u.offset = 0; u.state = 'uploading'; u.startedAt = now();
        return T.save().then(function () { return false; });
      });
    }

    function loop() {
      if (u.offset >= total) { u.state = 'sent'; return T.save(); }
      var start = u.offset, end = Math.min(start + CHUNK_B, total);
      return api.put(u.uri, blob.slice(start, end),
        { 'Content-Range': 'bytes ' + start + '-' + (end - 1) + '/' + total },
        function (loaded) { T.progress((start + loaded) / total); }
      ).then(function (r) {
        noteBOk(T);
        if (r.status === 200 || r.status === 201) { u.offset = total; return T.save().then(loop); }
        if (r.status === 308) {
          var got = api.parseRange(r.range);
          u.offset = got != null ? got : end;       // Range が読めないときは、送ったかけらが全部届いたと見なす
          if (u.offset <= start) { if (++stalls > 2) throw mkErr('server', '送信が進みません。'); }
          return T.save().then(loop);
        }
        if (r.status === 404 || r.status === 410) {
          u.uri = null; u.offset = 0;
          return T.save().then(function () { throw mkErr('net', '送り先の期限が切れました。作り直します。'); });
        }
        throw mkErr('server', '送信が HTTP ' + r.status + ' で拒否されました。');
      }, function (e) { return classify(e, T).then(function (e2) { throw e2; }); });
    }

    function resume() {
      // 途中まで送ったセッションがあれば、どこまで届いたかを問い合わせる
      return putStatus(u, total).then(function (r) {
        noteBOk(T);
        if (r.status === 200 || r.status === 201) { u.offset = total; u.state = 'sent'; return T.save().then(function () { return 'done'; }); }
        if (r.status === 308) {
          var got = api.parseRange(r.range);
          if (got == null) { u.uri = null; u.offset = 0; return 'fresh'; }   // 読めない → 最初から
          u.offset = got; return 'go';
        }
        u.uri = null; u.offset = 0; return 'fresh';
      }, function (e) { return classify(e, T).then(function (e2) { throw e2; }); });
    }

    var first = u.uri ? resume() : Promise.resolve('fresh');
    return first.then(function (mode) {
      if (mode === 'done') return null;
      if (mode === 'fresh') return create().then(function (already) { return already ? null : loop(); });
      return loop();
    });
  }

  function uploadA(T, blob) {
    var u = T.u, total = blob.size;
    if (u.method !== 'A') { u.method = 'A'; u.uri = null; u.offset = 0; }
    u.state = 'uploading';
    var lost = 0, stalls = 0;
    function loop() {
      if (u.offset >= total) { u.state = 'sent'; return T.save(); }
      var start = u.offset, end = Math.min(start + CHUNK_A, total);
      return api.blobToBase64(blob.slice(start, end)).then(function (data) {
        return T.callA(start, total, data);
      }).then(function (r) {
        if (r.done) { u.offset = total; }
        else {
          u.offset = r.received;
          if (u.offset <= start && ++stalls > 2) throw mkErr('server', '送信が進みません。');
        }
        T.progress(u.offset / total);
        return T.save().then(loop);
      }, function (e) {
        if (e.kind === 'session_lost' && ++lost <= 3) {
          u.offset = 0;
          return T.save().then(loop);
        }
        throw e;
      });
    }
    return loop();
  }

  /** 方式を選んで送る。自動のとき、直接送信が CORS 等で止められたら方式Aへ切り替えて記憶する */
  function sendBlob(T, blob) {
    if (settings.effectiveMethod() === 'B') {
      return uploadB(T, blob).catch(function (e) {
        if (e.kind === 'cors' && settings.get().method === 'auto') {
          settings.set({ learnedMethod: 'A', learnedFor: settings.get().gasUrl });
          T.u.uri = null; T.u.offset = 0; T.u.method = null;
          return uploadA(T, blob);
        }
        throw e;
      });
    }
    return uploadA(T, blob);
  }

  function imageTarget(p, sess) {
    return {
      u: p.img,
      save: function () { return store.savePhoto(p); },
      create: function (total) {
        return api.call('createUploadSession', {
          purpose: U.normPurpose(sess.purpose), sessionId: sess.remoteId, photoId: p.photoId, size: total, origin: location.origin
        });
      },
      callA: function (start, total, data) {
        return api.call('uploadBase64', {
          purpose: U.normPurpose(sess.purpose), sessionId: sess.remoteId, photoId: p.photoId, total: total, offset: start, data: data
        }, { timeoutMs: 120000 });
      },
      progress: function (ratio) { setProgress(p, ratio); }
    };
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
      return sendBlob(imageTarget(p, sess), blob);
    }).then(function () {
      return api.call('verifyFile', { purpose: U.normPurpose(sess.purpose), sessionId: sess.remoteId, photoId: p.photoId, kind: 'image' });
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

  /**
   * 到着確認済みの原本は、設定がオンなら端末から消す。
   * ただし、ラベルを付けて切り出しを作り終え、正解JSONも最終版が届くまでは消さない（切り出しは原本から作るため）。
   */
  function sweepOne(p) {
    if (p.img.state === 'verified' && !p.blobDeleted && settings.get().autoDelete &&
        p.label && cropsLeft(p) === 0 && !labelPending(p)) {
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

  // ------------------------------------------------------------ 切り出し
  function cropBody(p, it) {
    return {
      purpose: U.normPurpose(p.purpose), photoId: p.photoId, index: it.index, drugName: it.name, nameSource: it.nameSource,
      form: it.form, side: it.side
    };
  }
  function cropTarget(p, it) {
    return {
      u: it,
      save: function () { return store.savePhoto(p); },
      create: function (total) {
        return api.call('createCropUpload', Object.assign(cropBody(p, it), { size: total, origin: location.origin })).then(function (r) {
          if (r.cropFile && r.cropFile !== it.file) throw mkErr('server', '切り出しの保存先がアプリとGASで食い違っています（' + r.cropFile + '）。');
          return r;
        });
      },
      callA: function (start, total, data) {
        return api.call('uploadCropBase64', Object.assign(cropBody(p, it), { total: total, offset: start, data: data }), { timeoutMs: 120000 });
      },
      progress: function () { emitSoon(); }
    };
  }

  /** 古い切り出しをゴミ箱へ（再保存したとき）。GAS は、このアプリが作った薬剤別フォルダ内のファイルだけを消す */
  function trashStep(p) {
    if (!p.cropTrash || !p.cropTrash.length) return Promise.resolve();
    var ids = p.cropTrash.slice(0, 100);
    return api.call('trashFiles', { ids: ids }).then(function () {
      p.cropTrash = p.cropTrash.filter(function (id) { return ids.indexOf(id) < 0; });
      return store.savePhoto(p);
    });
  }

  function cropConcurrency() {
    var s = settings.get();
    var eff = settings.effectiveMethod();
    // 自動モードで直接 PUT の成否が未確定な間は、CORS 判定がぶれないよう 1 並列で試す
    if (eff === 'B' && s.method === 'auto' && s.bOkFor !== s.gasUrl) return 1;
    return eff === 'B' ? 3 : 2;
  }

  function processCropTask(task) {
    var p = task.photo;
    if (task.trashOnly) {
      return trashStep(p).then(function () { return sweepOne(p); });
    }
    var it = task.item;
    return store.getCrop(it.key).then(function (blob) {
      if (!blob) {
        it.state = 'skipped'; it.status = 'skipped_error'; it.err = '端末内に切り出しがありません';
        return store.savePhoto(p);
      }
      var T = cropTarget(p, it);
      var step = it.state === 'sent' ? Promise.resolve() : sendBlob(T, blob);
      return step.then(function () {
        return api.call('verifyCrop', cropBody(p, it));
      }).then(function (v) {
        if (!(v.exists && Number(v.size) === blob.size)) {
          it.state = 'queued'; it.uri = null; it.offset = 0;
          return store.savePhoto(p).then(function () { throw mkErr('server', '切り出しの到着確認で大きさが合いませんでした。送り直します。'); });
        }
        if (cropsOf(p).indexOf(it) < 0) {
          // 送っている間に再保存されて、この切り出しは不要になった: ドライブ上のものを消す
          if (v.fileId) p.cropTrash = Array.from(new Set((p.cropTrash || []).concat([v.fileId])));
          return store.savePhoto(p);
        }
        it.state = 'verified'; it.status = 'sent'; it.driveId = v.fileId || null; it.size = blob.size; it.err = null;
        it.uri = null; it.offset = 0;
        p.cropErr = null;
        return store.deleteCrop(it.key).then(function () { return store.savePhoto(p); });
      });
    }).then(function () { return sweepOne(p); });
  }

  // ------------------------------------------------------------ 正解 JSON・セッション
  function processLabel(p) {
    var sess, text, ver = p.labelVersion, sig = cropSig(p);
    return ensureRemote(p.sessionKey).then(function (s) {
      sess = s;
      text = JSON.stringify(buildLabelJson(p, sess), null, 2);
      return api.call('saveLabel', { purpose: U.normPurpose(sess.purpose), sessionId: sess.remoteId, photoId: p.photoId, json: text });
    }).then(function () {
      return api.call('verifyFile', { purpose: U.normPurpose(sess.purpose), sessionId: sess.remoteId, photoId: p.photoId, kind: 'label' });
    }).then(function (v) {
      if (!v.exists || Number(v.size) !== U.utf8Len(text)) throw mkErr('server', '正解JSONの到着確認で大きさが合いませんでした。');
      p.labelSentVersion = ver;
      p.labelSentCropSig = sig;
      p.labelState = (p.labelVersion === ver) ? 'verified' : 'pending';
      p.labelErr = null;
      return store.savePhoto(p).then(function () { return sweepOne(p); });
    });
  }

  function processSession(s) {
    return ensureRemote(s.key).then(function (r) {
      var text = JSON.stringify(buildSessionJson(r), null, 2);
      return api.call('saveSessionJson', { purpose: U.normPurpose(r.purpose), sessionId: r.remoteId, json: text }).then(function () {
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
      return p.label && p.img.state === 'verified' && labelPending(p) && ready(p.labelErr);
    }) || null;
  }
  /** 切り出しは、写真 → 正解JSON のあとに送る（この版の正解JSONが届いてから）。並列送信対応 */
  function pickCropTask() {
    var list = oldestFirst();
    for (var i = 0; i < list.length; i++) {
      var p = list[i];
      if (!(p.label && p.img.state === 'verified' && p.labelSentVersion >= p.labelVersion && ready(p.cropErr))) continue;
      if (p.cropTrash && p.cropTrash.length) {
        if (trashingPhotos.has(p.photoId)) continue;
        return { photo: p, trashOnly: true };
      }
      var cs = cropsOf(p);
      for (var k = 0; k < cs.length; k++) {
        var c = cs[k];
        if (!cropTerminal(c) && c.state !== 'building' && !inFlightCrops.has(c.key)) {
          return { photo: p, item: c, trashOnly: false };
        }
      }
    }
    return null;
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

  function pumpCrops() {
    if (!settings.configured() || blocked) return;
    if (navigator.onLine === false) return;
    var limit = cropConcurrency();
    while (running.crop < limit) {
      var task = pickCropTask();
      if (!task) break;
      running.crop++;
      if (task.trashOnly) trashingPhotos.add(task.photo.photoId);
      else inFlightCrops.add(task.item.key);
      (function (t) {
        processCropTask(t).then(null, function (e) {
          return handleError(t.photo, 'cropErr', e, store.savePhoto);
        }).then(function () {
          if (t.trashOnly) trashingPhotos.delete(t.photo.photoId);
          else inFlightCrops.delete(t.item.key);
          running.crop--;
          PTP.emit('sync', {});
          // 切り出し完了後、最終版正解 JSON の再送や残りの切り出しを待たずに即起動する
          pump('crop');
          pump('label');
          scheduleNext();
        }, function () {
          if (t.trashOnly) trashingPhotos.delete(t.photo.photoId);
          else inFlightCrops.delete(t.item.key);
          running.crop--;
        });
      })(task);
    }
  }

  function pump(kind) {
    if (kind === 'crop') { pumpCrops(); return; }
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
      // ステージ間の即時ハンドオフ（20秒タイマー待ちを解消）:
      // 写真完了 → 正解 JSON を即開始 / 正解 JSON 完了 → 切り出しを即開始
      if (kind === 'image') pump('label');
      else if (kind === 'label') pump('crop');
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
      if (p.labelErr && labelPending(p)) t = Math.min(t, p.labelErr.nextAt);
      if (p.cropErr && cropsWork(p)) t = Math.min(t, p.cropErr.nextAt);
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
        if (p.cropErr) p.cropErr.nextAt = 0;
      });
      store.sessions().forEach(function (s) { if (s.err) s.err.nextAt = 0; });
      if (blocked && blocked.kind !== 'auth') blocked = null;
    }
    // 未作成（state='building'）の切り出しがあれば裏で順次作成する（オフライン・再起動後も再開）
    if (PTP.crops && PTP.crops.enqueueBuild) {
      oldestFirst().forEach(function (p) {
        if (cropsOf(p).some(function (c) { return c.state === 'building'; })) PTP.crops.enqueueBuild(p.photoId);
      });
    }
    pump('image'); pump('label'); pump('crop'); pump('session');
    sweep();
    PTP.emit('sync', {});
  }

  /** 写真1枚ぶんの「未送信」の中身（写真・正解・切り出し）。ピルや送信状況はこれを数える */
  function photoState(p) {
    var imgOk = p.img.state === 'verified';
    var lp = labelPending(p);
    var cl = cropsLeft(p) + ((p.cropTrash && p.cropTrash.length) ? 1 : 0);
    return { imgOk: imgOk, labelPending: lp, cropsLeft: cl, unsent: !imgOk || lp || cl > 0, failed: !!(p.err || p.labelErr || p.cropErr) };
  }

  function summary() {
    var photos = store.photos();
    var sent = 0, unsent = 0, imgPending = 0, labelsPending = 0, cropsPending = 0, cropsTotal = 0, cropsDone = 0, cropsSkipped = 0;
    var failed = 0, bytesTotal = 0, bytesSent = 0;
    photos.forEach(function (p) {
      var st = photoState(p);
      bytesTotal += p.size;
      if (st.imgOk) bytesSent += p.size;
      else {
        imgPending++;
        var cur = (progress.photoId === p.photoId) ? progress.ratio * p.size : (p.img.offset || 0);
        bytesSent += Math.min(p.size, cur);
      }
      if (st.labelPending) labelsPending++;
      cropsPending += st.cropsLeft;
      cropsOf(p).forEach(function (c) {
        cropsTotal++;
        if (c.state === 'verified') cropsDone++;
        else if (c.state === 'skipped') cropsSkipped++;
      });
      if (st.unsent) { unsent++; if (st.failed) failed++; } else sent++;
    });
    return {
      photos: photos.length, sent: sent, pending: imgPending, imgPending: imgPending, labelsPending: labelsPending,
      cropsPending: cropsPending, cropsTotal: cropsTotal, cropsDone: cropsDone, cropsSkipped: cropsSkipped, failed: failed,
      bytesTotal: bytesTotal, bytesSent: bytesSent,
      unsent: unsent,                                  // 未送信の「写真の枚数」（写真・正解・切り出しのどれかが残っている写真）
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

  PTP.sync = {
    markAuthBlocked: function (msg) { blocked = { kind: 'auth', message: msg || '' }; PTP.emit('sync', {}); },
    kick: kick, summary: summary, buildLabelJson: buildLabelJson, buildSessionJson: buildSessionJson, ensureRemote: ensureRemote,
    photoState: photoState, cropStatusOf: cropStatusOf, cropsOf: cropsOf
  };
})();
