/* PTP シートの自動囲み（外部ライブラリなし・純JS）。
 * PTPDetect.detectBoxes(imageData, options?) -> [{x0,y0,x1,y1,score}] (入力画像の画素座標、x1/y1 は排他的)
 * 手法: 1/2 縮小 -> 彩度・エッジ強度・局所背景との明度差から前景マスク -> 閉じ処理 ->
 *       連結成分 -> 大きさ・充填率でふるい -> 大きすぎる成分は谷で分割 -> 外接矩形。
 * しきい値はすべて画像サイズ相対。 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.PTPDetect = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const DEFAULTS = {
    work: 512,        // 作業解像度（長辺）
    maxBoxes: 20,
    closeR: 0.006,
    openR: 0.012,
  };

  function toGrayChroma(img, scale) {
    const { width: W, height: H, data } = img;
    const w = Math.max(1, Math.floor(W / scale)), h = Math.max(1, Math.floor(H / scale));
    const gray = new Float32Array(w * h), chroma = new Float32Array(w * h);
    const n = scale * scale;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      let r = 0, g = 0, b = 0;
      for (let dy = 0; dy < scale; dy++) {
        let p = ((y * scale + dy) * W + x * scale) * 4;
        for (let dx = 0; dx < scale; dx++, p += 4) { r += data[p]; g += data[p + 1]; b += data[p + 2]; }
      }
      r /= n; g /= n; b /= n;
      const i = y * w + x;
      gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
      chroma[i] = Math.max(r, g, b) - Math.min(r, g, b);
    }
    return { gray, chroma, w, h };
  }

  function boxBlur(src, w, h, r) {
    const tmp = new Float32Array(w * h), out = new Float32Array(w * h);
    for (let y = 0; y < h; y++) {
      let s = 0; const o = y * w;
      for (let x = -r; x <= r; x++) s += src[o + Math.min(w - 1, Math.max(0, x))];
      for (let x = 0; x < w; x++) {
        tmp[o + x] = s / (2 * r + 1);
        s += src[o + Math.min(w - 1, x + r + 1)] - src[o + Math.max(0, x - r)];
      }
    }
    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let y = -r; y <= r; y++) s += tmp[Math.min(h - 1, Math.max(0, y)) * w + x];
      for (let y = 0; y < h; y++) {
        out[y * w + x] = s / (2 * r + 1);
        s += tmp[Math.min(h - 1, y + r + 1) * w + x] - tmp[Math.max(0, y - r) * w + x];
      }
    }
    return out;
  }

  function gradMag(gray, w, h) {
    const out = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const gx = gray[i + 1] - gray[i - 1], gy = gray[i + w] - gray[i - w];
      out[i] = Math.abs(gx) + Math.abs(gy);
    }
    return out;
  }

  // 二値の膨張/収縮（矩形窓、積分画像ではなく分離走査）
  function morph(mask, w, h, r, dilate) {
    const a = new Uint8Array(w * h), b = new Uint8Array(w * h);
    const hit = dilate ? 1 : 0;
    for (let y = 0; y < h; y++) {
      let cnt = 0; const o = y * w;
      for (let x = -r; x <= r; x++) cnt += x >= 0 && x < w ? (mask[o + x] === hit ? 1 : 0) : 0;
      for (let x = 0; x < w; x++) {
        a[o + x] = dilate ? (cnt > 0 ? 1 : 0) : (cnt > 0 ? 0 : 1);
        const xi = x + r + 1, xo = x - r;
        if (xi < w && mask[o + xi] === hit) cnt++;
        if (xo >= 0 && mask[o + xo] === hit) cnt--;
      }
    }
    for (let x = 0; x < w; x++) {
      let cnt = 0;
      for (let y = -r; y <= r; y++) cnt += y >= 0 && y < h ? (a[y * w + x] === hit ? 1 : 0) : 0;
      for (let y = 0; y < h; y++) {
        b[y * w + x] = dilate ? (cnt > 0 ? 1 : 0) : (cnt > 0 ? 0 : 1);
        const yi = y + r + 1, yo = y - r;
        if (yi < h && a[yi * w + x] === hit) cnt++;
        if (yo >= 0 && a[yo * w + x] === hit) cnt--;
      }
    }
    return b;
  }

  // 外周から到達できない背景を前景として埋める
  function fillHoles(mask, w, h) {
    const seen = new Uint8Array(w * h), stack = new Int32Array(w * h);
    let sp = 0;
    const push = (p) => { if (!mask[p] && !seen[p]) { seen[p] = 1; stack[sp++] = p; } };
    for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
    for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
    while (sp) {
      const p = stack[--sp], x = p % w, y = (p / w) | 0;
      if (x > 0) push(p - 1); if (x < w - 1) push(p + 1);
      if (y > 0) push(p - w); if (y < h - 1) push(p + w);
    }
    const out = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) out[i] = seen[i] ? 0 : 1;
    return out;
  }

  function components(mask, w, h) {
    const lab = new Int32Array(w * h), comps = [];
    const stack = new Int32Array(w * h);
    for (let s = 0; s < w * h; s++) {
      if (!mask[s] || lab[s]) continue;
      const id = comps.length + 1;
      let sp = 0; stack[sp++] = s; lab[s] = id;
      let x0 = w, y0 = h, x1 = -1, y1 = -1, area = 0;
      while (sp) {
        const p = stack[--sp], x = p % w, y = (p / w) | 0;
        area++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || ny < 0 || nx >= w || ny >= h) continue;
          const q = ny * w + nx;
          if (mask[q] && !lab[q]) { lab[q] = id; stack[sp++] = q; }
        }
      }
      comps.push({ id, x0, y0, x1: x1 + 1, y1: y1 + 1, area });
    }
    return { lab, comps };
  }

  function detectBoxes(img, options) {
    const o = Object.assign({}, DEFAULTS, options || {});
    const W = img.width, H = img.height;
    const scale = Math.max(1, Math.round(Math.max(W, H) / o.work));
    const { gray, chroma, w, h } = toGrayChroma(img, scale);
    const L = Math.max(w, h);

    const mag = gradMag(boxBlur(gray, w, h, 1), w, h);
    const tex = boxBlur(mag, w, h, Math.max(2, Math.round(L * 0.008)));
    const bgR = Math.round(L * 0.25);
    const bg = boxBlur(gray, w, h, bgR);
    const mask = new Uint8Array(w * h);
    for (let i = 0; i < w * h; i++) {
      mask[i] = (chroma[i] > 40 || tex[i] > 9) ? 1 : 0;
    }
    const rc = Math.max(1, Math.round(L * o.closeR)), ro = Math.max(1, Math.round(L * o.openR));
    let m = morph(morph(mask, w, h, rc, true), w, h, rc, false);
    m = fillHoles(m, w, h);
    m = morph(morph(m, w, h, ro, false), w, h, ro, true);
    const { comps } = components(m, w, h);
    const out = [];
    const minA = 0.002 * w * h;
    for (const c of comps) {
      const bw = c.x1 - c.x0, bh = c.y1 - c.y0;
      if (c.area < minA || bw < L * 0.04 || bh < L * 0.04) continue;
      if (Math.max(bw, bh) > 10 * Math.min(bw, bh)) continue; // 机の縁の影などの細長い物
      const fill = c.area / (bw * bh);
      out.push({ x0: c.x0 * scale, y0: c.y0 * scale, x1: Math.min(W, c.x1 * scale), y1: Math.min(H, c.y1 * scale), score: Math.min(1, fill) });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, o.maxBoxes);
  }

  return { detectBoxes, DEFAULTS };
});
