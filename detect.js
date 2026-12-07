/* PTP シートの自動囲み（外部ライブラリなし・純JS）。
 * PTPDetect.detectBoxes(imageData, options?) -> [{x0,y0,x1,y1,score}] (入力画像の画素座標、x1/y1 は排他的)
 * 手法: 1/2 縮小 -> 彩度・エッジ強度から前景マスク -> 閉じ処理 ->
 *       連結成分 -> 大きさ・充填率でふるい -> 外接矩形。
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
    const W = img.width, H = img.height, data = img.data;
    const w = Math.max(1, (W / scale) | 0), h = Math.max(1, (H / scale) | 0);
    const gray = new Float32Array(w * h), chroma = new Float32Array(w * h);
    if (scale === 2) {
      const rowStride = W * 4;
      let idx = 0;
      for (let y = 0; y < h; y++) {
        let p0 = (y * 2) * rowStride;
        let p1 = p0 + rowStride;
        for (let x = 0; x < w; x++, idx++, p0 += 8, p1 += 8) {
          const r = (data[p0] + data[p0 + 4] + data[p1] + data[p1 + 4]) * 0.25;
          const g = (data[p0 + 1] + data[p0 + 5] + data[p1 + 1] + data[p1 + 5]) * 0.25;
          const b = (data[p0 + 2] + data[p0 + 6] + data[p1 + 2] + data[p1 + 6]) * 0.25;
          gray[idx] = 0.299 * r + 0.587 * g + 0.114 * b;
          const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
          const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
          chroma[idx] = mx - mn;
        }
      }
      return { gray, chroma, w, h };
    }
    const n = scale * scale;
    for (let y = 0; y < h; y++) {
      const yo = y * w;
      for (let x = 0; x < w; x++) {
        let r = 0, g = 0, b = 0;
        for (let dy = 0; dy < scale; dy++) {
          let p = ((y * scale + dy) * W + x * scale) * 4;
          for (let dx = 0; dx < scale; dx++, p += 4) { r += data[p]; g += data[p + 1]; b += data[p + 2]; }
        }
        r /= n; g /= n; b /= n;
        const i = yo + x;
        gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
        const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
        chroma[i] = mx - mn;
      }
    }
    return { gray, chroma, w, h };
  }

  function boxBlur(src, w, h, r) {
    const len = w * h;
    const tmp = new Float32Array(len), out = new Float32Array(len);
    const win = 2 * r + 1;
    const wm1 = w - 1, hm1 = h - 1;
    const xInnerEnd = w - r - 1;
    const yInnerEnd = h - r - 1;

    for (let y = 0; y < h; y++) {
      const o = y * w;
      let s = 0;
      for (let x = -r; x <= r; x++) s += src[o + (x < 0 ? 0 : x > wm1 ? wm1 : x)];
      let x = 0;
      const xLeftEnd = r < w ? r : w;
      for (; x < xLeftEnd; x++) {
        tmp[o + x] = s / win;
        const xr = x + r + 1;
        s += src[o + (xr > wm1 ? wm1 : xr)] - src[o];
      }
      for (; x < xInnerEnd; x++) {
        tmp[o + x] = s / win;
        s += src[o + x + r + 1] - src[o + x - r];
      }
      for (; x < w; x++) {
        tmp[o + x] = s / win;
        const xr = x + r + 1;
        const xl = x - r;
        s += src[o + (xr > wm1 ? wm1 : xr)] - src[o + (xl < 0 ? 0 : xl)];
      }
    }

    for (let x = 0; x < w; x++) {
      let s = 0;
      for (let y = -r; y <= r; y++) s += tmp[(y < 0 ? 0 : y > hm1 ? hm1 : y) * w + x];
      let y = 0;
      const yTopEnd = r < h ? r : h;
      for (; y < yTopEnd; y++) {
        out[y * w + x] = s / win;
        const yb = y + r + 1;
        s += tmp[(yb > hm1 ? hm1 : yb) * w + x] - tmp[x];
      }
      let rowO = y * w + x;
      let rowAdd = (y + r + 1) * w + x;
      let rowSub = (y - r) * w + x;
      for (; y < yInnerEnd; y++, rowO += w, rowAdd += w, rowSub += w) {
        out[rowO] = s / win;
        s += tmp[rowAdd] - tmp[rowSub];
      }
      for (; y < h; y++) {
        out[y * w + x] = s / win;
        const yb = y + r + 1;
        const yt = y - r;
        s += tmp[(yb > hm1 ? hm1 : yb) * w + x] - tmp[(yt < 0 ? 0 : yt) * w + x];
      }
    }
    return out;
  }

  function gradMag(gray, w, h) {
    const out = new Float32Array(w * h);
    const wm1 = w - 1, hm1 = h - 1;
    for (let y = 1; y < hm1; y++) {
      const o = y * w;
      for (let x = 1; x < wm1; x++) {
        const i = o + x;
        const gx = gray[i + 1] - gray[i - 1];
        const gy = gray[i + w] - gray[i - w];
        out[i] = (gx < 0 ? -gx : gx) + (gy < 0 ? -gy : gy);
      }
    }
    return out;
  }

  // 二値の膨張/収縮（矩形窓、分離走査）
  function morph(mask, w, h, r, dilate) {
    const len = w * h;
    const a = new Uint8Array(len), b = new Uint8Array(len);
    const hit = dilate ? 1 : 0;
    const yes = dilate ? 1 : 0;
    const no = dilate ? 0 : 1;
    const xInnerEnd = w - r - 1;
    const yInnerEnd = h - r - 1;

    for (let y = 0; y < h; y++) {
      const o = y * w;
      let cnt = 0;
      const initEnd = r < w ? r : w - 1;
      for (let x = 0; x <= initEnd; x++) if (mask[o + x] === hit) cnt++;
      let x = 0;
      const xLeftEnd = r < w ? r : w;
      for (; x < xLeftEnd; x++) {
        a[o + x] = cnt > 0 ? yes : no;
        const xi = x + r + 1;
        if (xi < w && mask[o + xi] === hit) cnt++;
      }
      for (; x < xInnerEnd; x++) {
        a[o + x] = cnt > 0 ? yes : no;
        if (mask[o + x + r + 1] === hit) cnt++;
        if (mask[o + x - r] === hit) cnt--;
      }
      for (; x < w; x++) {
        a[o + x] = cnt > 0 ? yes : no;
        const xi = x + r + 1, xo = x - r;
        if (xi < w && mask[o + xi] === hit) cnt++;
        if (xo >= 0 && mask[o + xo] === hit) cnt--;
      }
    }

    for (let x = 0; x < w; x++) {
      let cnt = 0;
      const initEnd = r < h ? r : h - 1;
      for (let y = 0; y <= initEnd; y++) if (a[y * w + x] === hit) cnt++;
      let y = 0;
      const yTopEnd = r < h ? r : h;
      for (; y < yTopEnd; y++) {
        b[y * w + x] = cnt > 0 ? yes : no;
        const yi = y + r + 1;
        if (yi < h && a[yi * w + x] === hit) cnt++;
      }
      let rowO = y * w + x;
      let rowAdd = (y + r + 1) * w + x;
      let rowSub = (y - r) * w + x;
      for (; y < yInnerEnd; y++, rowO += w, rowAdd += w, rowSub += w) {
        b[rowO] = cnt > 0 ? yes : no;
        if (a[rowAdd] === hit) cnt++;
        if (a[rowSub] === hit) cnt--;
      }
      for (; y < h; y++) {
        b[y * w + x] = cnt > 0 ? yes : no;
        const yi = y + r + 1, yo = y - r;
        if (yi < h && a[yi * w + x] === hit) cnt++;
        if (yo >= 0 && a[yo * w + x] === hit) cnt--;
      }
    }
    return b;
  }

  // 外周から到達できない背景を前景として埋める
  function fillHoles(mask, w, h) {
    const len = w * h;
    const seen = new Uint8Array(len), stack = new Int32Array(len);
    let sp = 0;
    const lastRow = (h - 1) * w;
    for (let x = 0; x < w; x++) {
      if (!mask[x] && !seen[x]) { seen[x] = 1; stack[sp++] = x; }
      const p2 = lastRow + x;
      if (!mask[p2] && !seen[p2]) { seen[p2] = 1; stack[sp++] = p2; }
    }
    for (let y = 0; y < h; y++) {
      const p1 = y * w;
      if (!mask[p1] && !seen[p1]) { seen[p1] = 1; stack[sp++] = p1; }
      const p2 = p1 + w - 1;
      if (!mask[p2] && !seen[p2]) { seen[p2] = 1; stack[sp++] = p2; }
    }
    const wm1 = w - 1, hm1 = h - 1;
    while (sp) {
      const p = stack[--sp];
      const y = (p / w) | 0;
      const x = p - y * w;
      if (x > 0) { const q = p - 1; if (!mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
      if (x < wm1) { const q = p + 1; if (!mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
      if (y > 0) { const q = p - w; if (!mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
      if (y < hm1) { const q = p + w; if (!mask[q] && !seen[q]) { seen[q] = 1; stack[sp++] = q; } }
    }
    for (let i = 0; i < len; i++) seen[i] = seen[i] ? 0 : 1;
    return seen;
  }

  function components(mask, w, h) {
    const len = w * h;
    const lab = new Int32Array(len), comps = [];
    const stack = new Int32Array(len);
    const wm1 = w - 1, hm1 = h - 1;
    for (let s = 0; s < len; s++) {
      if (!mask[s] || lab[s]) continue;
      const id = comps.length + 1;
      let sp = 0; stack[sp++] = s; lab[s] = id;
      let x0 = w, y0 = h, x1 = -1, y1 = -1, area = 0;
      while (sp) {
        const p = stack[--sp];
        const y = (p / w) | 0;
        const x = p - y * w;
        area++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        const dy0 = y > 0 ? -1 : 0, dy1 = y < hm1 ? 1 : 0;
        const dx0 = x > 0 ? -1 : 0, dx1 = x < wm1 ? 1 : 0;
        for (let dy = dy0; dy <= dy1; dy++) {
          const row = (y + dy) * w;
          for (let dx = dx0; dx <= dx1; dx++) {
            const q = row + x + dx;
            if (mask[q] && !lab[q]) { lab[q] = id; stack[sp++] = q; }
          }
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
    const len = w * h;
    const mask = new Uint8Array(len);
    for (let i = 0; i < len; i++) {
      mask[i] = (chroma[i] > 40 || tex[i] > 9) ? 1 : 0;
    }
    const rc = Math.max(1, Math.round(L * o.closeR)), ro = Math.max(1, Math.round(L * o.openR));
    let m = morph(morph(mask, w, h, rc, true), w, h, rc, false);
    m = fillHoles(m, w, h);
    m = morph(morph(m, w, h, ro, false), w, h, ro, true);
    const { comps } = components(m, w, h);
    const out = [];
    const minA = 0.002 * len;
    const minSide = L * 0.04;
    for (let i = 0; i < comps.length; i++) {
      const c = comps[i];
      const bw = c.x1 - c.x0, bh = c.y1 - c.y0;
      if (c.area < minA || bw < minSide || bh < minSide) continue;
      if (Math.max(bw, bh) > 10 * Math.min(bw, bh)) continue; // 机の縁の影などの細長い物
      const fill = c.area / (bw * bh);
      out.push({ x0: c.x0 * scale, y0: c.y0 * scale, x1: Math.min(W, c.x1 * scale), y1: Math.min(H, c.y1 * scale), score: Math.min(1, fill) });
    }
    out.sort((a, b) => b.score - a.score);
    return out.slice(0, o.maxBoxes);
  }

  return { detectBoxes, DEFAULTS };
});
