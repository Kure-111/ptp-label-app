/* JPEG の EXIF（向き・撮影日時）と元の大きさ（SOF）を自前で読む。window.PTP.exif */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});

  /**
   * buf: JPEG 先頭付近の ArrayBuffer（1MB 程度で十分）
   * 戻り値: {ok, orientation(1-8), rawWidth, rawHeight, width, height, dateTime(string|null)}
   *   width/height は EXIF の向きを適用した後（向き 5〜8 は幅と高さを入れ替える）。
   */
  function parse(buf, maxLen) {
    var out = { ok: false, orientation: 1, rawWidth: null, rawHeight: null, width: null, height: null, dateTime: null };
    var byteLen = maxLen ? Math.min(buf.byteLength, maxLen) : buf.byteLength;
    var dv = new DataView(buf, 0, byteLen);
    var len = dv.byteLength;
    if (len < 4 || dv.getUint16(0) !== 0xFFD8) return out;
    var off = 2;
    while (off + 4 <= len) {
      if (dv.getUint8(off) !== 0xFF) { off++; continue; }
      var marker = dv.getUint8(off + 1);
      if (marker === 0xFF) { off++; continue; }                       // 詰め物
      if (marker === 0xD8 || marker === 0x01 || (marker >= 0xD0 && marker <= 0xD7)) { off += 2; continue; }
      if (marker === 0xD9 || marker === 0xDA) break;                  // 画像データ以降は見ない
      var segLen = dv.getUint16(off + 2);
      if (segLen < 2) break;
      var segStart = off + 4;
      if (marker === 0xE1 && segStart + 6 <= len && dv.getUint32(segStart) === 0x45786966 && dv.getUint16(segStart + 4) === 0) {
        try { parseTiff(dv, segStart + 6, Math.min(len, off + 2 + segLen), out); } catch (e) { /* EXIF が壊れていても続行 */ }
      }
      var isSof = (marker >= 0xC0 && marker <= 0xCF) && marker !== 0xC4 && marker !== 0xC8 && marker !== 0xCC;
      if (isSof && out.rawWidth == null && off + 9 <= len) {
        out.rawHeight = dv.getUint16(off + 5);
        out.rawWidth = dv.getUint16(off + 7);
      }
      off += 2 + segLen;
    }
    if (out.rawWidth != null) {
      out.ok = true;
      if (out.orientation >= 5 && out.orientation <= 8) { out.width = out.rawHeight; out.height = out.rawWidth; }
      else { out.width = out.rawWidth; out.height = out.rawHeight; }
    }
    return out;
  }

  function parseTiff(dv, t, end, out) {
    var le;
    var bo = dv.getUint16(t);
    if (bo === 0x4949) le = true; else if (bo === 0x4D4D) le = false; else return;
    if (dv.getUint16(t + 2, le) !== 42) return;
    var ifd0 = dv.getUint32(t + 4, le);
    var exifPtr = readIfd(dv, t, t + ifd0, le, end, function (tag, type, count, valOff) {
      if (tag === 0x0112 && type === 3) {
        var o = dv.getUint16(valOff, le);
        if (o >= 1 && o <= 8) out.orientation = o;
      }
    }, 0x8769);
    if (exifPtr) {
      readIfd(dv, t, t + exifPtr, le, end, function (tag, type, count, valOff) {
        if ((tag === 0x9003 || tag === 0x9004) && type === 2 && count >= 19 && !out.dateTime) {
          var p = t + dv.getUint32(valOff, le);
          var s = '';
          for (var i = 0; i < 19 && p + i < end; i++) s += String.fromCharCode(dv.getUint8(p + i));
          if (/^\d{4}:\d{2}:\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) out.dateTime = s;
        }
      });
    }
  }

  /** IFD を読み、各エントリを cb(tag,type,count,値の位置) に渡す。pointerTag のポインタ値があれば返す */
  function readIfd(dv, t, pos, le, end, cb, pointerTag) {
    if (pos + 2 > end) return 0;
    var n = dv.getUint16(pos, le);
    var ptr = 0;
    for (var i = 0; i < n; i++) {
      var e = pos + 2 + i * 12;
      if (e + 12 > end) break;
      var tag = dv.getUint16(e, le), type = dv.getUint16(e + 2, le), count = dv.getUint32(e + 4, le);
      cb(tag, type, count, e + 8);
      if (pointerTag && tag === pointerTag) ptr = dv.getUint32(e + 8, le);
    }
    return ptr;
  }

  /** "2026:12:10 14:15:03" をローカル時刻の Date にする */
  function toDate(s) {
    var m = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(s || '');
    if (!m) return null;
    return new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  }

  PTP.exif = { parse: parse, toDate: toDate };
})();
