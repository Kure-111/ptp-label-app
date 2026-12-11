/* 切り出し（設計書 §15.1・§18）。切り出しを作るのは学習用だけ（複数評価用・単体評価用は作らない）。ファイル名（薬剤名_面_通し番号）は GAS が振る。保存時に各物体の切り出し計画を即座に立て（plan）、
 * 元画像（EXIF の向き適用後の座標）から余白0・リサイズなしの PNG を裏で順番に作って
 * 端末内の送信待ち（IndexedDB の crops）に入れる。window.PTP.crops
 *
 * 切り出し方:
 *  - 向きが 1（回転なし）: Worker + OffscreenCanvas で元画像を1回だけデコードして全枠を切り出す（メインスレッド非ブロック）。
 *    Worker / OffscreenCanvas 非対応時はメインスレッドで <img> を1回だけ読み込んでフォールバック。
 *  - 向きが 1 以外: ブラウザによって createImageBitmap の切り出し範囲の基準（回転前／後）が違いうるので使わない。
 *    <img>（EXIF の向き適用済み）を1回だけ読み込み、drawImage(img, sx, sy, sw, sh, ...) で向き適用後の座標どおりに切る。
 *  - 約1,600万画素を超える枠は切り出さず crop_status = skipped_too_large（PC の convert_png.py --fill-crops で作る）。
 *  - 原本が端末から消えている場合は新しく切れないので skipped_no_original（同じく PC で作る）。
 */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});
  var U = PTP.util, store = PTP.store;

  function yieldToMain() {
    if (typeof scheduler !== 'undefined' && scheduler && typeof scheduler.yield === 'function') {
      return scheduler.yield();
    }
    return new Promise(function (r) { setTimeout(r, 0); });
  }

  function loadImg(blob) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(blob);
      var im = new Image();
      im.onload = function () { resolve({ im: im, url: url }); };
      im.onerror = function () { URL.revokeObjectURL(url); reject(new Error('画像を読み込めません')); };
      im.src = url;
    });
  }
  function canvasToPng(cv) {
    return new Promise(function (resolve, reject) {
      cv.toBlob(function (b) { b ? resolve(b) : reject(new Error('PNG の書き出しに失敗')); }, 'image/png');
    });
  }

  /** 1 物体を PNG にする（メインスレッド用。img が渡されていれば使い回す） */
  async function cropOne(blob, orientation, img, bb) {
    var x = bb[0], y = bb[1], w = bb[2] - bb[0], h = bb[3] - bb[1];
    var cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    var ctx = cv.getContext('2d');
    if (img) {
      ctx.drawImage(img, x, y, w, h, 0, 0, w, h);
    } else if (orientation === 1 && typeof createImageBitmap === 'function') {
      var bmp = await createImageBitmap(blob, x, y, w, h);
      if (bmp.width !== w || bmp.height !== h) { if (bmp.close) bmp.close(); throw new Error('切り出した大きさが合いません'); }
      ctx.drawImage(bmp, 0, 0);
      if (bmp.close) bmp.close();
    } else {
      var ld = await loadImg(blob);
      try {
        ctx.drawImage(ld.im, x, y, w, h, 0, 0, w, h);
      } finally {
        ld.im.src = '';
        URL.revokeObjectURL(ld.url);
      }
    }
    var png = await canvasToPng(cv);
    cv.width = 1; cv.height = 1;
    return png;
  }

  // ------------------------------------------------------------ Worker（向き 1 用）
  var worker = null;
  var workerBroken = false;
  var workerSeq = 1;
  var workerPending = new Map();
  var stats = { worker: 0, main: 0 };   // 試験用: どちらの経路で切ったかの回数

  function canUseWorker() {
    return !workerBroken && typeof Worker === 'function' && typeof OffscreenCanvas === 'function' && typeof createImageBitmap === 'function';
  }
  function getWorker() {
    if (!canUseWorker()) return null;
    if (worker) return worker;
    try {
      worker = new Worker('js/crop_worker.js');
      worker.onmessage = function (ev) {
        var d = ev.data || {};
        var p = workerPending.get(d.id);
        if (!p) return;
        workerPending.delete(d.id);
        if (d.ok) p.resolve(d.results);
        else p.reject(new Error(d.error || 'worker error'));
      };
      worker.onerror = function (err) {
        workerBroken = true;
        worker = null;
        workerPending.forEach(function (p) { p.reject(err || new Error('worker failed')); });
        workerPending.clear();
      };
      return worker;
    } catch (e) {
      workerBroken = true;
      return null;
    }
  }
  function runInWorker(blob, tasks, expect) {
    var w = getWorker();
    if (!w) return Promise.reject(new Error('no worker'));
    var id = workerSeq++;
    return new Promise(function (resolve, reject) {
      workerPending.set(id, { resolve: resolve, reject: reject });
      w.postMessage({ id: id, blob: blob, tasks: tasks, expect: expect });
    });
  }

  function newItem(p, o, idx) {
    var bb = U.bboxInt(o, p.width, p.height);
    return {
      index: idx, key: p.photoId + '#' + p.labelVersion + '#' + idx,
      file: null,                      // GAS が通し番号つきの名前（学習用/切り出し/…png）を決めて、送り先を作るときに返す
      name: o.name, nameSource: o.nameSource, form: o.form, side: o.side, bbox: bb,
      state: 'building', status: 'pending', driveId: null, size: 0,
      method: null, uri: null, offset: 0, corsSuspect: 0, err: null
    };
  }

  /**
   * 保存時に呼ぶ（高速）。PNG 生成は行わず、再利用・スキップ判定・古い切り出しの整理だけ即座に終わらせる。
   * 実際に切り出しが必要な枠は state='building' になり、裏で順番に PNG 化される。
   */
  async function plan(p) {
    if (!U.hasCrops(p.purpose)) {           // 複数評価用・単体評価用: 切り出しは作らない
      p.crops = [];
      p.cropErr = null;
      return { made: 0, planned: 0, reused: 0, tooLarge: 0, noOriginal: 0, error: 0 };
    }
    var old = p.crops || [];
    var objs = p.label.objects;
    var trash = (p.cropTrash || []).slice();
    var info = { made: 0, planned: 0, reused: 0, tooLarge: 0, noOriginal: 0, error: 0 };
    var hasBlob = !p.blobDeleted && (await store.hasBlob(p.photoId));
    var usable = hasBlob && p.sizeCheck !== 'mismatch';
    var items = objs.map(function (o, i) { return newItem(p, o, i + 1); });
    var reused = new Set();

    for (var k = 0; k < items.length; k++) {
      var it = items[k];
      var w = it.bbox[2] - it.bbox[0], h = it.bbox[3] - it.bbox[1];
      if (w < 1 || h < 1) { it.state = 'skipped'; it.status = 'skipped_error'; info.error++; continue; }
      if (w * h > U.CROP_MAX_PIXELS) { it.state = 'skipped'; it.status = 'skipped_too_large'; info.tooLarge++; continue; }
      // 位置も薬剤名も面も全く同じ送信済み切り出しがあれば、そのまま引き継ぐ（フル/断片だけの違いは、切り出しの絵に関係ない）
      var prev = old.find(function (q) {
        return !reused.has(q) && q.state === 'verified' && q.driveId && q.file && q.name === it.name && q.nameSource === it.nameSource &&
          q.side === it.side && q.bbox.join() === it.bbox.join();
      });
      if (prev) {
        reused.add(prev);
        it.state = 'verified'; it.status = 'sent'; it.driveId = prev.driveId; it.size = prev.size; it.file = prev.file;
        info.reused++;
        continue;
      }
      if (!hasBlob) { it.state = 'skipped'; it.status = 'skipped_no_original'; info.noOriginal++; continue; }
      if (!usable) { it.state = 'skipped'; it.status = 'skipped_error'; info.error++; continue; }
      it.state = 'building';
      info.planned++;
    }

    var delKeys = [];
    for (var j = 0; j < old.length; j++) {
      var q = old[j];
      if (reused.has(q)) continue;
      if (q.driveId) trash.push(q.driveId);
      if (q.state === 'queued' || q.state === 'uploading') delKeys.push(q.key);
    }
    if (delKeys.length) {
      try { await store.deleteCrops(delKeys); } catch (e) { /* 無視 */ }
    }
    p.crops = items;
    p.cropTrash = Array.from(new Set(trash));
    p.cropErr = null;
    return info;
  }

  /**
   * 1 枚の写真について state='building' の枠をすべて PNG 化して IndexedDB へ一括保存する。
   * 1 回デコード使い回し + Worker（向き 1）で高速＆省メモリに処理する。
   */
  async function buildForPhoto(p) {
    if (!p || !p.crops) return { made: 0, error: 0 };
    var ver = p.labelVersion;
    var targets = p.crops.filter(function (c) { return c.state === 'building'; });
    if (!targets.length) return { made: 0, error: 0 };

    var blob = p.blobDeleted ? null : await store.getBlob(p.photoId);
    if (p.labelVersion !== ver) return { made: 0, error: 0 };

    if (!blob) {
      targets.forEach(function (it) { it.state = 'skipped'; it.status = 'skipped_no_original'; });
      await store.savePhoto(p);
      return { made: 0, error: 0 };
    }

    var orientation = p.orientation || 1;
    var entries = [];
    var toQueue = [];        // PNG を IndexedDB へ入れ終えてから 'queued'（送信待ち）にする。先に queued にすると送信係が「端末内に切り出しがありません」と誤判定する
    var made = 0, errCount = 0;

    var usedWorker = false;
    if (orientation === 1 && canUseWorker()) {
      try {
        var tasks = targets.map(function (it) { return { key: it.key, bbox: it.bbox }; });
        var results = await runInWorker(blob, tasks, [p.width, p.height]);
        if (p.labelVersion !== ver) return { made: 0, error: 0 };
        var byKey = new Map();
        results.forEach(function (r) { byKey.set(r.key, r); });
        targets.forEach(function (it) {
          var r = byKey.get(it.key);
          if (r && r.ok && r.blob) {
            it.size = r.blob.size;
            toQueue.push(it);
            entries.push({ key: it.key, blob: r.blob });
            made++;
          } else {
            it.state = 'skipped'; it.status = 'skipped_error'; it.err = (r && r.error) || '切り出しに失敗';
            errCount++;
          }
        });
        usedWorker = true;
        stats.worker++;
      } catch (e) {
        // Worker が使えなければメインスレッドへフォールバック
      }
    }

    if (!usedWorker) {
      stats.main++;
      var img = null, imgUrl = null;
      var usable = p.sizeCheck !== 'mismatch';
      try {
        if (usable) {
          try {
            var ld = await loadImg(blob);
            img = ld.im; imgUrl = ld.url;
            if (img.naturalWidth !== p.width || img.naturalHeight !== p.height) usable = false;
          } catch (e) { usable = false; }
        }
        for (var k = 0; k < targets.length; k++) {
          if (p.labelVersion !== ver) return { made: 0, error: 0 };
          var it = targets[k];
          if (!usable) { it.state = 'skipped'; it.status = 'skipped_error'; errCount++; continue; }
          try {
            var png = await cropOne(blob, orientation, img, it.bbox);
            if (p.labelVersion !== ver) return { made: 0, error: 0 };
            it.size = png.size;
            toQueue.push(it);
            entries.push({ key: it.key, blob: png });
            made++;
          } catch (e) {
            it.state = 'skipped'; it.status = 'skipped_error'; it.err = String(e && e.message || e); errCount++;
          }
          if (k + 1 < targets.length) await yieldToMain();
        }
      } finally {
        if (img) img.src = '';
        if (imgUrl) URL.revokeObjectURL(imgUrl);
      }
    }

    if (p.labelVersion !== ver) return { made: 0, error: 0 };
    if (entries.length) await store.putCrops(entries);
    toQueue.forEach(function (c) { c.state = 'queued'; });
    await store.savePhoto(p);
    return { made: made, error: errCount };
  }

  // バックグラウンド切り出しキュー（同時に 1 枚ずつ処理して iOS のメモリ消費を抑える）
  var buildQueue = [];
  var buildSet = new Set();
  var building = false;

  function enqueueBuild(photoId) {
    if (!photoId) return;
    if (!buildSet.has(photoId)) {
      buildSet.add(photoId);
      buildQueue.push(photoId);
    }
    if (!building) drainBuild();
  }

  async function drainBuild() {
    if (building) return;
    building = true;
    try {
      while (buildQueue.length) {
        var pid = buildQueue.shift();
        buildSet.delete(pid);
        var p = store.photo(pid);
        if (!p || !p.crops || !p.crops.some(function (c) { return c.state === 'building'; })) continue;
        try {
          await buildForPhoto(p);
        } catch (e) {
          // 予期しない例外時は該当枠を skipped_error にして詰まらないようにする
          (p.crops || []).forEach(function (c) {
            if (c.state === 'building') { c.state = 'skipped'; c.status = 'skipped_error'; c.err = String(e && e.message || e); }
          });
          try { await store.savePhoto(p); } catch (e2) { /* 無視 */ }
        }
        if (PTP.sync && PTP.sync.kick) PTP.sync.kick(false);
      }
    } finally {
      building = false;
      if (buildQueue.length) drainBuild();
    }
  }

  /** 互換用: plan + buildForPhoto を続けて実行する */
  async function rebuild(p) {
    var info = await plan(p);
    if (info.planned > 0) {
      var r = await buildForPhoto(p);
      info.made = r.made;
      info.error += r.error;
    }
    return info;
  }

  /** plan/rebuild が例外で止まったとき: 全部「作れなかった」扱いにして PC で補えるようにする */
  function markAllError(p, e) {
    var trash = (p.cropTrash || []).slice();
    (p.crops || []).forEach(function (q) { if (q.driveId) trash.push(q.driveId); });
    p.crops = p.label.objects.map(function (o, i) {
      var it = newItem(p, o, i + 1);
      it.state = 'skipped'; it.status = 'skipped_error'; it.err = String(e && e.message || e);
      return it;
    });
    p.cropTrash = Array.from(new Set(trash));
    return { made: 0, planned: 0, reused: 0, tooLarge: 0, noOriginal: 0, error: p.crops.length };
  }

  PTP.crops = {
    plan: plan, buildForPhoto: buildForPhoto, enqueueBuild: enqueueBuild,
    stats: stats, rebuild: rebuild, cropOne: cropOne, markAllError: markAllError
  };
})();
