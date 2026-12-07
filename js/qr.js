/* QR コード生成（外部ライブラリなし）。バイトモード・誤り訂正 M・型番 1〜10 を自動選択（最大 213 バイト）。
 * window.PTP.qr.make(text) -> { size, modules: boolean[][] }（modules[y][x]、true=黒）
 * window.PTP.qr.draw(canvas, text, px) で、余白（4モジュール）付きで canvas に描く。 */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});

  // 誤り訂正 M の構成: [ブロックあたり誤り訂正語数, [ブロック数, データ語数], [ブロック数, データ語数]]
  var M_TABLE = {
    1: [10, [1, 16]], 2: [16, [1, 28]], 3: [26, [1, 44]], 4: [18, [2, 32]], 5: [24, [2, 43]],
    6: [16, [4, 27]], 7: [18, [4, 31]], 8: [22, [2, 38], [2, 39]], 9: [22, [3, 36], [2, 37]],
    10: [26, [4, 43], [1, 44]]
  };
  var ALIGN = { 1: [], 2: [6, 18], 3: [6, 22], 4: [6, 26], 5: [6, 30], 6: [6, 34], 7: [6, 22, 38], 8: [6, 24, 42], 9: [6, 26, 46], 10: [6, 28, 50] };

  function dataCodewords(v) {
    var t = M_TABLE[v], n = 0;
    for (var i = 1; i < t.length; i++) n += t[i][0] * t[i][1];
    return n;
  }

  // ---- GF(256) と Reed-Solomon
  var EXP = new Array(512), LOG = new Array(256);
  (function () {
    var x = 1;
    for (var i = 0; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11D; }
    for (var j = 255; j < 512; j++) EXP[j] = EXP[j - 255];
  })();
  function gmul(a, b) { return (a === 0 || b === 0) ? 0 : EXP[LOG[a] + LOG[b]]; }
  function rsGenerator(deg) {
    var g = [1];
    for (var i = 0; i < deg; i++) {
      var ng = new Array(g.length + 1).fill(0);
      for (var j = 0; j < g.length; j++) { ng[j] ^= g[j]; ng[j + 1] ^= gmul(g[j], EXP[i]); }
      g = ng;
    }
    return g;                                   // 最高次の係数 1 が先頭
  }
  function rsRemainder(data, deg) {
    var g = rsGenerator(deg), rem = new Array(deg).fill(0);
    data.forEach(function (b) {
      var f = b ^ rem[0];
      rem.shift(); rem.push(0);
      for (var i = 0; i < deg; i++) rem[i] ^= gmul(g[i + 1], f);
    });
    return rem;
  }

  // ---- データ → コード語
  function utf8(str) { return Array.from(new TextEncoder().encode(str)); }
  function buildCodewords(bytes, v) {
    var bits = [];
    function put(val, len) { for (var i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1); }
    put(4, 4); put(bytes.length, v >= 10 ? 16 : 8);
    bytes.forEach(function (b) { put(b, 8); });
    var cap = dataCodewords(v) * 8;
    put(0, Math.min(4, cap - bits.length));
    while (bits.length % 8) bits.push(0);
    var cw = [];
    for (var i = 0; i < bits.length; i += 8) {
      var b = 0;
      for (var k = 0; k < 8; k++) b = (b << 1) | bits[i + k];
      cw.push(b);
    }
    for (var pad = 0xEC; cw.length < dataCodewords(v); pad ^= 0xEC ^ 0x11) cw.push(pad);
    // ブロック分割 → 誤り訂正 → インターリーブ
    var t = M_TABLE[v], ec = t[0], blocks = [], pos = 0;
    for (var gi = 1; gi < t.length; gi++) {
      for (var bi = 0; bi < t[gi][0]; bi++) {
        var d = cw.slice(pos, pos + t[gi][1]); pos += t[gi][1];
        blocks.push({ d: d, e: rsRemainder(d, ec) });
      }
    }
    var out = [], maxD = Math.max.apply(null, blocks.map(function (b) { return b.d.length; }));
    for (var c = 0; c < maxD; c++) blocks.forEach(function (b) { if (c < b.d.length) out.push(b.d[c]); });
    for (var c2 = 0; c2 < ec; c2++) blocks.forEach(function (b) { out.push(b.e[c2]); });
    return out;
  }

  // ---- 行列
  function bch(value, gen, genDeg, shift) {
    var rem = value;
    for (var i = 0; i < shift; i++) rem = (rem << 1) ^ ((rem >>> (shift - 1)) * gen);
    return rem;
  }

  function make(text) {
    var bytes = utf8(text), v = 0;
    for (var tv = 1; tv <= 10; tv++) {
      var capBytes = Math.floor((dataCodewords(tv) * 8 - 4 - (tv >= 10 ? 16 : 8)) / 8);
      if (bytes.length <= capBytes) { v = tv; break; }
    }
    if (!v) throw new Error('QR に入れるには長すぎます（最大 213 バイト）');
    var size = 17 + 4 * v;
    var mod = [], fn = [];
    for (var y = 0; y < size; y++) { mod.push(new Array(size).fill(false)); fn.push(new Array(size).fill(false)); }
    function setF(x, y, dark) { mod[y][x] = !!dark; fn[y][x] = true; }

    for (var i = 0; i < size; i++) { setF(6, i, i % 2 === 0); setF(i, 6, i % 2 === 0); }
    [[3, 3], [size - 4, 3], [3, size - 4]].forEach(function (c) {
      for (var dy = -4; dy <= 4; dy++) for (var dx = -4; dx <= 4; dx++) {
        var d = Math.max(Math.abs(dx), Math.abs(dy)), x = c[0] + dx, yy = c[1] + dy;
        if (x >= 0 && x < size && yy >= 0 && yy < size) setF(x, yy, d !== 2 && d !== 4);
      }
    });
    var ap = ALIGN[v];
    ap.forEach(function (cy, a) {
      ap.forEach(function (cx, b) {
        if ((a === 0 && b === 0) || (a === 0 && b === ap.length - 1) || (a === ap.length - 1 && b === 0)) return;
        for (var dy = -2; dy <= 2; dy++) for (var dx = -2; dx <= 2; dx++) setF(cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
      });
    });
    function drawFormat(mask) {
      var data = (0 << 3) | mask;                 // 誤り訂正 M = 00
      var bits = ((data << 10) | bch(data, 0x537, 11, 10)) ^ 0x5412;
      function bit(k) { return ((bits >>> k) & 1) === 1; }
      for (var k = 0; k <= 5; k++) setF(8, k, bit(k));
      setF(8, 7, bit(6)); setF(8, 8, bit(7)); setF(7, 8, bit(8));
      for (var k2 = 9; k2 < 15; k2++) setF(14 - k2, 8, bit(k2));
      for (var k3 = 0; k3 < 8; k3++) setF(size - 1 - k3, 8, bit(k3));
      for (var k4 = 8; k4 < 15; k4++) setF(8, size - 15 + k4, bit(k4));
      setF(8, size - 8, true);
    }
    drawFormat(0);
    if (v >= 7) {
      var vb = (v << 12) | bch(v, 0x1F25, 13, 12);
      for (var k = 0; k < 18; k++) {
        var dark = ((vb >>> k) & 1) === 1, a = size - 11 + (k % 3), b = Math.floor(k / 3);
        setF(a, b, dark); setF(b, a, dark);
      }
    }

    // データ配置
    var cw = buildCodewords(bytes, v), idx = 0;
    for (var right = size - 1; right >= 1; right -= 2) {
      if (right === 6) right = 5;
      for (var vert = 0; vert < size; vert++) {
        for (var j = 0; j < 2; j++) {
          var x = right - j, upward = ((right + 1) & 2) === 0, yy = upward ? size - 1 - vert : vert;
          if (!fn[yy][x] && idx < cw.length * 8) {
            mod[yy][x] = ((cw[idx >>> 3] >>> (7 - (idx & 7))) & 1) === 1;
            idx++;
          }
        }
      }
    }

    function applyMask(mask) {
      for (var y2 = 0; y2 < size; y2++) for (var x2 = 0; x2 < size; x2++) {
        var inv;
        switch (mask) {
          case 0: inv = (x2 + y2) % 2 === 0; break;
          case 1: inv = y2 % 2 === 0; break;
          case 2: inv = x2 % 3 === 0; break;
          case 3: inv = (x2 + y2) % 3 === 0; break;
          case 4: inv = (Math.floor(x2 / 3) + Math.floor(y2 / 2)) % 2 === 0; break;
          case 5: inv = (x2 * y2) % 2 + (x2 * y2) % 3 === 0; break;
          case 6: inv = ((x2 * y2) % 2 + (x2 * y2) % 3) % 2 === 0; break;
          default: inv = ((x2 + y2) % 2 + (x2 * y2) % 3) % 2 === 0;
        }
        if (!fn[y2][x2] && inv) mod[y2][x2] = !mod[y2][x2];
      }
    }
    function penalty() {
      var p = 0, y3, x3, run, c;
      function lineScore(get) {
        var s = 0, runLen = 1, i2;
        for (i2 = 1; i2 < size; i2++) {
          if (get(i2) === get(i2 - 1)) runLen++; else { if (runLen >= 5) s += 3 + runLen - 5; runLen = 1; }
        }
        if (runLen >= 5) s += 3 + runLen - 5;
        // 1:1:3:1:1 に似た並び
        var str = '';
        for (i2 = 0; i2 < size; i2++) str += get(i2) ? '1' : '0';
        var re = /(?=(10111010000|00001011101))/g, m;
        while ((m = re.exec(str))) { s += 40; re.lastIndex = m.index + 1; }
        return s;
      }
      for (y3 = 0; y3 < size; y3++) p += lineScore(function (i2) { return mod[y3][i2]; });
      for (x3 = 0; x3 < size; x3++) p += lineScore(function (i2) { return mod[i2][x3]; });
      for (y3 = 0; y3 < size - 1; y3++) for (x3 = 0; x3 < size - 1; x3++) {
        c = mod[y3][x3];
        if (c === mod[y3][x3 + 1] && c === mod[y3 + 1][x3] && c === mod[y3 + 1][x3 + 1]) p += 3;
      }
      var dark = 0;
      for (y3 = 0; y3 < size; y3++) for (x3 = 0; x3 < size; x3++) if (mod[y3][x3]) dark++;
      var total = size * size;
      p += (Math.ceil(Math.abs(dark * 20 - total * 10) / total) - 1) * 10;
      run = 0;
      return p;
    }
    var best = -1, bestP = Infinity;
    for (var m = 0; m < 8; m++) {
      applyMask(m); drawFormat(m);
      var pn = penalty();
      if (pn < bestP) { bestP = pn; best = m; }
      applyMask(m);                              // 戻す
    }
    applyMask(best); drawFormat(best);
    return { size: size, version: v, mask: best, modules: mod };
  }

  /** canvas に描く。px = 1 モジュールの画素数（整数）。余白 4 モジュール付き、背景は白 */
  function draw(canvas, text, px) {
    var q = make(text), quiet = 4, n = q.size + quiet * 2;
    px = px || 8;
    canvas.width = canvas.height = n * px;
    var g = canvas.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, canvas.width, canvas.height);
    g.fillStyle = '#000';
    for (var y = 0; y < q.size; y++) for (var x = 0; x < q.size; x++) {
      if (q.modules[y][x]) g.fillRect((x + quiet) * px, (y + quiet) * px, px, px);
    }
    return q;
  }

  PTP.qr = { make: make, draw: draw };
})();
