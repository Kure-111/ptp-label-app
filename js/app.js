/* 画面と操作。window.PTP.app */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});
  var U = PTP.util, store = PTP.store, settings = PTP.settings, sync = PTP.sync, api = PTP.api;
  var esc = U.esc;

  function $(id) { return document.getElementById(id); }
  var PURPOSES = [
    { k: '評価用', d: '精度を測る' },
    { k: '学習用', d: 'AIに覚えさせる' },
    { k: '未定', d: 'あとで決める' }
  ];

  var DRUGS = [];            // {priority,label,cohort,n}
  var DRUG_BY_P = {};
  var currentTab = 'capture';
  var prevTab = 'capture';
  var startForm = { purpose: null };
  var listFilter = 'active';  // 'active' | 'all' | sessionKey
  var thumbUrls = new Map();

  // ------------------------------------------------------------ 小さな部品
  var toastTimer = null;
  function toast(msg, ms) {
    var t = $('toast');
    t.textContent = msg; t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.hidden = true; }, ms || 2600);
  }
  function busy(on, text) {
    $('busy').hidden = !on;
    if (text) $('busy-text').textContent = text;
  }
  var dialogResolve = null;
  function confirmDialog(msg, opts) {
    opts = opts || {};
    $('dialog-msg').textContent = msg;
    $('dialog-ok').textContent = opts.ok || 'OK';
    $('dialog-cancel').textContent = opts.cancel || 'やめる';
    $('dialog-cancel').hidden = !!opts.single;
    $('dialog-ok').className = 'btn ' + (opts.danger ? 'danger' : 'primary');
    $('dialog').hidden = false;
    return new Promise(function (resolve) { dialogResolve = resolve; });
  }
  function closeDialog(v) {
    $('dialog').hidden = true;
    if (dialogResolve) { var r = dialogResolve; dialogResolve = null; r(v); }
  }

  function thumbUrl(p) {
    if (!p.thumb) return '';
    var c = thumbUrls.get(p.photoId);
    if (c && c.blob === p.thumb) return c.url;
    if (c) URL.revokeObjectURL(c.url);
    var url = URL.createObjectURL(p.thumb);
    thumbUrls.set(p.photoId, { blob: p.thumb, url: url });
    return url;
  }
  function bgStyle(p) {
    var u = thumbUrl(p);
    return u ? ' style="background-image:url(\'' + u + '\')"' : '';
  }

  function activeSession() {
    var k = settings.get().activeSession;
    return k ? store.session(k) : null;
  }
  function photosOf(key) { return store.photos().filter(function (p) { return p.sessionKey === key; }); }

  // ------------------------------------------------------------ 薬剤名一覧
  function loadDrugs() {
    return fetch('drug_list.json', { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('drug_list.json ' + r.status);
      return r.json();
    }).then(function (list) {
      DRUGS = list.map(function (d) { return { priority: d.priority, label: d.label, cohort: d.cohort, n: U.normalizeQuery(d.label) }; });
      DRUGS.sort(function (a, b) { return a.priority - b.priority; });
      DRUG_BY_P = {};
      DRUGS.forEach(function (d) { DRUG_BY_P[d.priority] = d; });
    });
  }

  // ------------------------------------------------------------ 状態ピルとバッジ
  function updatePill() {
    var s = sync.summary();
    var el = $('pill'), tx = $('pill-text');
    var cls = 'pill pill-idle', text;
    if (s.blocked && s.blocked.kind === 'auth') { cls = 'pill pill-err'; text = '合言葉が違います。研究者にリンクをもらい直してください'; }
    else if (!s.configured) { cls = 'pill pill-warn'; text = s.unsent ? '合言葉リンクから開いてください・未送信 ' + s.unsent + ' 枚' : '合言葉リンクから開いてください'; }
    else if (!s.online) { cls = 'pill pill-warn'; text = s.unsent ? 'オフライン・未送信 ' + s.unsent + ' 枚' : 'オフライン'; }
    else if (s.current) { cls = 'pill pill-busy'; text = '送信中 ' + Math.round(s.current.ratio * 100) + '%・未送信 ' + s.unsent + ' 枚'; }
    else if (s.unsent) { cls = s.failed ? 'pill pill-warn' : 'pill pill-busy'; text = s.failed ? '未送信 ' + s.unsent + ' 枚（再試行待ち）' : '未送信 ' + s.unsent + ' 枚'; }
    else if (s.photos) { cls = 'pill pill-ok'; text = 'すべて送信済み ✓'; }
    else { cls = 'pill pill-ok'; text = '準備OK'; }
    el.className = cls;
    tx.textContent = text;
    var b = $('tab-badge');
    b.hidden = !s.unsent;
    b.textContent = s.unsent > 99 ? '99+' : String(s.unsent);
  }

  // ------------------------------------------------------------ タブ
  function showTab(name) {
    if (name !== 'how' && name !== currentTab) prevTab = name;
    if (name === 'how' && currentTab !== 'how') prevTab = currentTab;
    currentTab = name;
    ['capture', 'list', 'status', 'how'].forEach(function (n) {
      $('view-' + n).hidden = (n !== name);
    });
    document.querySelectorAll('#tabbar .tab').forEach(function (b) {
      b.classList.toggle('active', b.dataset.tab === name);
    });
    $('title-text').textContent = $('view-' + name).dataset.title;
    renderCurrent(true);
    $('view-' + name).scrollTop = 0;
  }

  function renderCurrent(force) {
    var ae = document.activeElement;
    var typing = ae && /^(INPUT|TEXTAREA|SELECT)$/.test(ae.tagName) && $('view-' + currentTab).contains(ae);
    if (typing && !force) return;
    if (currentTab === 'capture') renderCapture();
    else if (currentTab === 'list') renderList();
    else if (currentTab === 'status') renderStatus();
    else if (currentTab === 'how') { if (force) renderHow(); }
  }

  // ------------------------------------------------------------ 状態の文言
  function imgStatus(p) {
    var s = sync.summary();
    if (p.img.state === 'verified') return { t: '到着確認済み ✓', c: 'ok' };
    if (s.current && s.current.photoId === p.photoId) return { t: '送信中 ' + Math.round(s.current.ratio * 100) + '%', c: 'busy' };
    if (p.err) return { t: '失敗・再試行待ち', c: 'err' };
    if (p.img.state === 'sent') return { t: '到着を確認中', c: 'busy' };
    if (p.img.state === 'uploading' && p.img.offset) return { t: '途中まで送信済み ' + Math.round(100 * p.img.offset / p.size) + '%', c: 'warn' };
    return { t: '端末に保存済み', c: '' };
  }
  function labelStatus(p) {
    if (!p.label) return { t: '正解 未入力', c: 'warn' };
    if (sync.photoState(p).labelPending) return p.labelErr ? { t: '正解 失敗・再試行待ち', c: 'err' } : { t: '正解 送信待ち', c: '' };
    return { t: '正解 到着確認済み ✓', c: 'ok' };
  }
  /** 切り出しの状態チップ。ラベルが無い写真には出さない（null） */
  function cropStatus(p) {
    var cs = sync.cropsOf(p);
    if (!p.label || !cs.length) return null;
    var done = cs.filter(function (c) { return c.state === 'verified'; }).length;
    var skip = cs.filter(function (c) { return c.state === 'skipped'; }).length;
    var t = '切り出し ' + (done + skip) + '/' + cs.length;
    if (skip) t += '（PCで補う ' + skip + '）';
    if (done + skip === cs.length && !(p.cropTrash && p.cropTrash.length)) return { t: t + (skip ? '' : ' ✓'), c: skip ? 'warn' : 'ok' };
    if (p.cropErr) return { t: t + ' 失敗・再試行待ち', c: 'err' };
    return { t: t, c: 'busy' };
  }
  function chip(st) { return '<span class="chip ' + st.c + '">' + esc(st.t) + '</span>'; }
  function shortId(id) { var m = /^(\d{8})_(\d{2})(\d{2})(\d{2})_([0-9a-z]{4})_(\d+)$/.exec(id); return m ? m[2] + ':' + m[3] + ' #' + m[6] : id; }

  // ------------------------------------------------------------ 撮影画面
  function renderCapture() {
    var v = $('view-capture');
    var s = settings.get();
    var sess = activeSession();
    var html = '';
    if (!settings.configured()) {
      html += '<div class="banner warn"><b>合言葉リンクから開いてください</b>（研究者にもらったリンク）。<br>撮影とラベル付けはこの端末に貯まり、リンクを開くと自動で送ります。</div>';
    }
    if (!sess) {
      html += '<div class="card"><h2>撮影を始める</h2><p class="sub">写真の用途を決めてから撮影します（あとから変えられません）。</p>';
      html += '<label class="field">撮影者の略称</label><input type="text" id="in-photographer" maxlength="8" placeholder="例: M" value="' + esc(s.photographer || '') + '" autocomplete="off">';
      html += '<label class="field">用途（必ず選ぶ）</label><div class="purposes">';
      PURPOSES.forEach(function (p) {
        html += '<button type="button" class="purpose' + (startForm.purpose === p.k ? ' on' : '') + '" data-purpose="' + p.k + '">' + p.k + '<small>' + p.d + '</small></button>';
      });
      html += '</div><div style="height:14px"></div><button id="btn-start" class="btn primary block big" type="button">撮影を始める</button></div>';
      html += '<div class="sub" style="text-align:center">未送信の写真は、次に開いたとき自動で続きから送ります。<br><a class="link" data-go="how">仕組みを見る ›</a></div>';
    } else {
      var list = photosOf(sess.key);
      var labeled = list.filter(function (p) { return p.label; }).length;
      html += '<div class="card"><div class="row between"><div><div class="sub">いまの撮影</div><div style="font-size:20px;font-weight:800">' + esc(sess.purpose) + '</div></div>';
      html += '<div style="text-align:right"><div class="sub">撮影者 ' + esc(sess.photographer) + '</div><div class="sub mono">' + (sess.remoteId ? esc(sess.remoteId) : '番号は送信時に付きます') + '</div></div></div>';
      html += '<div class="row" style="margin-top:10px;gap:14px"><div><b style="font-size:24px">' + list.length + '</b> <span class="sub">枚撮影</span></div><div><b style="font-size:24px">' + labeled + '</b> <span class="sub">枚ラベル済み</span></div></div></div>';
      html += '<button id="btn-camera" class="btn primary block big cam-btn" type="button">📷 撮影する</button>';
      html += '<div style="height:10px"></div><button id="btn-library" class="btn block" type="button">ライブラリから選ぶ</button>';
      var unl = list.filter(function (p) { return !p.label; });
      if (unl.length) {
        html += '<div class="banner info" style="margin-top:14px">ラベル未入力の写真が <b>' + unl.length + '</b> 枚あります。<br><a data-open="' + unl[0].photoId + '">最初の1枚を開く ›</a></div>';
      }
      if (list.length) {
        html += '<h3>最近の写真</h3><div class="thumbs">';
        list.slice(0, 10).forEach(function (p) {
          html += '<div class="t" data-open="' + p.photoId + '"' + bgStyle(p) + '><span class="mini">' + (p.label ? p.label.objects.length + '枠' : '未') + '</span></div>';
        });
        html += '</div>';
      }
      html += '<div style="height:16px"></div><button id="btn-end" class="btn block" type="button">この撮影を終える</button>';
    }
    v.innerHTML = html;
  }

  function startSession() {
    var name = ($('in-photographer').value || '').trim();
    if (!name) { toast('撮影者の略称を入れてください'); $('in-photographer').focus(); return; }
    if (!startForm.purpose) { toast('用途を選んでください'); return; }
    var now = new Date();
    var sess = {
      key: 'c' + U.randHex(14), purpose: startForm.purpose, photographer: name,
      startedAt: U.isoLocal(now), startedMs: now.getTime(), remoteId: null, endedAt: null, endSent: false, err: null
    };
    settings.set({ photographer: name, activeSession: sess.key });
    store.saveSession(sess).then(function () {
      renderCapture();
      toast('撮影を始めました');
      if (settings.configured()) sync.ensureRemote(sess.key).then(function () { renderCurrent(); updatePill(); }, function () { /* 後で再試行 */ });
    });
  }

  function endSession() {
    var sess = activeSession();
    if (!sess) return;
    var s = sync.summary();
    var msg = '撮影を終えます。';
    if (s.unsent) msg += '\n未送信の写真が ' + s.unsent + ' 枚あります。端末に保存してあるので、アプリを開いたとき続きから送ります。';
    var unl = photosOf(sess.key).filter(function (p) { return !p.label; }).length;
    if (unl) msg += '\nラベル未入力の写真が ' + unl + ' 枚あります（一覧からあとで入力できます）。';
    confirmDialog(msg, { ok: '終える' }).then(function (ok) {
      if (!ok) return;
      sess.endedAt = U.isoLocal(new Date());
      if (!photosOf(sess.key).length && !sess.remoteId) sess.endSent = true;
      settings.set({ activeSession: null });
      startForm.purpose = null;
      store.saveSession(sess).then(function () { renderCapture(); sync.kick(true); });
    });
  }

  // ------------------------------------------------------------ 写真の取り込み
  function loadImage(blob) {
    return new Promise(function (resolve, reject) {
      var url = URL.createObjectURL(blob);
      var im = new Image();
      im.onload = function () { resolve({ im: im, url: url }); };
      im.onerror = function () { URL.revokeObjectURL(url); reject(new Error('画像を読み込めません')); };
      im.src = url;
    });
  }
  function canvasToBlob(cv, q) {
    return new Promise(function (resolve, reject) {
      cv.toBlob(function (b) { b ? resolve(b) : reject(new Error('画像の書き出しに失敗')); }, 'image/jpeg', q);
    });
  }

  /** JPEG 以外（PNG など）は、小さければ JPEG にして取り込む。大きいものは断る */
  async function toJpeg(file) {
    var ld = await loadImage(file);
    var w = ld.im.naturalWidth, h = ld.im.naturalHeight;
    if (w * h > 16000000) { URL.revokeObjectURL(ld.url); throw new Error('JPEG 以外で大きすぎる画像は取り込めません'); }
    var cv = document.createElement('canvas'); cv.width = w; cv.height = h;
    cv.getContext('2d').drawImage(ld.im, 0, 0);
    URL.revokeObjectURL(ld.url);
    return canvasToBlob(cv, 0.95);
  }

  /** 縮小画像・サムネイル・向きの照合・自動枠を作る。原本は触らない */
  async function prepare(p, blob) {
    var ld = await loadImage(blob);
    var W = p.width, H = p.height;
    p.sizeCheck = (ld.im.naturalWidth === W && ld.im.naturalHeight === H) ? 'ok' : 'mismatch';
    p.naturalSize = [ld.im.naturalWidth, ld.im.naturalHeight];
    var sc = Math.min(1, 2048 / Math.max(W, H));
    var vw = Math.max(1, Math.round(W * sc)), vh = Math.max(1, Math.round(H * sc));
    var cv = document.createElement('canvas'); cv.width = vw; cv.height = vh;
    var ctx = cv.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(ld.im, 0, 0, vw, vh);       // <img> は EXIF の向きを適用して描く
    ld.im.src = ''; URL.revokeObjectURL(ld.url);
    var viewBlob = await canvasToBlob(cv, 0.88);
    var ts = Math.min(1, 320 / Math.max(vw, vh));
    var tc = document.createElement('canvas'); tc.width = Math.max(1, Math.round(vw * ts)); tc.height = Math.max(1, Math.round(vh * ts));
    tc.getContext('2d').drawImage(cv, 0, 0, tc.width, tc.height);
    p.thumb = await canvasToBlob(tc, 0.72);
    p.view = { w: vw, h: vh };
    await store.putView(p.photoId, viewBlob);
    var det = await runDetect(cv, W, H);
    p.autoBoxes = det.boxes; p.detect = det.info;
    cv.width = 1; cv.height = 1;
  }

  async function runDetect(cv, W, H) {
    var D = window.PTPDetect;
    if (!D || typeof D.detectBoxes !== 'function') return { boxes: [], info: { ran: false } };
    try {
      var t0 = performance.now();
      var s = Math.min(1, 1024 / Math.max(cv.width, cv.height));
      var w = Math.max(1, Math.round(cv.width * s)), h = Math.max(1, Math.round(cv.height * s));
      var c2 = document.createElement('canvas'); c2.width = w; c2.height = h;
      var x2 = c2.getContext('2d'); x2.drawImage(cv, 0, 0, w, h);
      var id = x2.getImageData(0, 0, w, h);
      var res = await Promise.resolve(D.detectBoxes({ width: w, height: h, data: id.data }));
      var fx = W / w, fy = H / h;
      var boxes = (res || []).map(function (b) {
        return { x0: Math.max(0, b.x0 * fx), y0: Math.max(0, b.y0 * fy), x1: Math.min(W, b.x1 * fx), y1: Math.min(H, b.y1 * fy), score: b.score };
      }).filter(function (b) { return b.x1 - b.x0 > 20 && b.y1 - b.y0 > 20; });
      return { boxes: boxes, info: { ran: true, count: boxes.length, ms: Math.round(performance.now() - t0) } };
    } catch (e) {
      return { boxes: [], info: { ran: true, error: String(e && e.message || e) } };
    }
  }

  async function ingest(file) {
    var buf = await file.arrayBuffer();
    var info = PTP.exif.parse(buf.slice(0, 1 << 20));
    var blob = file;
    if (!info.ok) {
      blob = await toJpeg(file);
      buf = await blob.arrayBuffer();
      info = PTP.exif.parse(buf.slice(0, 1 << 20));
      if (!info.ok) throw new Error('JPEG として読めません');
    }
    var sha = await U.sha256Hex(buf);
    if (sha) {
      var dup = store.photos().find(function (q) { return q.sha256 === sha; });
      if (dup) { toast('同じ写真は保存済みです'); return dup; }
    }
    var sess = activeSession();
    var d = PTP.exif.toDate(info.dateTime) || (file.lastModified ? new Date(file.lastModified) : new Date());
    var seq = settings.nextSeq(U.ymd(d));
    var photoId = U.ymd(d) + '_' + U.hms(d) + '_' + settings.get().deviceId + '_' + U.pad(seq, 3);
    var p = {
      photoId: photoId, sessionKey: sess.key, purpose: sess.purpose, createdAt: Date.now(),
      capturedAt: U.isoLocal(d), size: blob.size, mime: 'image/jpeg', sha256: sha,
      rawWidth: info.rawWidth, rawHeight: info.rawHeight, orientation: info.orientation, width: info.width, height: info.height,
      sizeCheck: 'unchecked', thumb: null, view: null, autoBoxes: null, detect: null, draft: null,
      label: null, labelVersion: 0, labelSentVersion: -1, labelState: 'none', labelErr: null,
      img: { state: 'queued', method: null, uri: null, offset: 0 }, blobDeleted: false, err: null
    };
    await store.putBlob(photoId, blob);            // まず原本を守る
    await store.savePhoto(p);
    sync.kick(false);                               // 送信はここから始まる（ラベル付けを待たない）
    try { await prepare(p, blob); } catch (e) { p.prepError = String(e && e.message || e); }
    await store.savePhoto(p);
    return p;
  }

  async function handleFiles(files) {
    var sess = activeSession();
    if (!sess) { toast('先に「撮影を始める」を押してください'); return; }
    files = Array.from(files || []);
    if (!files.length) return;
    busy(true, files.length > 1 ? '保存中… (0/' + files.length + ')' : '保存中…');
    var made = [];
    for (var i = 0; i < files.length; i++) {
      try {
        var p = await ingest(files[i]);
        if (p) made.push(p);
      } catch (e) {
        toast('取り込めませんでした: ' + (e && e.message ? e.message : e), 4000);
      }
      if (files.length > 1) $('busy-text').textContent = '保存中… (' + (i + 1) + '/' + files.length + ')';
    }
    busy(false);
    checkStorage();
    renderCurrent(true);
    updatePill();
    if (made.length) {
      var first = made[0];
      if (made.length > 1) toast(made.length + ' 枚を保存しました');
      if (first.sizeCheck === 'mismatch') toast('注意: ブラウザが読んだ画像の大きさがEXIFの向きと合いません', 4500);
      openLabeler(first.photoId);
    }
  }

  function checkStorage() {
    if (!(navigator.storage && navigator.storage.estimate)) return;
    navigator.storage.estimate().then(function (e) {
      if (e.quota && e.usage != null && e.quota - e.usage < 300 * 1024 * 1024) {
        toast('端末の空き容量が少なくなっています（残り ' + U.fmtBytes(e.quota - e.usage) + '）', 5000);
      }
    }, function () { /* 無視 */ });
  }

  // ------------------------------------------------------------ 一覧
  function renderList() {
    var v = $('view-list');
    var sessions = store.sessions();
    var photos = store.photos();
    var active = activeSession();
    var filter = listFilter;
    if (filter === 'active' && !active) filter = 'all';
    var shown = photos.filter(function (p) {
      if (filter === 'all') return true;
      if (filter === 'active') return p.sessionKey === active.key;
      return p.sessionKey === filter;
    });
    var html = '<div class="row" style="margin-bottom:10px"><select id="list-filter" class="grow">';
    if (active) html += '<option value="active"' + (filter === 'active' ? ' selected' : '') + '>いまの撮影</option>';
    html += '<option value="all"' + (filter === 'all' ? ' selected' : '') + '>すべて（' + photos.length + ' 枚）</option>';
    sessions.forEach(function (s) {
      html += '<option value="' + s.key + '"' + (filter === s.key ? ' selected' : '') + '>' + esc(s.purpose) + ' ' + esc((s.remoteId || s.startedAt.slice(0, 16).replace('T', ' '))) + '</option>';
    });
    html += '</select></div>';
    if (!shown.length) {
      html += '<div class="empty">まだ写真がありません。<br>「撮影」タブから撮影を始めてください。</div>';
    } else {
      html += '<div class="grid">';
      shown.slice(0, 120).forEach(function (p) {
        var ls = labelStatus(p), is = imgStatus(p), cs = cropStatus(p);
        html += '<div class="photo-card" data-open="' + p.photoId + '"><div class="img"' + bgStyle(p) + '></div><div class="meta"><b>' + esc(shortId(p.photoId)) + '</b> ';
        html += '<span class="sub">' + (p.label ? p.label.objects.length + ' 物体' : '未入力') + '</span><div class="chips">' + chip(is) + chip(ls) + (cs ? chip(cs) : '') + '</div></div></div>';
      });
      html += '</div>';
      if (shown.length > 120) html += '<p class="sub" style="text-align:center">新しい 120 枚を表示しています</p>';
    }
    v.innerHTML = html;
  }

  // ------------------------------------------------------------ 送信状況
  function renderStatus() {
    var v = $('view-status');
    var s = sync.summary();
    var html = '';
    if (s.blocked && s.blocked.kind === 'auth') html += '<div class="banner err"><b>合言葉が違います。</b> 研究者にリンクをもらい直してください。新しいリンクを開くと、自動で送信を再開します。</div>';
    if (!s.configured) html += '<div class="banner warn"><b>合言葉リンクから開いてください</b>（研究者にもらったリンク）。写真は端末に保存されています。</div>';
    else if (!s.online) html += '<div class="banner warn">オフラインです。つながると自動で続きから送ります。</div>';
    var pct = s.bytesTotal ? Math.round(100 * s.bytesSent / s.bytesTotal) : 100;
    html += '<div class="card"><div class="stat-grid"><div><div class="n" style="color:var(--ok)">' + s.sent + '</div><div class="l">送信済み（枚）</div></div>';
    html += '<div><div class="n" style="color:var(--accent)">' + s.unsent + '</div><div class="l">未送信（枚）</div></div>';
    html += '<div><div class="n" style="color:' + (s.failed ? 'var(--err)' : 'var(--sub)') + '">' + s.failed + '</div><div class="l">失敗・再試行待ち（枚）</div></div></div>';
    html += '<div class="breakdown"><div class="sub"><b>未送信の内訳</b>（1枚の写真は、写真 → 正解 → 切り出し の順に送ります）</div><div class="bd-row"><span>写真</span><b>' + s.imgPending + ' 枚</b></div><div class="bd-row"><span>正解データ</span><b>' + s.labelsPending + ' 枚</b></div><div class="bd-row"><span>切り出し</span><b>' + s.cropsPending + ' 個</b></div>' +
      (s.cropsTotal ? '<div class="sub" style="margin-top:4px">切り出し 送信済み ' + s.cropsDone + ' ／ 全 ' + s.cropsTotal + ' 個' + (s.cropsSkipped ? '（うち ' + s.cropsSkipped + ' 個はPCで作ります）' : '') + '</div>' : '') + '</div>';
    html += '<div class="bar ' + (s.unsent ? '' : 'ok') + '"><i style="width:' + pct + '%"></i></div>';
    html += '<div class="row between sub" style="margin-top:6px"><span>写真 ' + U.fmtBytes(s.bytesSent) + ' / ' + U.fmtBytes(s.bytesTotal) + '</span><span>方式 ' + s.method + (s.method === 'B' ? '（直接）' : '（GAS経由）') + '</span></div>';
    html += '<div style="height:10px"></div><button id="btn-resend" class="btn block small" type="button"' + (s.configured ? '' : ' disabled') + '>今すぐ送信する</button></div>';
    var photos = store.photos();
    if (!photos.length) html += '<div class="empty">送信する写真はまだありません。</div>';
    photos.slice(0, 60).forEach(function (p) {
      var is = imgStatus(p), ls = labelStatus(p), cs = cropStatus(p);
      var cur = s.current && s.current.photoId === p.photoId;
      html += '<div class="card send-card" data-open="' + p.photoId + '"><div class="th"' + bgStyle(p) + '></div><div class="grow"><div class="row between"><b>' + esc(shortId(p.photoId)) + '</b><span class="sub">' + U.fmtBytes(p.size) + '</span></div>';
      html += '<div class="chips">' + chip({ t: '写真 ' + is.t, c: is.c }) + chip(ls) + (cs ? chip(cs) : '') + '</div>';
      if (cur) html += '<div class="mini-bar"><i style="width:' + Math.round(s.current.ratio * 100) + '%"></i></div>';
      if (p.err) html += '<div class="errline">' + esc(p.err.message) + '（' + p.err.count + '回目）</div>';
      if (p.labelErr) html += '<div class="errline">正解: ' + esc(p.labelErr.message) + '</div>';
      if (p.cropErr) html += '<div class="errline">切り出し: ' + esc(p.cropErr.message) + '（' + p.cropErr.count + '回目）</div>';
      html += '</div></div>';
    });
    if (photos.length > 60) html += '<p class="sub" style="text-align:center">新しい 60 枚を表示しています</p>';
    v.innerHTML = html;
  }

  // ------------------------------------------------------------ 設定
  function renderSettings() {
    var v = $('admin-body');
    var s = settings.get();
    var html = '<div class="card"><h2>接続</h2>';
    html += '<label class="field" for="set-gas">GAS の URL</label><input type="url" id="set-gas" inputmode="url" placeholder="https://script.google.com/macros/s/…/exec" value="' + esc(s.gasUrl) + '" autocomplete="off" autocapitalize="off" spellcheck="false">';
    html += '<label class="field" for="set-pass">合言葉</label><input type="password" id="set-pass" value="' + esc(s.pass) + '" autocomplete="off">';
    html += '<div style="height:12px"></div><div class="row"><button id="btn-save-conn" class="btn primary grow" type="button">保存して接続テスト</button></div><div id="conn-result" style="margin-top:10px"></div>';
    html += '<label class="field" for="set-import">設定リンクを貼り付けて取り込む</label><div class="row"><input type="text" id="set-import" placeholder="…#k=… のリンク" autocomplete="off" autocapitalize="off"><button id="btn-import" class="btn small" type="button">取り込む</button></div>';
    html += '<div class="sub" style="margin-top:6px">ホーム画面に追加したアプリは、Safari とは別の保存領域になります。リンクを Safari で開いたあと、ここに貼り付けても取り込めます。</div>';
    html += '<div style="height:10px"></div><button id="btn-copylink" class="btn small" type="button"' + (settings.configured() ? '' : ' disabled') + '>リンクを作る（QR・コピー）</button><div id="admin-qr" style="margin-top:12px" hidden></div></div>';

    html += '<div class="card"><h2>撮影</h2><label class="field" for="set-photog">撮影者の略称（既定）</label><input type="text" id="set-photog" maxlength="8" value="' + esc(s.photographer) + '">';
    html += '<div class="switch-row" style="margin-top:12px"><div><b>届いたら端末から原本を消す</b><div class="sub">到着確認のあとだけ消します（縮小画像は残るので、あとからラベルを直せます）</div></div><input type="checkbox" id="set-autodel"' + (s.autoDelete ? ' checked' : '') + '></div>';
    html += '<label class="field" for="set-method">送信方式</label><select id="set-method">';
    [['auto', '自動（まず直接送信、だめならGAS経由）'], ['B', 'B: 直接送信のみ'], ['A', 'A: GAS経由のみ']].forEach(function (o) {
      html += '<option value="' + o[0] + '"' + (s.method === o[0] ? ' selected' : '') + '>' + o[1] + '</option>';
    });
    html += '</select><div class="sub" style="margin-top:6px">いまの方式: <b>' + sync.summary().method + '</b>' + (s.learnedMethod ? '（直接送信が通らなかったため自動で切り替えました）' : '') + '</div>';
    if (s.learnedMethod) html += '<div style="height:8px"></div><button id="btn-reset-method" class="btn small" type="button">自動に戻して直接送信を試す</button>';
    html += '</div>';

    html += '<div class="card"><h2>この端末</h2><dl class="kv"><dt>端末ID</dt><dd class="mono">' + esc(s.deviceId) + '</dd><dt>バージョン</dt><dd>' + PTP.VERSION + '</dd><dt>端末内の保存</dt><dd id="kv-storage">確認中…</dd><dt>消えにくい保存</dt><dd id="kv-persist">確認中…</dd></dl>';
    html += '<div style="height:10px"></div><button class="btn block small" type="button" data-go="how">アプリの仕組みを見る</button></div>';
    v.innerHTML = html;
    storageInfo();
  }

  function storageInfo() {
    if (navigator.storage && navigator.storage.estimate) {
      navigator.storage.estimate().then(function (e) {
        var el = $('kv-storage');
        if (el) el.textContent = U.fmtBytes(e.usage) + ' 使用 / 上限の目安 ' + U.fmtBytes(e.quota);
      }, function () {});
    } else { var el = $('kv-storage'); if (el) el.textContent = '取得できません'; }
    if (navigator.storage && navigator.storage.persisted) {
      navigator.storage.persisted().then(function (p) {
        var el = $('kv-persist');
        if (el) el.textContent = p ? '保証されています（消えにくい）' : 'まだです（ホーム画面に追加すると通りやすくなります）';
      }, function () {});
    } else { var e2 = $('kv-persist'); if (e2) e2.textContent = '非対応'; }
  }

  /** 合言葉入りリンク（#k=<base64url(合言葉)>）または旧形式（#setup=<base64url(JSON)>）を取り込む。貼り付けた文字列そのもの（base64url だけ）も受け付ける */
  function applySetup(code) {
    var str = String(code || '').trim();
    var mk = /#k=([A-Za-z0-9_\-]+)/.exec(str);
    if (mk) {
      var pk;
      try { pk = U.b64urlDecode(mk[1]); } catch (e) { return false; }
      if (!pk) return false;
      settings.set({ pass: pk, learnedMethod: null, learnedFor: '' });
      return true;
    }
    var m = /#setup=([A-Za-z0-9_\-]+)/.exec(str);
    var raw = m ? m[1] : str;
    var o;
    try { o = JSON.parse(U.b64urlDecode(raw)); } catch (e) { return false; }
    if (!o || typeof o.pass !== 'string' || !o.pass) return false;
    var patch = { pass: o.pass, learnedMethod: null, learnedFor: '' };
    if (typeof o.gasUrl === 'string' && o.gasUrl) {
      if (!/^https?:\/\//.test(o.gasUrl)) return false;
      patch.gasUrl = o.gasUrl.trim();
    } else patch.gasUrl = settings.DEFAULT_GAS_URL;   // gasUrl が無ければ既定値
    settings.set(patch);
    return true;
  }

  // ------------------------------------------------------------ 隠しメニュー（研究者用。画面上部のタイトルを長押し）
  function openAdmin() {
    renderSettings();
    $('admin').hidden = false;
    $('admin-body').scrollTop = 0;
  }
  function showAdminQr(link) {
    var box = $('admin-qr');
    if (!box) return;
    box.hidden = false;
    box.innerHTML = '<div class="sub">iPhone のカメラで読むと、合言葉が設定されます。</div><div style="text-align:center;margin:8px 0"><canvas id="admin-qr-canvas" style="width:min(80vw,320px);height:auto;image-rendering:pixelated;border:1px solid var(--line);border-radius:8px;background:#fff"></canvas></div><div class="mono" id="admin-qr-link" style="word-break:break-all;font-size:12px">' + esc(link) + '</div>';
    try { PTP.qr.draw($('admin-qr-canvas'), link, 8); } catch (e) { box.innerHTML = '<div class="banner err">QR を作れませんでした: ' + esc(e.message) + '</div>'; }
  }
  function closeAdmin() { $('admin').hidden = true; updatePill(); renderCurrent(true); }
  function wireLongPress() {
    var el = document.querySelector('#topbar .title'), timer = null, sx = 0, sy = 0;
    function cancel() { if (timer) { clearTimeout(timer); timer = null; } }
    el.addEventListener('pointerdown', function (e) {
      cancel(); sx = e.clientX; sy = e.clientY;
      timer = setTimeout(function () { timer = null; openAdmin(); }, 1000);
    });
    el.addEventListener('pointermove', function (e) { if (timer && Math.hypot(e.clientX - sx, e.clientY - sy) > 10) cancel(); });
    ['pointerup', 'pointercancel', 'pointerleave'].forEach(function (n) { el.addEventListener(n, cancel); });
    el.addEventListener('contextmenu', function (e) { e.preventDefault(); });
  }

  /** 合言葉が合っているか確かめる（違えば、ピルと案内に『合言葉が違います』を出す） */
  function verifyPass() {
    if (!settings.configured()) return;
    api.call('ping', {}, { timeoutMs: 20000 }).then(function () {}, function (e) {
      if (e.kind === 'auth') { sync.markAuthBlocked(e.message); updatePill(); renderCurrent(false); }
    });
  }

  function testConnection(box) {
    box.innerHTML = '<div class="banner info"><span class="spinner" style="display:inline-block;vertical-align:middle"></span> 接続を確かめています…</div>';
    return api.call('ping', {}, { timeoutMs: 30000 }).then(function (r) {
      var msg = '接続できました。';
      if (!r.rootConfigured || !r.rootOk) {
        box.innerHTML = '<div class="banner warn"><b>合言葉は合っていますが、保存先フォルダが開けません。</b><br>GAS 側の 初期設定 を実行してください（gas/デプロイ手順.md）。</div>';
        return;
      }
      box.innerHTML = '<div class="banner ok"><b>' + msg + '</b><br>保存先: ' + esc(r.rootName || '') + (r.mock ? '（試験用の偽GAS）' : '') + '</div>';
    }, function (e) {
      if (e.kind === 'auth') sync.markAuthBlocked(e.message);
      var hint = e.kind === 'auth' ? '合言葉が違います。' : e.message;
      box.innerHTML = '<div class="banner err"><b>接続できませんでした。</b><br>' + esc(hint) + '</div>';
    });
  }

  // ------------------------------------------------------------ 仕組み
  function renderHow() {
    var v = $('view-how');
    var arrowDefs = '<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" class="head"/></marker>' +
      '<marker id="ah2" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto"><path d="M0 0L10 5L0 10z" class="head alt"/></marker></defs>';
    function badge(x, y, t) {
      return '<circle cx="' + x + '" cy="' + y + '" r="11" class="bd"/><text class="b" x="' + x + '" y="' + (y + 4.5) + '" text-anchor="middle" style="font-size:12px">' + t + '</text>';
    }
    var flow = '<svg viewBox="0 0 360 470" role="img" aria-label="データの流れ図">' + arrowDefs +
      '<rect class="node accent" x="60" y="8" width="240" height="100" rx="16"/>' +
      '<text class="b" x="180" y="34" text-anchor="middle">iPhone（このアプリ）</text>' +
      '<text class="s" x="180" y="56" text-anchor="middle">撮影 → 枠をつける → 薬剤名を選ぶ</text>' +
      '<text class="s" x="180" y="76" text-anchor="middle">撮った写真はすぐ端末内に保存</text>' +
      '<text class="s" x="180" y="94" text-anchor="middle">（アプリを閉じても消えません）</text>' +
      '<rect class="node" x="8" y="214" width="150" height="86" rx="16"/>' +
      '<text class="b" x="83" y="240" text-anchor="middle">研究者のGAS</text>' +
      '<text class="s" x="83" y="260" text-anchor="middle">合言葉の確認</text><text class="s" x="83" y="278" text-anchor="middle">送り先の発行</text>' +
      '<rect class="node ok" x="202" y="214" width="150" height="86" rx="16"/>' +
      '<text class="b" x="277" y="240" text-anchor="middle">研究者の</text><text class="b" x="277" y="258" text-anchor="middle">Googleドライブ</text><text class="s" x="277" y="280" text-anchor="middle">写真と正解が届く</text>' +
      '<rect class="node" x="202" y="388" width="150" height="76" rx="16"/>' +
      '<text class="b" x="277" y="414" text-anchor="middle">研究者のPC</text><text class="s" x="277" y="434" text-anchor="middle">PNG化・検証・一覧CSV</text>' +
      '<path class="arrow" d="M96 108 L66 214" marker-end="url(#ah)"/>' + badge(78, 158, '1') +
      '<path class="arrow alt" d="M122 214 L152 108" marker-end="url(#ah2)"/>' + badge(138, 158, '2') +
      '<path class="arrow" d="M262 108 L282 214" marker-end="url(#ah)"/>' + badge(276, 158, '3') +
      '<path class="arrow alt" d="M158 236 L202 236" marker-end="url(#ah2)"/>' + badge(180, 236, '3\'') +
      '<path class="arrow" d="M158 280 L202 280" marker-end="url(#ah)"/>' + badge(180, 280, '4') +
      '<path class="arrow" d="M277 300 L277 388" marker-end="url(#ah)"/>' + badge(277, 344, '5') +
      '</svg>';
    var steps = '<svg viewBox="0 0 360 440" role="img" aria-label="アプリを閉じたときの流れ">' +
      '<line x1="30" y1="34" x2="30" y2="366" stroke="var(--line)" stroke-width="3"/>' +
      [['撮影', '撮った瞬間に端末へ保存します（消えません）', 'accent'],
       ['裏で送信', 'ラベル付けを待たず、写真を送り始めます', 'accent'],
       ['閉じる・画面ロック', 'iPhoneの制限で、送信はここで一時停止', 'warn'],
       ['次に開く', '届いた所の続きから自動で再開します', 'accent'],
       ['到着確認 → 端末から削除', 'ドライブに届いたと確認できてから消します', 'ok']
      ].map(function (s, i) {
        var y = 34 + i * 83;
        return '<circle cx="30" cy="' + y + '" r="14" class="node ' + s[2] + '"/><text class="b" x="30" y="' + (y + 5) + '" text-anchor="middle">' + (i + 1) + '</text>' +
          '<text class="b" x="58" y="' + (y - 3) + '">' + s[0] + '</text><text class="s" x="58" y="' + (y + 17) + '">' + s[1] + '</text>';
      }).join('') + '</svg>';
    var html = '<div class="how"><button class="btn-text" type="button" data-back="1" style="padding-left:0">‹ 戻る</button><h2>このアプリの仕組み</h2>';
    html += '<p>薬剤の写真を撮り、写っている薬剤ごとに枠と薬剤名をつけて、研究者のGoogleドライブへ送るアプリです。撮影する人はGoogleにログインしません。</p>';
    html += '<h3>データの流れ</h3><div class="svg-card">' + flow + '</div><ol>' +
      '<li>合言葉と、写真の情報（数KB）をGASに送ります。</li>' +
      '<li>GASが、その写真1枚専用の送り先URLを返します。</li>' +
      '<li>写真本体は、その送り先へ直接送ります（方式B）。</li>' +
      '<li>3' + '′' + ' 直接送れないときは、GAS経由に自動で切り替えます（方式A。少し遅くなります）。正解（枠と薬剤名）はGASが保存します。</li>' +
      '<li>研究者のPCで、PNG化と検査をします。</li></ol>';
    html += '<h3>アプリを閉じたとき</h3><div class="svg-card">' + steps + '</div>';
    html += '<p><b>iPhoneのSafariには、アプリを閉じたあとに送信を続ける仕組みがありません。</b>そのため、撮った写真はまず端末に保存し、次に開いたとき途中から自動で続けて送ります。上の「未送信 n」が0になるまで、できれば送信が終わるまでアプリを開いたままにしてください。</p>';
    html += '<h3>困ったとき</h3><ul><li>「未送信」が減らない → 電波とWi-Fiを確かめ、送信状況タブの「今すぐ送信する」を押します。</li><li>「合言葉が違います」 → 研究者に新しいリンクをもらい、開き直します。</li><li>圏外でも撮影・ラベル付けは続けられます。つながると自動で送ります。</li><li>ホーム画面に追加（共有ボタン →「ホーム画面に追加」）すると、端末内の保存が消えにくくなります。</li></ul></div>';
    v.innerHTML = html;
  }

  // ------------------------------------------------------------ ラベル付け
  var labeler = null;
  var lb = { photo: null, dirty: false, sheetBox: null };

  function ensureLabeler() {
    if (!labeler) {
      labeler = new PTP.Labeler($('lb-canvas'), $('lb-stage'));
      labeler.onSelect = function () { renderPanel(); };
      labeler.onChange = function () { lb.dirty = true; renderPanel(); };
      labeler.onCreate = function (b) { lb.dirty = true; openSheet(b); };
      labeler.onMode = function (on) { $('lb-draw').setAttribute('aria-pressed', on ? 'true' : 'false'); };
    }
    return labeler;
  }

  function cloneObjects(arr) {
    return arr.map(function (o) {
      return {
        id: null, x0: o.x0, y0: o.y0, x1: o.x1, y1: o.y1, name: o.name || null, nameSource: o.nameSource || null,
        catalogPriority: o.catalogPriority == null ? null : o.catalogPriority, form: o.form || 'フル', side: o.side || '表',
        boxSource: o.boxSource || 'manual', note: o.note || ''
      };
    });
  }

  async function openLabeler(photoId) {
    var p = store.photo(photoId);
    if (!p) return;
    lb.photo = p; lb.dirty = false;
    $('labeler').hidden = false;
    $('lb-title').textContent = shortId(photoId) + '・' + p.purpose;
    $('lb-privacy').checked = !!(p.label && p.label.noPersonalInfo);
    var L = ensureLabeler();
    L.defaults = { form: settings.get().lastForm, side: settings.get().lastSide };
    L.resize();
    L.setBoxes([]);
    L.setDrawMode(false);
    L.setImage(null, p.width, p.height);
    $('lb-busy').hidden = false;
    $('lb-busy-text').textContent = '画像を読み込んでいます…';
    renderPanel();
    var vb = await store.getView(photoId);
    if (!vb && !p.blobDeleted) {
      // 縮小画像が無ければ原本から作り直す
      var ob = await store.getBlob(photoId);
      if (ob) { try { await prepare(p, ob); await store.savePhoto(p); vb = await store.getView(photoId); } catch (e) { /* 下で扱う */ } }
    }
    if (!vb) { $('lb-busy').hidden = true; toast('画像を読み込めません', 4000); return; }
    var bmp = null;
    try { bmp = await createImageBitmap(vb); } catch (e) {
      var ld = await loadImage(vb); bmp = ld.im;
    }
    if (lb.photo !== p) return;
    L.setImage(bmp, p.width, p.height);
    var boxes;
    if (p.draft) boxes = cloneObjects(p.draft);
    else if (p.label) boxes = cloneObjects(p.label.objects);
    else boxes = (p.autoBoxes || []).map(function (b) {
      return { id: null, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, name: null, nameSource: null, catalogPriority: null, form: settings.get().lastForm, side: settings.get().lastSide, boxSource: 'auto', note: '' };
    });
    L.setBoxes(boxes);
    $('lb-busy').hidden = true;
    if (!p.label && !p.draft) {
      if (p.detect && p.detect.ran && !p.detect.error) {
        $('lb-busy').hidden = false;
        $('lb-busy').classList.add('done');
        $('lb-busy-text').textContent = boxes.length ? '自動で ' + boxes.length + ' 個の枠を見つけました（未確認）' : '枠は見つかりませんでした。ドラッグで描いてください';
        setTimeout(function () { $('lb-busy').hidden = true; $('lb-busy').classList.remove('done'); }, 2600);
      }
    }
    var firstUnnamed = L.ordered().find(function (b) { return !b.name; });
    if (firstUnnamed && !p.label) L.select(firstUnnamed.id);
    renderPanel();
  }

  function closeLabeler(saveDraft) {
    var p = lb.photo;
    if (p && saveDraft && lb.dirty && labeler) {
      p.draft = cloneObjects(labeler.ordered());
      store.savePhoto(p);
      toast('下書きを保存しました');
    }
    $('labeler').hidden = true;
    $('sheet').hidden = true;
    lb.photo = null; lb.dirty = false;
    renderCurrent(true);
  }

  function renderPanel() {
    var panel = $('lb-panel');
    if (!labeler || !lb.photo) { panel.innerHTML = ''; return; }
    var b = labeler.selected();
    var order = labeler.ordered();
    var named = order.filter(function (x) { return x.name; }).length;
    var html;
    if (!b) {
      html = '<div class="hint"><b style="color:var(--text)">' + order.length + ' 枠</b>（薬剤名あり ' + named + ' ／ 未設定 ' + (order.length - named) + '）<br>' +
        '枠をタップで選択・ドラッグで移動／四隅と辺の丸で変形。何もない所をドラッグすると新しい枠。2本指で拡大・移動。<br>点線＝自動で見つけた未確認の枠。</div>';
    } else {
      var n = order.indexOf(b) + 1;
      html = '<div class="row between" style="margin-bottom:6px"><b>枠 ' + n + '</b><span class="chip ' + (b.name ? 'ok' : 'warn') + '">' + (b.name ? '確定' : '未確認') + (b.boxSource === 'manual' ? '・手描き' : '') + '</span></div>';
      html += '<button class="name-btn' + (b.name ? '' : ' empty') + '" id="pn-name" type="button"><span class="nm">' + (b.name ? esc(b.name) : '薬剤名を選ぶ') + '</span><span>›</span></button>';
      html += '<div class="opts"><div class="seg" data-seg="form"><button type="button" data-v="フル" class="' + (b.form === 'フル' ? 'on' : '') + '">フル</button><button type="button" data-v="断片" class="' + (b.form === '断片' ? 'on' : '') + '">断片</button></div>';
      html += '<div class="seg" data-seg="side"><button type="button" data-v="表" class="' + (b.side === '表' ? 'on' : '') + '">表</button><button type="button" data-v="裏" class="' + (b.side === '裏' ? 'on' : '') + '">裏</button></div>';
      html += '<button class="btn danger small" id="pn-del" type="button">削除</button></div>';
    }
    panel.innerHTML = html;
  }

  // 検索シート
  function recents() { return settings.get().recent || []; }
  function pushRecent(item) {
    var r = recents().filter(function (x) { return x.label !== item.label; });
    r.unshift(item);
    settings.set({ recent: r.slice(0, 10) });
  }
  function openSheet(box) {
    lb.sheetBox = box;
    $('sheet').hidden = false;
    $('sheet-q').value = '';
    renderSheet('');
    setTimeout(function () { $('sheet-q').focus(); }, 60);
  }
  function drugRow(label, tag, attrs, cls) {
    return '<button type="button" class="drug ' + (cls || '') + '" ' + attrs + '>' + (tag ? '<span class="tag">' + tag + '</span>' : '') + '<span>' + esc(label) + '</span></button>';
  }
  function renderSheet(query) {
    var nq = U.normalizeQuery(query);
    var html = '';
    var rec = recents();
    var recSet = {};
    rec.forEach(function (r) { recSet[r.label] = 1; });
    function recRows() {
      return rec.map(function (r) {
        return r.source === 'catalog' && DRUG_BY_P[r.priority]
          ? drugRow(r.label, r.priority <= 41 ? '評価' : '', 'data-kind="catalog" data-p="' + r.priority + '"')
          : drugRow(r.label, '自由', 'data-kind="free" data-name="' + esc(r.label) + '"');
      }).join('');
    }
    if (!nq) {
      if (rec.length) html += '<div class="sheet-sec">最近使った</div>' + recRows();
      html += '<div class="sheet-sec">評価の41薬剤</div>';
      DRUGS.filter(function (d) { return d.cohort === 'existing_41'; }).forEach(function (d) {
        html += drugRow(d.label, '評価', 'data-kind="catalog" data-p="' + d.priority + '"');
      });
      html += '<div class="sheet-sec">その他の薬剤は、名前を入力して探します（全 ' + DRUGS.length + ' 種）</div>';
    } else {
      var matches = DRUGS.filter(function (d) { return d.n.indexOf(nq) >= 0; });
      matches.sort(function (a, b) { return (recSet[b.label] ? 1 : 0) - (recSet[a.label] ? 1 : 0) || a.priority - b.priority; });
      html += '<div class="sheet-sec">' + matches.length + ' 件' + (matches.length > 100 ? '（上位100件を表示）' : '') + '</div>';
      matches.slice(0, 100).forEach(function (d) {
        html += drugRow(d.label, d.cohort === 'existing_41' ? '評価' : '', 'data-kind="catalog" data-p="' + d.priority + '"');
      });
      var free = String(query).trim();
      html += '<div class="sheet-sec">一覧に無いとき</div>' + drugRow('「' + free + '」を一覧に無い薬剤として入力', '', 'data-kind="free" data-name="' + esc(free) + '"', 'free');
    }
    $('sheet-list').innerHTML = html;
    $('sheet-list').scrollTop = 0;
  }

  function chooseDrug(kind, el) {
    var b = lb.sheetBox || (labeler && labeler.selected());
    if (!b) return;
    if (kind === 'catalog') {
      var d = DRUG_BY_P[parseInt(el.dataset.p, 10)];
      if (!d) return;
      b.name = d.label; b.nameSource = 'catalog'; b.catalogPriority = d.priority;
      pushRecent({ label: d.label, source: 'catalog', priority: d.priority });
    } else {
      var nm = String(el.dataset.name || '').trim().slice(0, 100);
      if (!nm) return;
      b.name = nm; b.nameSource = 'free'; b.catalogPriority = null;
      pushRecent({ label: nm, source: 'free', priority: null });
    }
    lb.dirty = true;
    $('sheet').hidden = true;
    lb.sheetBox = null;
    // 次の未確認の枠を選んでおく（番号順）
    var next = labeler.ordered().find(function (x) { return !x.name; });
    if (next) labeler.select(next.id); else { labeler.draw(); renderPanel(); }
  }

  async function saveLabel() {
    var p = lb.photo;
    if (!p || !labeler) return;
    var boxes = labeler.ordered();
    var unnamed = boxes.filter(function (b) { return !b.name; });
    if (unnamed.length) {
      labeler.select(unnamed[0].id);
      toast('薬剤名が未設定の枠が ' + unnamed.length + ' 個あります（不要なら削除）', 3600);
      return;
    }
    if (!$('lb-privacy').checked) {
      toast('「患者情報・個人名が写っていない」にチェックを入れてください', 3600);
      $('lb-privacy').focus();
      return;
    }
    if (!boxes.length) {
      var ok = await confirmDialog('物体（薬剤）が1つも無い写真として保存します。よろしいですか？', { ok: '保存する' });
      if (!ok) return;
    }
    p.label = {
      labeledAt: U.isoLocal(new Date()), noPersonalInfo: true,
      objects: boxes.map(function (b) {
        return { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, name: b.name, nameSource: b.nameSource, catalogPriority: b.catalogPriority, form: b.form, side: b.side, boxSource: b.boxSource, note: b.note || '' };
      })
    };
    p.draft = null;
    p.labelVersion = (p.labelVersion || 0) + 1;
    p.labelState = 'pending';
    p.labelErr = null;
    // 各物体を元画像から切り出して、送信待ちに入れる（古い切り出しはドライブ側で捨てる）
    busy(true, '切り出しを作っています…');
    var cinfo;
    try { cinfo = await PTP.crops.rebuild(p); }
    catch (e) { cinfo = PTP.crops.markAllError(p, e); }
    busy(false);
    await store.savePhoto(p);
    lb.dirty = false;
    var sessKey = p.sessionKey;
    $('labeler').hidden = true;
    lb.photo = null;
    sync.kick(true);
    var note = '';
    if (cinfo.noOriginal) note += '\n原本が端末に無いため、切り出し ' + cinfo.noOriginal + ' 個はPCで作ります。';
    if (cinfo.tooLarge) note += '\n大きすぎる枠 ' + cinfo.tooLarge + ' 個の切り出しはPCで作ります。';
    if (cinfo.error) note += '\n切り出しを作れなかった枠が ' + cinfo.error + ' 個あります（PCで作ります）。';
    toast('保存しました' + note, note ? 6000 : 2600);
    var next = photosOf(sessKey).slice().reverse().find(function (q) { return !q.label && q.photoId !== p.photoId; });
    if (next && activeSession() && activeSession().key === sessKey) { openLabeler(next.photoId); return; }
    if (activeSession()) showTab('capture'); else renderCurrent(true);
  }

  // ------------------------------------------------------------ 起動・イベント結線
  function wire() {
    document.querySelectorAll('#tabbar .tab').forEach(function (b) {
      b.addEventListener('click', function () { showTab(b.dataset.tab); });
    });
    $('btn-help').addEventListener('click', function () { showTab(currentTab === 'how' ? prevTab : 'how'); });
    $('pill').addEventListener('click', function () { showTab('status'); });

    document.body.addEventListener('click', function (e) {
      var t = e.target.closest('[data-go],[data-open],[data-purpose],[data-back],#btn-start,#btn-camera,#btn-library,#btn-end,#btn-resend,#btn-save-conn,#btn-import,#btn-copylink,#btn-reset-method,#admin-close');
      if (!t) return;
      if (t.dataset.go) { showTab(t.dataset.go); return; }
      if (t.dataset.back) { showTab(prevTab); return; }
      if (t.dataset.open) { openLabeler(t.dataset.open); return; }
      if (t.dataset.purpose) {
        startForm.purpose = t.dataset.purpose;     // 入力中の略称を消さないよう、再描画せず見た目だけ切り替える
        document.querySelectorAll('.purpose').forEach(function (b) { b.classList.toggle('on', b === t); });
        return;
      }
      switch (t.id) {
        case 'btn-start': startSession(); break;
        case 'btn-camera': $('file-camera').click(); break;
        case 'btn-library': $('file-library').click(); break;
        case 'btn-end': endSession(); break;
        case 'btn-resend': sync.kick(true); toast('送信を試します'); break;
        case 'btn-save-conn': {
          var url = $('set-gas').value.trim(), pass = $('set-pass').value;
          if (!/^https?:\/\//.test(url)) { toast('GAS の URL は https:// から入れてください'); return; }
          if (!pass) { toast('合言葉を入れてください'); return; }
          settings.set({ gasUrl: url, pass: pass, learnedMethod: null, learnedFor: '' });
          testConnection($('conn-result'));
          break;
        }
        case 'btn-import':
          if (applySetup($('set-import').value)) { toast('設定しました'); renderSettings(); testConnection($('conn-result')); }
          else toast('設定リンクを読み取れませんでした', 3600);
          break;
        case 'btn-copylink': {
          var s = settings.get();
          var link = location.origin + location.pathname + (s.gasUrl === settings.DEFAULT_GAS_URL ? '#k=' + U.b64urlEncode(s.pass) : '#setup=' + U.b64urlEncode(JSON.stringify({ gasUrl: s.gasUrl, pass: s.pass })));
          var done = function () { toast('合言葉入りリンクをコピーしました（取り扱い注意）', 4000); };
          showAdminQr(link);
          if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(link).then(done, function () { toast('コピーできませんでした。下のリンクを長押ししてコピーしてください', 4000); });
          else toast('コピーに対応していません');
          break;
        }
        case 'admin-close': closeAdmin(); break;
        case 'btn-reset-method': settings.set({ learnedMethod: null, learnedFor: '' }); renderSettings(); toast('自動に戻しました'); break;
      }
    });

    document.body.addEventListener('input', function (e) {
      // 撮影開始画面で入れた略称は、開始前でも次回の既定値として保存する（設定画面にも反映される）
      if (e.target.id === 'in-photographer') settings.set({ photographer: e.target.value.trim().slice(0, 8) });
    });
    document.body.addEventListener('change', function (e) {
      var t = e.target;
      if (t.id === 'list-filter') { listFilter = t.value; renderList(); }
      else if (t.id === 'set-photog') settings.set({ photographer: t.value.trim().slice(0, 8) });
      else if (t.id === 'set-autodel') { settings.set({ autoDelete: t.checked }); sync.kick(false); }
      else if (t.id === 'set-method') { settings.set({ method: t.value }); renderSettings(); }
    });

    $('file-camera').addEventListener('change', function (e) { var f = e.target.files; handleFiles(f).then(function () { e.target.value = ''; }); });
    $('file-library').addEventListener('change', function (e) { var f = e.target.files; handleFiles(f).then(function () { e.target.value = ''; }); });

    $('dialog-ok').addEventListener('click', function () { closeDialog(true); });
    $('dialog-cancel').addEventListener('click', function () { closeDialog(false); });

    // ラベル付け
    $('lb-back').addEventListener('click', function () { closeLabeler(true); });
    $('lb-save').addEventListener('click', saveLabel);
    $('lb-save-top').addEventListener('click', saveLabel);
    $('lb-fit').addEventListener('click', function () { labeler && labeler.fit(); });
    $('lb-zoomin').addEventListener('click', function () { labeler && labeler.zoomBy(1.5); });
    $('lb-zoomout').addEventListener('click', function () { labeler && labeler.zoomBy(1 / 1.5); });
    $('lb-draw').addEventListener('click', function () { if (labeler) labeler.setDrawMode(!labeler.drawMode); });
    $('lb-panel').addEventListener('click', function (e) {
      var b = labeler && labeler.selected();
      if (!b) return;
      var t = e.target.closest('button');
      if (!t) return;
      if (t.id === 'pn-name') { openSheet(b); return; }
      if (t.id === 'pn-del') { labeler.deleteSelected(); lb.dirty = true; return; }
      var seg = t.closest('[data-seg]');
      if (seg && t.dataset.v) {
        var k = seg.dataset.seg;
        b[k] = t.dataset.v;
        lb.dirty = true;
        if (k === 'form') { settings.set({ lastForm: t.dataset.v }); labeler.defaults.form = t.dataset.v; }
        else { settings.set({ lastSide: t.dataset.v }); labeler.defaults.side = t.dataset.v; }
        renderPanel();
      }
    });
    $('sheet-q').addEventListener('input', function () { renderSheet($('sheet-q').value); });
    $('sheet-close').addEventListener('click', function () {
      $('sheet').hidden = true;
      var b = lb.sheetBox; lb.sheetBox = null;
      // 描いたばかりで名前を決めずに閉じた枠は、そのまま残す（未確認）
      if (b && labeler) { labeler.draw(); renderPanel(); }
    });
    $('sheet-list').addEventListener('click', function (e) {
      var t = e.target.closest('.drug');
      if (t) chooseDrug(t.dataset.kind, t);
    });
    $('sheet').addEventListener('click', function (e) { if (e.target === $('sheet')) $('sheet-close').click(); });

    window.addEventListener('beforeunload', function (e) {
      if (sync.summary().unsent > 0) { e.preventDefault(); e.returnValue = ''; }
    });
    var tick = null;
    function onSync() {
      updatePill();
      if (tick) return;
      tick = setTimeout(function () { tick = null; if (currentTab === 'status' || currentTab === 'list') renderCurrent(false); }, 250);
    }
    PTP.on('sync', onSync);
    PTP.on('photos', function () { updatePill(); if (currentTab !== 'how') renderCurrent(false); });
    PTP.on('sessions', function () { if (currentTab === 'capture') renderCurrent(false); });
    window.addEventListener('online', updatePill);
    window.addEventListener('offline', updatePill);
  }

  function handleSetupHash() {
    var h = location.hash || '';
    if (h.indexOf('#setup=') !== 0 && h.indexOf('#k=') !== 0) return false;
    var ok = applySetup(h);
    try { history.replaceState(null, '', location.pathname + location.search); } catch (e) { /* 無視 */ }
    if (ok) toast('設定しました', 3600);
    else toast('設定リンクを読み取れませんでした', 4000);
    return ok;
  }

  window.addEventListener('hashchange', function () { if (handleSetupHash()) { updatePill(); sync.kick(true); renderCurrent(true); verifyPass(); } });

  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    var secure = location.protocol === 'https:' || location.hostname === 'localhost' || location.hostname === '127.0.0.1';
    if (!secure) return;
    navigator.serviceWorker.register('sw.js').catch(function () { /* オフライン起動できないだけ */ });
  }

  async function boot() {
    wire();
    wireLongPress();
    handleSetupHash();
    try { await store.init(); } catch (e) {
      $('view-capture').innerHTML = '<div class="banner err"><b>この端末の保存領域（IndexedDB）を開けません。</b><br>プライベートブラウズを使っている場合は通常のタブで開いてください。<br>' + esc(e && e.message || e) + '</div>';
      return;
    }
    try { await loadDrugs(); } catch (e) { toast('薬剤名一覧を読めません: ' + e.message, 5000); }
    registerSW();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});
    showTab('capture');
    updatePill();
    sync.kick(true);
    verifyPass();
    PTP.ready = true;
    PTP.emit('ready', {});
  }

  PTP.app = {
    boot: boot, labeler: function () { return labeler; }, showTab: showTab, openLabeler: openLabeler,
    state: function () { return { currentTab: currentTab, lb: lb, drugs: DRUGS.length }; }
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot); else boot();
})();
