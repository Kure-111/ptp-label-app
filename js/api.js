/* GAS の JSON API と、Google への直接 PUT（resumable）。window.PTP.api */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});

  function mkErr(kind, message, extra) {
    var e = new Error(message);
    e.kind = kind;            // net | auth | locked | app_outdated | config | bad_request | server | session_lost | cors
    if (extra) Object.assign(e, extra);
    return e;
  }

  /** GAS を呼ぶ。text/plain の単純リクエスト（CORS の事前確認が要らない） */
  function call(action, params, opts) {
    opts = opts || {};
    var s = PTP.settings.get();
    if (!s.gasUrl || !s.pass) return Promise.reject(mkErr('config', 'GAS の URL と合言葉が未設定です。'));
    var body = Object.assign({ action: action, pass: s.pass, appVersion: PTP.VERSION }, params || {});
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, opts.timeoutMs || 60000);
    return fetch(s.gasUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: JSON.stringify(body),
      redirect: 'follow',
      signal: ctrl.signal
    }).then(function (res) {
      clearTimeout(timer);
      if (!res.ok) throw mkErr('net', 'GAS が HTTP ' + res.status + ' を返しました。', { status: res.status });
      return res.text();
    }, function (e) {
      clearTimeout(timer);
      throw mkErr('net', (e && e.name === 'AbortError') ? '通信がタイムアウトしました。' : '通信できません（' + (e && e.message ? e.message : e) + '）');
    }).then(function (text) {
      var j;
      try { j = JSON.parse(text); } catch (e) {
        throw mkErr('server', 'GAS が JSON を返しませんでした。URL と公開設定（アクセスできるユーザー＝全員）を確認してください。');
      }
      if (!j || j.ok !== true) {
        var kind = (j && j.error) || 'server';
        throw mkErr(kind, (j && j.message) || 'GAS がエラーを返しました。');
      }
      return j;
    });
  }

  /** XHR で PUT（アップロードの進み具合が取れる）。status 0（CORS・通信断）は kind=net で reject */
  function put(uri, blob, headers, onProgress, timeoutMs) {
    return new Promise(function (resolve, reject) {
      var x = new XMLHttpRequest();
      x.open('PUT', uri, true);
      Object.keys(headers || {}).forEach(function (k) { x.setRequestHeader(k, headers[k]); });
      x.timeout = timeoutMs || 180000;
      if (onProgress && x.upload) x.upload.onprogress = function (ev) { if (ev.lengthComputable) onProgress(ev.loaded, ev.total); };
      x.onload = function () {
        var range = null;
        try { range = x.getResponseHeader('Range'); } catch (e) { range = null; }
        resolve({ status: x.status, range: range, text: x.responseText });
      };
      x.onerror = function () { reject(mkErr('net', '送信できません（通信断または接続先が受け付けません）。', { status: 0 })); };
      x.ontimeout = function () { reject(mkErr('net', '送信がタイムアウトしました。', { status: 0 })); };
      x.onabort = function () { reject(mkErr('net', '送信が中断されました。', { status: 0 })); };
      x.send(blob || null);
    });
  }

  /** 'bytes=0-1234' → 1235（届いたバイト数）。読めなければ null */
  function parseRange(r) {
    var m = /bytes=0-(\d+)/.exec(r || '');
    return m ? parseInt(m[1], 10) + 1 : null;
  }

  function blobToBase64(blob) {
    return new Promise(function (resolve, reject) {
      var fr = new FileReader();
      fr.onload = function () {
        var s = String(fr.result);
        resolve(s.slice(s.indexOf(',') + 1));
      };
      fr.onerror = function () { reject(fr.error || new Error('読み込めません')); };
      fr.readAsDataURL(blob);
    });
  }

  PTP.api = { call: call, put: put, parseRange: parseRange, blobToBase64: blobToBase64, mkErr: mkErr };
})();
