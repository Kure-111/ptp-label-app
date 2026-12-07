/* 切り出し（設計書 §15.1）。保存時に、各物体を元画像（EXIF の向き適用後の座標）から余白0・リサイズなしの PNG にして
 * 端末内の送信待ち（IndexedDB の crops）に入れる。window.PTP.crops
 *
 * 切り出し方:
 *  - 向きが 1（回転なし）: createImageBitmap(blob, x, y, w, h)。元の画素の範囲だけを取り出すので、キャンバス上限に当たらない。
 *  - 向きが 1 以外: ブラウザによって createImageBitmap の切り出し範囲が「回転前」か「回転後」かが違いうるので使わない。
 *    <img> は EXIF の向きを適用して描くので、drawImage(img, sx, sy, sw, sh, ...) で向き適用後の座標どおりに切る
 *    （縮小表示用の画像を作るのと同じ方法）。
 *  - 約1,600万画素を超える枠は切り出さず crop_status = skipped_too_large（PC の convert_png.py --fill-crops で作る）。
 *  - 原本が端末から消えている場合は新しく切れないので skipped_no_original（同じく PC で作る）。
 */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});
  var U = PTP.util, store = PTP.store;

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

  /** 1 物体を PNG にする。img は向き != 1 のときだけ使う（読み込み済みの <img>）*/
  async function cropOne(blob, orientation, img, bb) {
    var x = bb[0], y = bb[1], w = bb[2] - bb[0], h = bb[3] - bb[1];
    var cv = document.createElement('canvas');
    cv.width = w; cv.height = h;
    var ctx = cv.getContext('2d');
    if (orientation === 1) {
      var bmp = await createImageBitmap(blob, x, y, w, h);
      if (bmp.width !== w || bmp.height !== h) { if (bmp.close) bmp.close(); throw new Error('切り出した大きさが合いません'); }
      ctx.drawImage(bmp, 0, 0);
      if (bmp.close) bmp.close();
    } else {
      ctx.drawImage(img, x, y, w, h, 0, 0, w, h);
    }
    var png = await canvasToPng(cv);
    cv.width = 1; cv.height = 1;
    return png;
  }

  function newItem(p, o, idx) {
    var bb = U.bboxInt(o, p.width, p.height);
    return {
      index: idx, key: p.photoId + '#' + p.labelVersion + '#' + idx,
      file: U.cropRelPath(o, p.purpose, p.photoId, idx),
      name: o.name, nameSource: o.nameSource, form: o.form, side: o.side, bbox: bb,
      state: 'queued', status: 'pending', driveId: null, size: 0,
      method: null, uri: null, offset: 0, corsSuspect: 0, err: null
    };
  }

  /**
   * p.label が新しくなったとき（保存・再保存）に呼ぶ。p.crops を作り直し、古い切り出しは p.cropTrash（ドライブ上のID）へ回す。
   * 戻り値: {made, skipped:{too_large, no_original, error}, reused}
   */
  async function rebuild(p) {
    var old = p.crops || [];
    var objs = p.label.objects;
    var trash = (p.cropTrash || []).slice();
    var info = { made: 0, reused: 0, tooLarge: 0, noOriginal: 0, error: 0 };
    var blob = p.blobDeleted ? null : await store.getBlob(p.photoId);
    var orientation = p.orientation || 1;
    var usable = !!blob && p.sizeCheck !== 'mismatch';
    var img = null, imgUrl = null;
    var items = objs.map(function (o, i) { return newItem(p, o, i + 1); });
    var reused = new Set();
    try {
      if (usable && orientation !== 1 && items.some(function (it) { return (it.bbox[2] - it.bbox[0]) * (it.bbox[3] - it.bbox[1]) <= U.CROP_MAX_PIXELS; })) {
        try {
          var ld = await loadImg(blob);
          img = ld.im; imgUrl = ld.url;
          if (img.naturalWidth !== p.width || img.naturalHeight !== p.height) { usable = false; }
        } catch (e) { usable = false; }
      }
      for (var k = 0; k < items.length; k++) {
        var it = items[k];
        var w = it.bbox[2] - it.bbox[0], h = it.bbox[3] - it.bbox[1];
        if (w < 1 || h < 1) { it.state = 'skipped'; it.status = 'skipped_error'; info.error++; continue; }
        if (w * h > U.CROP_MAX_PIXELS) { it.state = 'skipped'; it.status = 'skipped_too_large'; info.tooLarge++; continue; }
        if (!blob) {
          // 原本が端末に無い。位置も名前も同じ（= 同じ場所・同じ中身）の送信済み切り出しだけは、そのまま引き継ぐ
          var prev = old.find(function (q) {
            return !reused.has(q) && q.state === 'verified' && q.driveId && q.file === it.file && q.bbox.join() === it.bbox.join();
          });
          if (prev) {
            reused.add(prev);
            it.state = 'verified'; it.status = 'sent'; it.driveId = prev.driveId; it.size = prev.size;
            info.reused++;
          } else { it.state = 'skipped'; it.status = 'skipped_no_original'; info.noOriginal++; }
          continue;
        }
        if (!usable) { it.state = 'skipped'; it.status = 'skipped_error'; info.error++; continue; }
        try {
          var png = await cropOne(blob, orientation, img, it.bbox);
          it.size = png.size;
          await store.putCrop(it.key, png);
          info.made++;
        } catch (e) {
          it.state = 'skipped'; it.status = 'skipped_error'; it.err = String(e && e.message || e); info.error++;
        }
      }
    } finally {
      if (img) { img.src = ''; }
      if (imgUrl) URL.revokeObjectURL(imgUrl);
    }
    // 引き継がなかった古い切り出し: ドライブ上のものはゴミ箱へ、端末内の送信待ちは捨てる
    for (var j = 0; j < old.length; j++) {
      var q = old[j];
      if (reused.has(q)) continue;
      if (q.driveId) trash.push(q.driveId);
      if (q.state === 'queued' || q.state === 'uploading') { try { await store.deleteCrop(q.key); } catch (e) { /* 無視 */ } }
    }
    p.crops = items;
    p.cropTrash = Array.from(new Set(trash));
    p.cropErr = null;
    return info;
  }

  /** rebuild が例外で止まったとき: 全部「作れなかった」扱いにして PC で補えるようにする */
  function markAllError(p, e) {
    var trash = (p.cropTrash || []).slice();
    (p.crops || []).forEach(function (q) { if (q.driveId) trash.push(q.driveId); });
    p.crops = p.label.objects.map(function (o, i) {
      var it = newItem(p, o, i + 1);
      it.state = 'skipped'; it.status = 'skipped_error'; it.err = String(e && e.message || e);
      return it;
    });
    p.cropTrash = Array.from(new Set(trash));
    return { made: 0, reused: 0, tooLarge: 0, noOriginal: 0, error: p.crops.length };
  }

  PTP.crops = { rebuild: rebuild, cropOne: cropOne, markAllError: markAllError };
})();
