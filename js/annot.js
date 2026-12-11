/* 枠つき画像（設計書 §20）。用途「複数評価用」の写真だけ、枠・番号・薬剤名・表/裏・フル/断片を描き込んだ確認用の JPEG を作り、
 * ドライブの 複数評価用/枠つき/{写真ID}.jpg へ送る。元画像と labels.json は変えない。window.PTP.annot
 *
 *  - 長辺 2000px 以下に縮小した「EXIF の向き適用後」の絵の上に描く。元は、端末にある縮小画像（views。長辺2048・向き適用済み）。
 *    縮小版から描くので、キャンバスは 2000×1500 ほど（iOS の上限 約1,680万画素に十分収まる）。原本（実写の約2,400万画素）は、縮小画像が無いときだけ使う。
 *  - 枠は番号ごとに色を変えて太い線（白い縁つき）で描く。名前札（番号・薬剤名・表/裏・フル/断片）は、
 *    自分の枠の内側の左上を第一候補に、ほかの名前札と重ならない場所を探して置く（重なりを避けられないときだけ、最も重ならない場所）。
 */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});

  var MAX_LONG = 2000;                 // 出力の長辺（px）
  var JPEG_QUALITY = 0.9;
  var MAX_PIXELS = 16000000;           // iOS のキャンバス上限の目安（超えないよう、長辺を下げる）
  var COLORS = ['#c62828', '#1565c0', '#2e7d32', '#e65100', '#6a1b9a', '#00838f', '#ad1457', '#4e342e', '#37474f', '#827717'];
  var FONT = '"Hiragino Sans","Hiragino Kaku Gothic ProN","Yu Gothic","Meiryo","Noto Sans CJK JP","Noto Sans JP",sans-serif';

  /** 出力の大きさ。長辺 2000 以下（元がそれより小さければそのまま）、画素数も上限以下 */
  function outSize(W, H) {
    var sc = Math.min(1, MAX_LONG / Math.max(W, H));
    var w = Math.max(1, Math.round(W * sc)), h = Math.max(1, Math.round(H * sc));
    while (w * h > MAX_PIXELS) { sc *= 0.9; w = Math.max(1, Math.round(W * sc)); h = Math.max(1, Math.round(H * sc)); }
    return { w: w, h: h, scale: w / W };
  }

  function fontSize(outW, outH) { return Math.max(15, Math.min(36, Math.round(Math.max(outW, outH) / 85))); }

  /** 物体の正規化。アプリ内の形（x0,y0,x1,y1）と labels.json の形（bbox_xyxy）のどちらも受ける */
  function normObjects(objs) {
    return (objs || []).map(function (o, i) {
      var bb = o.bbox_xyxy || [o.x0, o.y0, o.x1, o.y1];
      var x0 = Math.min(bb[0], bb[2]), x1 = Math.max(bb[0], bb[2]), y0 = Math.min(bb[1], bb[3]), y1 = Math.max(bb[1], bb[3]);
      return { index: o.index || (i + 1), x0: x0, y0: y0, x1: x1, y1: y1, name: o.name || '', side: o.side || '', form: o.form || '' };
    });
  }

  /** 名前札の文字（行）。1行目は「番号 薬剤名」（長ければ折り返す）、最後の行は「表・フル」 */
  function labelLines(o, fs, maxW, measure) {
    var head = o.index + ' ' + o.name;
    var lines = [], cur = '';
    Array.from(head).forEach(function (ch) {
      if (cur && measure(cur + ch) > maxW) { lines.push(cur); cur = ch; } else cur += ch;
    });
    if (cur) lines.push(cur);
    var attr = [o.side, o.form].filter(function (s) { return s; }).join('・');
    if (attr) lines.push(attr);
    return lines;
  }

  function overlapArea(a, b) {
    var w = Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x);
    var h = Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y);
    return (w > 0 && h > 0) ? w * h : 0;
  }

  /**
   * 名前札の配置（純粋な計算。canvas を使わない）。objs: 正規化した物体（元画像座標）、sc: 縮小率、measure: 文字列の幅。
   * 戻り値: [{index, box:{x,y,w,h}（出力座標の枠）, label:{x,y,w,h, lines}, color, overlap（ほかの名前札との重なり面積）, leader（名前札が枠から離れたときの引き出し線。無ければ null）}]
   */
  function layout(objs, outW, outH, sc, measure) {
    var fs = fontSize(outW, outH);
    var pad = Math.round(fs * 0.3), lh = Math.round(fs * 1.22), gap = Math.max(2, Math.round(fs * 0.12));
    var placed = [], out = [];
    objs.forEach(function (o, i) {
      var box = { x: o.x0 * sc, y: o.y0 * sc, w: Math.max(1, (o.x1 - o.x0) * sc), h: Math.max(1, (o.y1 - o.y0) * sc) };
      var maxTextW = Math.max(7 * fs, Math.min(box.w - 2 * pad, 13 * fs));
      var lines = labelLines(o, fs, maxTextW, measure);
      var tw = 0;
      lines.forEach(function (l) { tw = Math.max(tw, measure(l)); });
      var w = Math.ceil(tw + 2 * pad), h = lines.length * lh + 2 * pad - Math.round(fs * 0.1);
      // 候補: 枠の内側（左上 → 上から順に段を下げる → 左下）→ 枠の外側（上・下）。どれも画像の中に収める
      var cands = [];
      var bx = box.x + gap, by = box.y + gap;
      for (var y = by; y + h <= box.y + box.h - gap + 0.5; y += h + gap) cands.push({ x: bx, y: y });
      cands.push({ x: box.x + gap, y: box.y + box.h - h - gap });
      cands.push({ x: box.x + box.w - w - gap, y: box.y + gap });
      cands.push({ x: box.x, y: box.y - h - gap });
      cands.push({ x: box.x, y: box.y + box.h + gap });
      var best = null;
      cands.forEach(function (c, k) {
        var r = { x: Math.max(0, Math.min(outW - w, c.x)), y: Math.max(0, Math.min(outH - h, c.y)), w: w, h: h };
        var ov = 0;
        placed.forEach(function (q) { ov += overlapArea(r, q); });
        // 自分の枠から離れるほど悪い（候補の順を弱い罰にする）。重なりは強い罰
        var cost = ov * 1000 + k;
        if (!best || cost < best.cost) best = { r: r, cost: cost, ov: ov };
      });
      if (best.ov > 0) {
        // 枠のまわりに空きが無い（枠が重なり合っている）: 画像全体から、ほかの名前札と重ならない場所を、枠の中心に近い順に探す。遠くなったら引き出し線でつなぐ
        var step = Math.max(4, Math.round(lh / 2)), bcx = box.x + box.w / 2, bcy = box.y + box.h / 2, bestFar = null;
        for (var gy = 0; gy <= outH - h; gy += step) {
          for (var gx = 0; gx <= outW - w; gx += step) {
            var rr = { x: gx, y: gy, w: w, h: h }, hit = false;
            for (var q = 0; q < placed.length; q++) { if (overlapArea(rr, placed[q]) > 0) { hit = true; break; } }
            if (hit) continue;
            var d = Math.hypot(gx + w / 2 - bcx, gy + h / 2 - bcy);
            if (!bestFar || d < bestFar.d) bestFar = { r: rr, d: d };
          }
        }
        if (bestFar) best = { r: bestFar.r, cost: 0, ov: 0 };
      }
      // 名前札が自分の枠から離れているときは、引き出し線（名前札 → 枠）を引く
      var lr = best.r;
      var gapx = Math.max(0, Math.max(box.x - (lr.x + lr.w), lr.x - (box.x + box.w)));
      var gapy = Math.max(0, Math.max(box.y - (lr.y + lr.h), lr.y - (box.y + box.h)));
      var leader = null;
      if (Math.hypot(gapx, gapy) > fs * 0.5) {
        var lcx = lr.x + lr.w / 2, lcy = lr.y + lr.h / 2;
        var bpx = Math.max(box.x, Math.min(box.x + box.w, lcx)), bpy = Math.max(box.y, Math.min(box.y + box.h, lcy));
        leader = { x1: Math.max(lr.x, Math.min(lr.x + lr.w, bpx)), y1: Math.max(lr.y, Math.min(lr.y + lr.h, bpy)), x2: bpx, y2: bpy };
      }
      placed.push(best.r);
      out.push({
        index: o.index, box: box, color: COLORS[i % COLORS.length], overlap: best.ov, leader: leader,
        label: { x: best.r.x, y: best.r.y, w: best.r.w, h: best.r.h, lines: lines, fs: fs, pad: pad, lh: lh }
      });
    });
    return out;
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

  /**
   * 枠つき画像を作る。src: 画像の Blob（向き適用後の絵。縮小画像でも原本でもよい）、W/H: 向き適用後の原本の大きさ（枠の座標系）、objs: 物体。
   * opts.viaImg=true なら <img>（EXIF の向きを適用して描く）で読む。戻り値: Promise<{blob, width, height, layout}>
   */
  async function render(src, W, H, objs, opts) {
    opts = opts || {};
    var os = outSize(W, H);
    var cv = document.createElement('canvas');
    cv.width = os.w; cv.height = os.h;
    var ctx = cv.getContext('2d');
    var drawn = false;
    if (!opts.viaImg && typeof createImageBitmap === 'function') {
      try {
        var bmp = await createImageBitmap(src, { resizeWidth: os.w, resizeHeight: os.h, resizeQuality: 'high' });
        ctx.drawImage(bmp, 0, 0, os.w, os.h);
        if (bmp.close) bmp.close();
        drawn = true;
      } catch (e) { drawn = false; }
    }
    if (!drawn) {
      var ld = await loadImg(src);
      try {
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(ld.im, 0, 0, os.w, os.h);
      } finally { ld.im.src = ''; URL.revokeObjectURL(ld.url); }
    }
    var no = normObjects(objs);
    var lw = Math.max(3, Math.round(Math.max(os.w, os.h) / 450));
    var fs0 = fontSize(os.w, os.h);
    ctx.font = 'bold ' + fs0 + 'px ' + FONT;
    var lay = layout(no, os.w, os.h, os.scale, function (s) { return ctx.measureText(s).width; });
    // 枠（白い縁 → 色の線）
    lay.forEach(function (it) {
      ctx.lineJoin = 'miter';
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.lineWidth = lw + 2;
      ctx.strokeRect(it.box.x, it.box.y, it.box.w, it.box.h);
      ctx.strokeStyle = it.color;
      ctx.lineWidth = lw;
      ctx.strokeRect(it.box.x, it.box.y, it.box.w, it.box.h);
    });
    // 引き出し線（名前札が自分の枠から離れているとき）
    lay.forEach(function (it) {
      if (!it.leader) return;
      var l = it.leader;
      ctx.beginPath(); ctx.moveTo(l.x1, l.y1); ctx.lineTo(l.x2, l.y2);
      ctx.strokeStyle = 'rgba(255,255,255,0.95)'; ctx.lineWidth = lw + 2; ctx.stroke();
      ctx.strokeStyle = it.color; ctx.lineWidth = lw; ctx.stroke();
    });
    // 名前札（背景つき）
    lay.forEach(function (it) {
      var L = it.label;
      ctx.fillStyle = it.color;
      ctx.globalAlpha = 0.86;
      ctx.fillRect(L.x, L.y, L.w, L.h);
      ctx.globalAlpha = 1;
      ctx.strokeStyle = 'rgba(255,255,255,0.95)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(L.x, L.y, L.w, L.h);
      ctx.fillStyle = '#ffffff';
      ctx.textBaseline = 'top';
      ctx.font = 'bold ' + L.fs + 'px ' + FONT;
      L.lines.forEach(function (t, k) { ctx.fillText(t, L.x + L.pad, L.y + L.pad + k * L.lh - Math.round(L.fs * 0.05)); });
    });
    var blob = await new Promise(function (resolve, reject) {
      cv.toBlob(function (b) { b ? resolve(b) : reject(new Error('JPEG の書き出しに失敗')); }, 'image/jpeg', JPEG_QUALITY);
    });
    var res = { blob: blob, width: os.w, height: os.h, layout: lay };
    cv.width = 1; cv.height = 1;
    return res;
  }

  // ------------------------------------------------------------ 端末内の計画・作成（学習用の切り出しと同じ考え方）
  var P_MULTI = '複数評価用';
  function isTarget(p) { return !!p && !!p.purpose && PTP.util.normPurpose(p.purpose) === P_MULTI; }

  /**
   * 保存時に呼ぶ（高速）。複数評価用の写真なら、この版の正解で枠つき画像を作る計画（state='building'）を立てる。
   * それ以外の用途なら、端末内の枠つきを捨てる（ドライブ側は、用途を直した写真の movePhoto がごみ箱へ送る）。
   */
  async function plan(p) {
    var store = PTP.store;
    if (p.annot) { try { await store.deleteAnnot(p.photoId); } catch (e) { /* 無視 */ } }
    if (!isTarget(p)) { p.annot = null; p.annotErr = null; return null; }
    p.annot = {
      labelVersion: p.labelVersion, labeledAt: p.label.labeledAt, state: 'building', status: 'pending',
      driveId: null, size: 0, method: null, uri: null, offset: 0, corsSuspect: 0, err: null
    };
    p.annotErr = null;
    return p.annot;
  }

  /** state='building' の枠つきを作って端末内（IndexedDB の annots）へ入れ、送信待ち（queued）にする */
  async function buildForPhoto(p) {
    var store = PTP.store, a = p && p.annot;
    if (!a || a.state !== 'building') return;
    var src = null, viaImg = false;
    try { src = await store.getView(p.photoId); } catch (e) { src = null; }
    if (!src && !p.blobDeleted) { try { src = await store.getBlob(p.photoId); viaImg = true; } catch (e2) { src = null; } }
    if (p.annot !== a) return;
    if (!src) { a.state = 'skipped'; a.status = 'skipped_no_view'; a.err = '端末に画像が無い'; await store.savePhoto(p); return; }
    var r;
    try {
      r = await render(src, p.width, p.height, (p.label && p.label.objects) || [], { viaImg: viaImg });
    } catch (e3) {
      if (p.annot !== a) return;
      a.state = 'skipped'; a.status = 'skipped_error'; a.err = String(e3 && e3.message || e3);
      await store.savePhoto(p);
      return;
    }
    if (p.annot !== a) return;
    await store.putAnnot(p.photoId, r.blob);
    if (p.annot !== a) { try { await store.deleteAnnot(p.photoId); } catch (e4) { /* 無視 */ } return; }
    a.size = r.blob.size; a.width = r.width; a.height = r.height; a.state = 'queued'; a.status = 'pending';
    await store.savePhoto(p);
  }

  var queue = [], inQueue = new Set(), draining = false;
  function enqueueBuild(photoId) {
    if (!photoId) return;
    if (!inQueue.has(photoId)) { inQueue.add(photoId); queue.push(photoId); }
    if (!draining) drain();
  }
  async function drain() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length) {
        var pid = queue.shift();
        inQueue.delete(pid);
        var p = PTP.store.photo(pid);
        if (!p || !p.annot || p.annot.state !== 'building') continue;
        try { await buildForPhoto(p); } catch (e) { /* buildForPhoto が自分で skipped にする。ここへ来るのは保存の失敗など */ }
        if (PTP.sync && PTP.sync.kick) PTP.sync.kick(false);
      }
    } finally {
      draining = false;
      if (queue.length) drain();
    }
  }

  PTP.annot = {
    render: render, layout: layout, outSize: outSize, normObjects: normObjects,
    plan: plan, buildForPhoto: buildForPhoto, enqueueBuild: enqueueBuild, isTarget: isTarget,
    MAX_LONG: MAX_LONG, JPEG_QUALITY: JPEG_QUALITY
  };
})();
