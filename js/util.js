/* 共通の小さな道具。window.PTP.util */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});
  PTP.VERSION = '1.9.0';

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

  /** 候補に限り、かなの濁点・半濁点と小書きの違いを吸収する。 */
  var LARGE_KANA = { 'ぁ': 'あ', 'ぃ': 'い', 'ぅ': 'う', 'ぇ': 'え', 'ぉ': 'お', 'っ': 'つ', 'ゃ': 'や', 'ゅ': 'ゆ', 'ょ': 'よ', 'ゎ': 'わ' };
  function foldDrugKana(normalized) {
    return normalized.normalize('NFD').replace(/[\u3099\u309a]/g, '')
      .replace(/[ぁぃぅぇぉっゃゅょゎ]/g, function (c) { return LARGE_KANA[c]; });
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

  // ------------------------------------------------------------ 切り出し・ドライブの構造（設計書 §18）
  var CROP_MAX_PIXELS = 16000000;      // これを超える枠は切り出さない（iPhone のキャンバス上限 約1,680万画素）
  var PURPOSE_LIST = ['複数評価用', '単体評価用', '学習用'];   // 用途は3つだけ（v1.5.0 で 未定 を廃止）
  var CROP_PREFIX = '学習用/切り出し/';                     // 切り出しの置き場（学習用だけ）
  var FULLWIDTH = { '/': '／', '\\': '＼', ':': '：', '*': '＊', '?': '？', '"': '＂', '<': '＜', '>': '＞', '|': '｜' };

  /** 薬剤名の、ファイル名に使える形。Drive・Windows で困る文字は全角へ。自由入力は「【一覧外】」を前置き。
   *  gas/Code.gs・mock/mock_gas.py・tools/convert_png.py に同じ規則がある（tools/tests/crop_name_cases.json で一致を確認） */
  function cropDirName(name, source) {
    var n = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f]/g, '');
    n = n.replace(/[\\/:*?"<>|]/g, function (c) { return FULLWIDTH[c]; });
    n = n.replace(/^[ 　]+|[ 　]+$/g, '');
    n = Array.from(n).slice(0, 100).join('');
    n = n.replace(/^[ 　]+|[ 　]+$/g, '');
    n = n.replace(/^\.+/, function (m) { return new Array(m.length + 1).join('．'); });
    n = n.replace(/\.+$/, function (m) { return new Array(m.length + 1).join('．'); });
    if (!n) n = '名称なし';
    return source === 'free' ? '【一覧外】' + n : n;
  }
  /** 用途名。旧名（評価用）は 複数評価用 に読み替える。端末内に旧名のデータが残っていても同じ扱いにする */
  var LEGACY_PURPOSES = { '評価用': '複数評価用', '複数評価': '複数評価用', '単剤評価': '単体評価用' };
  function normPurpose(p) { return Object.prototype.hasOwnProperty.call(LEGACY_PURPOSES, p) ? LEGACY_PURPOSES[p] : p; }
  /** 廃止された用途（未定 など）。端末内に残っていても送らず、保留にする */
  function isRetiredPurpose(p) { return !!p && PURPOSE_LIST.indexOf(normPurpose(p)) < 0; }   // 用途がまだ無い（null。撮影後に保存で選ぶ）のは廃止ではない
  /** 切り出しを作る用途か（学習用だけ） */
  function hasCrops(p) { return normPurpose(p) === '学習用'; }
  /** 元画像の、ドライブのルートからの相対パス（正解JSONの image）。単体評価用の本当の名前（薬剤名_面_番号）は GAS が決めて書き換える */
  function imagePath(purpose, photoId) { return normPurpose(purpose) + '/元画像/' + photoId + '.jpg'; }
  /** 正解JSON の scene。単体評価用だけ「単剤」、ほかは「複数」 */
  function sceneOf(purpose) { return normPurpose(purpose) === '単体評価用' ? '単剤' : '複数'; }
  /** 切り出しのファイル名（学習用/切り出し/…）。形が違うもの（旧構造の薬剤別/… など）は捨てる。通し番号は GAS が振るので、送るまでは null */
  function normCropFile(f) {
    return (typeof f === 'string' && f.indexOf(CROP_PREFIX) === 0) ? f : null;
  }
  /** 単体評価用で自動枠から「最もそれらしい1つ」を選ぶ。score（枠の中の塗りつぶし率）× 面積。無ければ null */
  function pickSingleBox(boxes) {
    var best = null, bs = -1;
    (boxes || []).forEach(function (b) {
      var s = (b.score == null ? 0.5 : b.score) * Math.max(0, (b.x1 - b.x0)) * Math.max(0, (b.y1 - b.y0));
      if (s > bs) { bs = s; best = b; }
    });
    return best;
  }
  /** 正解JSON・切り出しで共通の bbox（整数・画像内に収める） */
  function bboxInt(o, W, H) {
    function c(v, lo, hi) { return Math.max(lo, Math.min(hi, Math.round(v))); }
    var x0 = c(o.x0, 0, W), y0 = c(o.y0, 0, H), x1 = c(o.x1, 0, W), y1 = c(o.y1, 0, H);
    return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
  }

  PTP.util = {
    pad: pad, isoLocal: isoLocal, ymd: ymd, hms: hms, randHex: randHex,
    normalizeQuery: normalizeQuery, foldDrugKana: foldDrugKana, orderBoxes: orderBoxes, median: median,
    fmtBytes: fmtBytes, esc: esc, b64urlEncode: b64urlEncode, b64urlDecode: b64urlDecode,
    sleep: sleep, sha256Hex: sha256Hex, utf8Len: utf8Len,
    normPurpose: normPurpose, isRetiredPurpose: isRetiredPurpose, hasCrops: hasCrops, imagePath: imagePath, PURPOSE_LIST: PURPOSE_LIST,
    sceneOf: sceneOf, normCropFile: normCropFile, pickSingleBox: pickSingleBox,
    CROP_MAX_PIXELS: CROP_MAX_PIXELS, CROP_PREFIX: CROP_PREFIX, cropDirName: cropDirName, bboxInt: bboxInt
  };

  /** 小さなイベント中継 */
  PTP.bus = new EventTarget();
  PTP.emit = function (name, detail) { PTP.bus.dispatchEvent(new CustomEvent(name, { detail: detail })); };
  PTP.on = function (name, fn) { PTP.bus.addEventListener(name, fn); };
})();
