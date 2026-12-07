/* 切り出し PNG 作成用 Web Worker（向き 1 専用。OffscreenCanvas + createImageBitmap 1回デコード使い回し）
 * 外部ライブラリなし。対応していない環境ではメインスレッド（crops.js）にフォールバックする。 */
'use strict';

async function cropWithFullBitmap(blob, tasks, expect) {
  // 向き 1 の写真だけがここに来る。向きを適用しない（none）で読み、EXIF 向き適用後の大きさ（expect）と
  // 合わなければ座標がずれているので使わない（呼び出し側がメインスレッドの経路に切り替える）。
  var full = await createImageBitmap(blob, { imageOrientation: 'none' });
  try {
    if (expect && (full.width !== expect[0] || full.height !== expect[1])) {
      var se = new Error('size mismatch: bitmap ' + full.width + 'x' + full.height + ' expected ' + expect[0] + 'x' + expect[1]);
      se.name = 'SizeMismatch';
      throw se;
    }
    var results = [];
    for (var i = 0; i < tasks.length; i++) {
      var t = tasks[i];
      var bb = t.bbox;
      var x = bb[0], y = bb[1], w = bb[2] - bb[0], h = bb[3] - bb[1];
      try {
        var cv = new OffscreenCanvas(w, h);
        var ctx = cv.getContext('2d');
        ctx.drawImage(full, x, y, w, h, 0, 0, w, h);
        var png = await cv.convertToBlob({ type: 'image/png' });
        cv.width = 1; cv.height = 1;
        results.push({ key: t.key, ok: true, blob: png });
      } catch (e) {
        results.push({ key: t.key, ok: false, error: String(e && e.message || e) });
      }
    }
    return results;
  } finally {
    if (full && full.close) full.close();
  }
}

async function cropPerBox(blob, tasks) {
  // 注意: 範囲指定の createImageBitmap は向き 1 の写真でだけ使う（ブラウザにより範囲の基準が違いうるため）。
  var results = [];
  for (var i = 0; i < tasks.length; i++) {
    var t = tasks[i];
    var bb = t.bbox;
    var x = bb[0], y = bb[1], w = bb[2] - bb[0], h = bb[3] - bb[1];
    try {
      var bmp = await createImageBitmap(blob, x, y, w, h);
      try {
        if (bmp.width !== w || bmp.height !== h) throw new Error('切り出した大きさが合いません');
        var cv = new OffscreenCanvas(w, h);
        var ctx = cv.getContext('2d');
        ctx.drawImage(bmp, 0, 0);
        var png = await cv.convertToBlob({ type: 'image/png' });
        cv.width = 1; cv.height = 1;
        results.push({ key: t.key, ok: true, blob: png });
      } finally {
        if (bmp && bmp.close) bmp.close();
      }
    } catch (e) {
      results.push({ key: t.key, ok: false, error: String(e && e.message || e) });
    }
  }
  return results;
}

self.onmessage = async function (ev) {
  var d = ev.data;
  try {
    var results;
    try {
      results = await cropWithFullBitmap(d.blob, d.tasks, d.expect);
    } catch (e) {
      if (e && e.name === 'SizeMismatch') throw e;
      // 全体デコードがメモリ上限等で失敗した場合は枠ごとの範囲デコードへフォールバック
      results = await cropPerBox(d.blob, d.tasks);
    }
    self.postMessage({ id: d.id, ok: true, results: results });
  } catch (e) {
    self.postMessage({ id: d.id, ok: false, error: String(e && e.message || e) });
  }
};
