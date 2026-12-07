/* ラベル付けの枠エディタ（canvas）。座標はすべて「元画像（EXIF の向き適用後）の画素」。window.PTP.Labeler */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});
  var U = PTP.util;

  var HIT = 26;            // ハンドルを掴める半径（画面px）
  var MIN_DRAW = 14;       // これより小さいドラッグは「タップ」と見なす（画面px）
  var COLORS = { ok: '#30d158', warn: '#ff9f0a', sel: '#0a84ff' };

  function Labeler(canvas, stage) {
    this.canvas = canvas;
    this.stage = stage;
    this.ctx = canvas.getContext('2d');
    this.img = null;
    this.W = 0; this.H = 0;
    this.vs = 1; this.vx = 0; this.vy = 0; this.fitScale = 1;
    this.cw = 0; this.ch = 0; this.dpr = 1;
    this.boxes = [];
    this.selectedId = null;
    this.drawMode = false;
    this.defaults = { form: 'フル', side: '表' };
    this.pointers = new Map();
    this.drag = null;
    this.pinch = null;
    this.nextId = 1;
    this.onSelect = null; this.onChange = null; this.onCreate = null;
    this._bind();
    this.resize();
  }
  var P = Labeler.prototype;

  P._bind = function () {
    var self = this, c = this.canvas;
    c.addEventListener('pointerdown', function (e) { self._down(e); });
    c.addEventListener('pointermove', function (e) { self._move(e); });
    c.addEventListener('pointerup', function (e) { self._up(e); });
    c.addEventListener('pointercancel', function (e) { self._up(e, true); });
    c.addEventListener('wheel', function (e) {
      e.preventDefault();
      var r = c.getBoundingClientRect();
      self.zoomAt(Math.exp(-e.deltaY * 0.0018), e.clientX - r.left, e.clientY - r.top);
    }, { passive: false });
    c.addEventListener('contextmenu', function (e) { e.preventDefault(); });
    this._ro = null;
    if (window.ResizeObserver) {
      this._ro = new ResizeObserver(function () { self.resize(); });
      this._ro.observe(this.stage);
    }
    this._onWin = function () { self.resize(); };
    window.addEventListener('resize', this._onWin);
  };

  P.destroy = function () {
    if (this._ro) this._ro.disconnect();
    window.removeEventListener('resize', this._onWin);
  };

  P.resize = function () {
    var r = this.stage.getBoundingClientRect();
    var cw = Math.max(1, Math.round(r.width)), ch = Math.max(1, Math.round(r.height));
    if (cw === this.cw && ch === this.ch && this.canvas.width) { this.draw(); return; }
    var first = !this.cw;
    this.cw = cw; this.ch = ch;
    this.dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    this.canvas.width = Math.round(cw * this.dpr);
    this.canvas.height = Math.round(ch * this.dpr);
    if (this.W) {
      var oldFit = this.fitScale;
      this._computeFit();
      if (first || Math.abs(this.vs - oldFit) < 1e-9) this.fit();   // ズームしていなければ全体表示に合わせ直す
    }
    this.draw();
  };

  P._computeFit = function () {
    this.fitScale = Math.min(this.cw / this.W, this.ch / this.H) * 0.98;
  };

  P.setImage = function (img, W, H) {
    this.img = img; this.W = W; this.H = H;
    this._computeFit();
    this.fit();
    this.draw();
  };

  P.fit = function () {
    if (!this.W) return;
    this._computeFit();
    this.vs = this.fitScale;
    this.vx = (this.cw - this.W * this.vs) / 2;
    this.vy = (this.ch - this.H * this.vs) / 2;
    this.draw();
  };

  P.zoomAt = function (f, sx, sy) {
    if (!this.W) return;
    var ns = Math.max(this.fitScale * 0.6, Math.min(Math.max(this.fitScale * 14, 1.5), this.vs * f));
    var ix = (sx - this.vx) / this.vs, iy = (sy - this.vy) / this.vs;
    this.vs = ns; this.vx = sx - ix * ns; this.vy = sy - iy * ns;
    this.draw();
  };
  P.zoomBy = function (f) { this.zoomAt(f, this.cw / 2, this.ch / 2); };

  // ------------------------------------------------------------ 枠の管理
  P.newId = function () { return this.nextId++; };
  P.setBoxes = function (arr) {
    this.boxes = arr;
    arr.forEach(function (b) { if (b.id == null) b.id = this.newId(); }, this);
    var mx = 0; arr.forEach(function (b) { mx = Math.max(mx, b.id); });
    this.nextId = Math.max(this.nextId, mx + 1);
    this.selectedId = null;
    this.draw();
  };
  P.getBox = function (id) { return this.boxes.find(function (b) { return b.id === id; }) || null; };
  P.selected = function () { return this.getBox(this.selectedId); };
  P.select = function (id) {
    this.selectedId = id;
    this.draw();
    if (this.onSelect) this.onSelect(this.selected());
  };
  P.deleteSelected = function () {
    var id = this.selectedId;
    if (id == null) return;
    this.boxes = this.boxes.filter(function (b) { return b.id !== id; });
    this.selectedId = null;
    this.draw();
    if (this.onSelect) this.onSelect(null);
    if (this.onChange) this.onChange();
  };
  P.addBox = function (b) {
    if (b.id == null) b.id = this.newId();
    this.boxes.push(b);
    return b;
  };
  P.ordered = function () { return U.orderBoxes(this.boxes); };
  P.setDrawMode = function (on) { this.drawMode = !!on; if (this.onMode) this.onMode(this.drawMode); };

  // ------------------------------------------------------------ 座標
  P._toImg = function (sx, sy) { return { x: (sx - this.vx) / this.vs, y: (sy - this.vy) / this.vs }; };
  P._pos = function (e) {
    var r = this.canvas.getBoundingClientRect();
    return { x: e.clientX - r.left, y: e.clientY - r.top };
  };
  P._clampBox = function (b) {
    b.x0 = Math.max(0, Math.min(this.W, b.x0)); b.x1 = Math.max(0, Math.min(this.W, b.x1));
    b.y0 = Math.max(0, Math.min(this.H, b.y0)); b.y1 = Math.max(0, Math.min(this.H, b.y1));
  };

  // ------------------------------------------------------------ 当たり判定
  P._handles = function (b) {
    var s = this.vs, x0 = b.x0 * s + this.vx, y0 = b.y0 * s + this.vy, x1 = b.x1 * s + this.vx, y1 = b.y1 * s + this.vy;
    var hs = [
      { h: 'nw', x: x0, y: y0 }, { h: 'ne', x: x1, y: y0 }, { h: 'sw', x: x0, y: y1 }, { h: 'se', x: x1, y: y1 }
    ];
    if (x1 - x0 > 90) { hs.push({ h: 'n', x: (x0 + x1) / 2, y: y0 }); hs.push({ h: 's', x: (x0 + x1) / 2, y: y1 }); }
    if (y1 - y0 > 90) { hs.push({ h: 'w', x: x0, y: (y0 + y1) / 2 }); hs.push({ h: 'e', x: x1, y: (y0 + y1) / 2 }); }
    return hs;
  };
  P._handleAt = function (b, sx, sy) {
    var best = null, bd = HIT * HIT;
    this._handles(b).forEach(function (h) {
      var d = (h.x - sx) * (h.x - sx) + (h.y - sy) * (h.y - sy);
      if (d <= bd) { bd = d; best = h.h; }
    });
    return best;
  };
  P._boxAt = function (sx, sy) {
    var p = this._toImg(sx, sy), best = null, ba = Infinity;
    this.boxes.forEach(function (b) {
      if (p.x >= b.x0 && p.x <= b.x1 && p.y >= b.y0 && p.y <= b.y1) {
        var a = (b.x1 - b.x0) * (b.y1 - b.y0);
        if (a < ba) { ba = a; best = b; }
      }
    });
    return best;
  };

  // ------------------------------------------------------------ ポインタ
  P._down = function (e) {
    if (!this.W) return;
    e.preventDefault();
    try { this.canvas.setPointerCapture(e.pointerId); } catch (x) { /* 無視 */ }
    var pos = this._pos(e);
    this.pointers.set(e.pointerId, pos);
    if (this.pointers.size === 2) {
      // 2 本指: 進行中のドラッグはやめてピンチへ
      if (this.drag && this.drag.type === 'create' && this.drag.box) {
        this.boxes = this.boxes.filter(function (b) { return b !== this.drag.box; }, this);
      }
      if (this.drag && this.drag.snap) Object.assign(this.drag.box, this.drag.snap);
      this.drag = null;
      var pts = Array.from(this.pointers.values());
      var d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
      var mx = (pts[0].x + pts[1].x) / 2, my = (pts[0].y + pts[1].y) / 2;
      this.pinch = { d0: d, vs0: this.vs, ix: (mx - this.vx) / this.vs, iy: (my - this.vy) / this.vs };
      this.draw();
      return;
    }
    if (this.pointers.size > 2) return;

    var sel = this.selected();
    if (!this.drawMode && sel) {
      var h = this._handleAt(sel, pos.x, pos.y);
      if (h) {
        this.drag = { type: 'resize', handle: h, box: sel, start: this._toImg(pos.x, pos.y), snap: { x0: sel.x0, y0: sel.y0, x1: sel.x1, y1: sel.y1 }, moved: false, sx: pos.x, sy: pos.y };
        return;
      }
    }
    var hit = this.drawMode ? null : this._boxAt(pos.x, pos.y);
    if (hit) {
      if (this.selectedId !== hit.id) { this.selectedId = hit.id; if (this.onSelect) this.onSelect(hit); }
      this.drag = { type: 'move', box: hit, start: this._toImg(pos.x, pos.y), snap: { x0: hit.x0, y0: hit.y0, x1: hit.x1, y1: hit.y1 }, moved: false, sx: pos.x, sy: pos.y };
      this.draw();
      return;
    }
    this.drag = { type: 'create', start: this._toImg(pos.x, pos.y), sx: pos.x, sy: pos.y, box: null, moved: false };
  };

  P._move = function (e) {
    if (!this.pointers.has(e.pointerId)) return;
    e.preventDefault();
    var pos = this._pos(e);
    this.pointers.set(e.pointerId, pos);
    if (this.pinch && this.pointers.size >= 2) {
      var pts = Array.from(this.pointers.values());
      var d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y) || 1;
      var mx = (pts[0].x + pts[1].x) / 2, my = (pts[0].y + pts[1].y) / 2;
      var ns = Math.max(this.fitScale * 0.6, Math.min(Math.max(this.fitScale * 14, 1.5), this.pinch.vs0 * d / this.pinch.d0));
      this.vs = ns; this.vx = mx - this.pinch.ix * ns; this.vy = my - this.pinch.iy * ns;
      this.draw();
      return;
    }
    var dr = this.drag;
    if (!dr) return;
    var p = this._toImg(pos.x, pos.y);
    if (!dr.moved && Math.hypot(pos.x - dr.sx, pos.y - dr.sy) < 5) return;
    dr.moved = true;
    var minPx = Math.max(6, 16 / this.vs);
    if (dr.type === 'move') {
      var dx = p.x - dr.start.x, dy = p.y - dr.start.y, b = dr.box, s = dr.snap;
      var w = s.x1 - s.x0, h = s.y1 - s.y0;
      var nx = Math.max(0, Math.min(this.W - w, s.x0 + dx)), ny = Math.max(0, Math.min(this.H - h, s.y0 + dy));
      b.x0 = nx; b.y0 = ny; b.x1 = nx + w; b.y1 = ny + h;
    } else if (dr.type === 'resize') {
      var bb = dr.box, hd = dr.handle, sn = dr.snap;
      var px = Math.max(0, Math.min(this.W, p.x)), py = Math.max(0, Math.min(this.H, p.y));
      bb.x0 = sn.x0; bb.y0 = sn.y0; bb.x1 = sn.x1; bb.y1 = sn.y1;
      if (hd.indexOf('w') >= 0) bb.x0 = Math.min(px, sn.x1 - minPx);
      if (hd.indexOf('e') >= 0) bb.x1 = Math.max(px, sn.x0 + minPx);
      if (hd.indexOf('n') >= 0) bb.y0 = Math.min(py, sn.y1 - minPx);
      if (hd.indexOf('s') >= 0) bb.y1 = Math.max(py, sn.y0 + minPx);
    } else if (dr.type === 'create') {
      var x0 = Math.max(0, Math.min(this.W, Math.min(dr.start.x, p.x))), x1 = Math.max(0, Math.min(this.W, Math.max(dr.start.x, p.x)));
      var y0 = Math.max(0, Math.min(this.H, Math.min(dr.start.y, p.y))), y1 = Math.max(0, Math.min(this.H, Math.max(dr.start.y, p.y)));
      if (!dr.box) {
        dr.box = { id: this.newId(), name: null, nameSource: null, catalogPriority: null, form: this.defaults.form, side: this.defaults.side, boxSource: 'manual', x0: x0, y0: y0, x1: x1, y1: y1, temp: true };
        this.boxes.push(dr.box);
      } else { dr.box.x0 = x0; dr.box.y0 = y0; dr.box.x1 = x1; dr.box.y1 = y1; }
    }
    this.draw();
  };

  P._up = function (e, cancelled) {
    if (!this.pointers.has(e.pointerId)) return;
    this.pointers.delete(e.pointerId);
    try { this.canvas.releasePointerCapture(e.pointerId); } catch (x) { /* 無視 */ }
    if (this.pinch) {
      if (this.pointers.size < 2) this.pinch = null;
      this.draw();
      return;
    }
    var dr = this.drag;
    this.drag = null;
    if (!dr) return;
    if (cancelled) {
      if (dr.type === 'create' && dr.box) this.boxes = this.boxes.filter(function (b) { return b !== dr.box; });
      else if (dr.snap) Object.assign(dr.box, dr.snap);
      this.draw();
      return;
    }
    if (dr.type === 'create') {
      if (dr.box) {
        var b = dr.box;
        var wpx = (b.x1 - b.x0) * this.vs, hpx = (b.y1 - b.y0) * this.vs;
        if (wpx < MIN_DRAW || hpx < MIN_DRAW) {
          this.boxes = this.boxes.filter(function (x) { return x !== b; });
          this.draw();
        } else {
          delete b.temp;
          this.selectedId = b.id;
          this.setDrawMode(false);
          this.draw();
          if (this.onSelect) this.onSelect(b);
          if (this.onChange) this.onChange();
          if (this.onCreate) this.onCreate(b);
        }
      } else if (!dr.moved) {
        if (this.selectedId != null) { this.selectedId = null; this.draw(); if (this.onSelect) this.onSelect(null); }
      }
      return;
    }
    if (dr.moved && (dr.type === 'move' || dr.type === 'resize')) {
      var s = dr.snap, bx = dr.box;
      var changed = Math.abs(bx.x0 - s.x0) + Math.abs(bx.y0 - s.y0) + Math.abs(bx.x1 - s.x1) + Math.abs(bx.y1 - s.y1) >= 1;
      if (changed) {
        if (bx.boxSource === 'auto') bx.boxSource = 'auto_adjusted';
        if (this.onChange) this.onChange();
      }
      this.draw();
    }
  };

  // ------------------------------------------------------------ 描画
  var FONT = '-apple-system, "Hiragino Sans", "Noto Sans JP", sans-serif';
  var TAG_MAX = 13, TAG_MIN = 9;

  P.draw = function () {
    var ctx = this.ctx;
    if (!ctx || !this.cw) return;
    var dpr = this.dpr;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = '#111';
    ctx.fillRect(0, 0, this.cw, this.ch);
    if (this.img && this.W) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(this.img, this.vx, this.vy, this.W * this.vs, this.H * this.vs);
    }
    var order = this.ordered();
    var idx = new Map();
    order.forEach(function (b, i) { idx.set(b, i + 1); });
    var self = this;
    var sel = this.selected();
    var list = this.boxes.filter(function (b) { return b !== sel; });
    if (sel) list.push(sel);
    // 1) 枠
    list.forEach(function (b) { self._drawFrame(ctx, b, b === sel); });
    // 2) 名前札: 選択中を先に置き、あとの札は重なったら下へずらす
    var placed = [];
    this.lastTags = placed;                                   // 試験用: 直近に置いた札の位置
    var tagOrder = (sel ? [sel] : []).concat(order.filter(function (b) { return b !== sel; }));
    tagOrder.forEach(function (b) {
      var t = self._layoutTag(ctx, b, idx.get(b), b === sel, placed);
      if (t) { placed.push(t); self._drawTag(ctx, t); }
    });
    // 3) ハンドル（札より手前）
    if (sel) this._drawHandles(ctx, sel);
  };

  P._screenRect = function (b) {
    var s = this.vs;
    return { x0: b.x0 * s + this.vx, y0: b.y0 * s + this.vy, x1: b.x1 * s + this.vx, y1: b.y1 * s + this.vy };
  };

  P._drawFrame = function (ctx, b, isSel) {
    var r = this._screenRect(b);
    var col = isSel ? COLORS.sel : (b.name ? COLORS.ok : COLORS.warn);
    ctx.save();
    ctx.lineWidth = isSel ? 3 : 2;
    ctx.strokeStyle = col;
    ctx.setLineDash(b.name ? [] : [9, 6]);
    ctx.strokeRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
    ctx.setLineDash([]);
    ctx.globalAlpha = isSel ? 0.12 : 0.08;
    ctx.fillStyle = col;
    ctx.fillRect(r.x0, r.y0, r.x1 - r.x0, r.y1 - r.y0);
    ctx.restore();
  };

  P._drawHandles = function (ctx, b) {
    ctx.save();
    this._handles(b).forEach(function (h) {
      ctx.beginPath();
      ctx.arc(h.x, h.y, 9, 0, Math.PI * 2);
      ctx.fillStyle = '#fff';
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = COLORS.sel;
      ctx.stroke();
    });
    ctx.restore();
  };

  function overlaps(a, b) {
    return a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  }

  /** 「番号＋名前」を、枠の幅に収まる大きさで作る（文字を縮め、それでも入らなければ名前を「…」で切る） */
  P._fitText = function (ctx, n, name, availW) {
    var full = name ? (n + ' ' + name) : (n + ' 未確認');
    var fs;
    for (fs = TAG_MAX; fs >= TAG_MIN; fs--) {
      ctx.font = '700 ' + fs + 'px ' + FONT;
      if (ctx.measureText(full).width + 10 <= availW) return { text: full, fs: fs };
    }
    ctx.font = '700 ' + TAG_MIN + 'px ' + FONT;
    if (name) {
      var chars = Array.from(name);
      for (var k = chars.length - 1; k >= 1; k--) {
        var t = n + ' ' + chars.slice(0, k).join('') + '…';
        if (ctx.measureText(t).width + 10 <= availW) return { text: t, fs: TAG_MIN };
      }
    }
    return { text: String(n), fs: TAG_MIN };
  };

  /**
   * 名前札の位置を決める。枠の内側の上端に置く。ほかの札と重なるときは下へずらす。画面の外にはみ出さない。
   * 見えている部分（画面と交わる部分）を基準にするので、拡大して枠が画面から出ていても札は見える所に残る。
   */
  P._layoutTag = function (ctx, b, n, isSel, placed) {
    var r = this._screenRect(b);
    var vx0 = Math.max(r.x0, 0), vy0 = Math.max(r.y0, 0), vx1 = Math.min(r.x1, this.cw), vy1 = Math.min(r.y1, this.ch);
    if (vx1 - vx0 < 4 || vy1 - vy0 < 4) return null;           // 画面に見えていない
    var offX = isSel ? 11 : 2, offY = isSel ? 11 : 2;          // 選択中は四隅・辺の丸と重ならないように少し内側へ
    var availW = Math.max(24, vx1 - vx0 - offX - 2);
    var f = this._fitText(ctx, n, b.name, availW);
    var tw = Math.ceil(ctx.measureText(f.text).width) + 10, th = f.fs + 8;
    tw = Math.min(tw, Math.max(24, this.cw));
    var tx = Math.max(0, Math.min(vx0 + offX, this.cw - tw));
    var y0 = vy0 + offY;
    var maxY = Math.min(this.ch - th, vy1 - th);               // 枠の内側かつ画面の内側
    var ty = Math.min(y0, Math.max(0, maxY));
    var tag = { id: b.id, bw: vx1 - vx0, x: tx, y: ty, w: tw, h: th, text: f.text, fs: f.fs, col: isSel ? COLORS.sel : (b.name ? COLORS.ok : COLORS.warn) };
    var tries = 0, hit;
    while (tries++ < 30 && (hit = placed.find(function (q) { return overlaps(tag, q); }))) {
      var ny = hit.y + hit.h + 2;
      if (ny > maxY) {
        // 下に空きが無い: 右へ寄せてみる。それでもだめなら重なりを許す（札を消すよりは読めるほうがよい）
        var nx = hit.x + hit.w + 2;
        if (nx + tw <= Math.min(vx1, this.cw)) { tag.x = nx; tag.y = Math.min(y0, Math.max(0, maxY)); continue; }
        tag.x = tx; tag.y = Math.min(y0, Math.max(0, maxY));
        break;
      }
      tag.y = ny;
    }
    return tag;
  };

  P._drawTag = function (ctx, t) {
    ctx.save();
    var r = 5;
    ctx.fillStyle = t.col;
    ctx.beginPath();
    ctx.moveTo(t.x + r, t.y); ctx.lineTo(t.x + t.w - r, t.y); ctx.quadraticCurveTo(t.x + t.w, t.y, t.x + t.w, t.y + r);
    ctx.lineTo(t.x + t.w, t.y + t.h - r); ctx.quadraticCurveTo(t.x + t.w, t.y + t.h, t.x + t.w - r, t.y + t.h);
    ctx.lineTo(t.x + r, t.y + t.h); ctx.quadraticCurveTo(t.x, t.y + t.h, t.x, t.y + t.h - r);
    ctx.lineTo(t.x, t.y + r); ctx.quadraticCurveTo(t.x, t.y, t.x + r, t.y); ctx.closePath();
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = '700 ' + t.fs + 'px ' + FONT;
    ctx.textBaseline = 'middle';
    ctx.fillText(t.text, t.x + 5, t.y + t.h / 2 + 0.5);
    ctx.restore();
  };

  PTP.Labeler = Labeler;
})();
