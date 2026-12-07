/* 共通の小さな道具。window.PTP.util */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});
  PTP.VERSION = '1.0.0';

  function pad(n, w) {
    var s = String(n);
    while (s.length < (w || 2)) s = '0' + s;
    return s;
  }

  /** ローカル時刻を 2026-12-10T14:15:03+09:00 の形で返す */
  function isoLocal(d) {
    d = d || new Date();
    var off = -d.getTimezoneOffset();
    var sign = off >= 0 ? '+' : '-';
    off = Math.abs(off);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + 'T' +
      pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
      sign + pad(Math.floor(off / 60)) + ':' + pad(off % 60);
  }
  function ymd(d) { return d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()); }
  function hms(d) { return pad(d.getHours()) + pad(d.getMinutes()) + pad(d.getSeconds()); }

  function randHex(n) {
    var s = '';
    var a = new Uint8Array(Math.ceil(n / 2));
    (window.crypto || window.msCrypto).getRandomValues(a);
    for (var i = 0; i < a.length; i++) s += pad(a[i].toString(16), 2);
    return s.slice(0, n);
  }

  /** 検索用の正規化: NFKC・小文字・空白除去・カタカナ→ひらがな */
  function normalizeQuery(s) {
    s = String(s == null ? '' : s);
    try { s = s.normalize('NFKC'); } catch (e) { /* 古い環境 */ }
    s = s.toLowerCase().replace(/[\s　]+/g, '');
    return s.replace(/[ァ-ヶ]/g, function (c) { return String.fromCharCode(c.charCodeAt(0) - 0x60); });
  }

  function median(a) {
    var b = a.slice().sort(function (x, y) { return x - y; });
    var n = b.length;
    if (!n) return 0;
    return n % 2 ? b[(n - 1) / 2] : (b[n / 2 - 1] + b[n / 2]) / 2;
  }

  /**
   * 番号の規則（設計書 §4）: 上段右→左、下段右→左。
   * 行の判定: 中心 y が行の平均中心 y と、枠の高さの中央値の半分未満しか違わなければ同じ行。
   * boxes は {x0,y0,x1,y1} を持つ配列。並べ替えた新しい配列を返す。
   */
  function orderBoxes(boxes) {
    if (!boxes.length) return [];
    var hs = boxes.map(function (b) { return b.y1 - b.y0; });
    var th = median(hs) / 2;
    var items = boxes.map(function (b) {
      return { b: b, cx: (b.x0 + b.x1) / 2, cy: (b.y0 + b.y1) / 2 };
    }).sort(function (p, q) { return p.cy - q.cy; });
    var rows = [];
    items.forEach(function (it) {
      var row = rows.length ? rows[rows.length - 1] : null;
      if (row && Math.abs(it.cy - row.mean) < th) {
        row.items.push(it);
        row.mean = row.items.reduce(function (s, x) { return s + x.cy; }, 0) / row.items.length;
      } else {
        rows.push({ items: [it], mean: it.cy });
      }
    });
    var out = [];
    rows.forEach(function (r) {
      r.items.sort(function (p, q) { return q.cx - p.cx; });
      r.items.forEach(function (x) { out.push(x.b); });
    });
    return out;
  }

  function fmtBytes(n) {
    if (n == null) return '-';
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(0) + ' KB';
    if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB';
    return (n / 1073741824).toFixed(2) + ' GB';
  }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function b64urlEncode(str) {
    var bytes = new TextEncoder().encode(str);
    var bin = '';
    for (var i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
    return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  }
  function b64urlDecode(s) {
    s = String(s).replace(/-/g, '+').replace(/_/g, '/');
    while (s.length % 4) s += '=';
    var bin = atob(s);
    var bytes = new Uint8Array(bin.length);
    for (var i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TextDecoder().decode(bytes);
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function sha256Hex(buf) {
    if (!(window.crypto && window.crypto.subtle)) return Promise.resolve(null);
    return window.crypto.subtle.digest('SHA-256', buf).then(function (h) {
      var a = new Uint8Array(h), s = '';
      for (var i = 0; i < a.length; i++) s += pad(a[i].toString(16), 2);
      return s;
    }, function () { return null; });
  }

  function utf8Len(s) { return new TextEncoder().encode(s).length; }

  PTP.util = {
    pad: pad, isoLocal: isoLocal, ymd: ymd, hms: hms, randHex: randHex,
    normalizeQuery: normalizeQuery, orderBoxes: orderBoxes, median: median,
    fmtBytes: fmtBytes, esc: esc, b64urlEncode: b64urlEncode, b64urlDecode: b64urlDecode,
    sleep: sleep, sha256Hex: sha256Hex, utf8Len: utf8Len
  };

  /** 小さなイベント中継 */
  PTP.bus = new EventTarget();
  PTP.emit = function (name, detail) { PTP.bus.dispatchEvent(new CustomEvent(name, { detail: detail })); };
  PTP.on = function (name, fn) { PTP.bus.addEventListener(name, fn); };
})();
