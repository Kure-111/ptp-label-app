/* 画面と操作。window.PTP.app */
(function () {
  'use strict';
  var PTP = (window.PTP = window.PTP || {});
  var U = PTP.util, store = PTP.store, settings = PTP.settings, sync = PTP.sync, api = PTP.api;
  var esc = U.esc;

  function $(id) { return document.getElementById(id); }
  var PURPOSES = [
    { k: '複数評価用', d: '複数薬剤の精度を測る' },
    { k: '単体評価用', d: '1薬剤ずつ精度を測る' },
    { k: '学習用', d: 'AIに覚えさせる' }
  ];

  var DRUGS = [];            // {priority,label,cohort,n,kana,is41,rowHtml}
  var DRUG_BY_P = {};
  var DRUG_41_HTML = '';
  var currentTab = 'capture';
  var prevTab = 'capture';
  var listFilter = 'active';  // 'active' | 'all' | sessionKey
  var listStateFilter = 'all'; // 'all' | 'unsent' | 'unlabeled' | 'failed'
  var thumbUrls = new Map();

  // ------------------------------------------------------------ 小さな部品
  var toastTimer = null;
  function hideToast() {
    clearTimeout(toastTimer);
    toastTimer = null;
    $('toast').hidden = true;
  }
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

  // ------------------------------------------------------------ 薬剤名一覧・アイコン
  var ICO = {
    ok: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M8.2 12.4l2.5 2.5 5.3-5.6"/></svg>',
    busy: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 16V5M7.5 9.5L12 5l4.5 4.5"/><path d="M5 16v2a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-2"/></svg>',
    warn: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 4L3 19h18L12 4z"/><path d="M12 10v4"/><circle cx="12" cy="16.8" r="0.8" fill="currentColor"/></svg>',
    err: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M15 9l-6 6M9 9l6 6"/></svg>',
    offline: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M3 3l18 18"/><path d="M8.5 16.5a5 5 0 0 1 7 0"/><path d="M5 12.5a10 10 0 0 1 5.2-2.4M15.8 10.6A10 10 0 0 1 19 12.5"/><circle cx="12" cy="19.2" r="1" fill="currentColor"/></svg>',
    info: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M12 11v5"/><circle cx="12" cy="8" r="0.8" fill="currentColor"/></svg>',
    cam: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 8h3l1.5-2h7L17 8h3a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1z"/><circle cx="12" cy="13" r="3.6"/></svg>'
  };
  function bannerHtml(cls, body, styleAttr) {
    var ico = cls === 'err' ? ICO.err : cls === 'ok' ? ICO.ok : cls === 'info' ? ICO.info : ICO.warn;
    return '<div class="banner ' + cls + '"' + (styleAttr ? ' style="' + styleAttr + '"' : '') + '><span class="b-ico" aria-hidden="true">' + ico + '</span><div class="grow">' + body + '</div></div>';
  }
  function buildDrugRowHtml(label, tag, attrs, cls) {
    return '<button type="button" class="drug' + (cls ? ' ' + cls : '') + '" ' + attrs + '>' +
      (tag ? '<span class="tag">' + tag + '</span>' : '') + '<span>' + esc(label) + '</span></button>';
  }
  function catalogRow(d) {
    if (!d.rowHtml) d.rowHtml = buildDrugRowHtml(d.label, d.is41 ? '★ 評価' : '', 'data-kind="catalog" data-p="' + d.priority + '"');
    return d.rowHtml;
  }
  function loadDrugs() {
    return fetch('drug_list.json', { cache: 'no-cache' }).then(function (r) {
      if (!r.ok) throw new Error('drug_list.json ' + r.status);
      return r.json();
    }).then(function (list) {
      DRUGS = list.map(function (d) {
        var is41 = d.cohort === 'existing_41';
        var n = U.normalizeQuery(d.label);
        return {
          priority: d.priority, label: d.label, cohort: d.cohort, is41: is41,
          n: n, kana: U.foldDrugKana(n),
          rowHtml: null
        };
      });
      DRUGS.sort(function (a, b) { return a.priority - b.priority; });
      DRUG_BY_P = {};
      var eval41 = [];
      for (var i = 0; i < DRUGS.length; i++) {
        var d = DRUGS[i];
        DRUG_BY_P[d.priority] = d;
        if (d.is41) eval41.push(catalogRow(d));
      }
      DRUG_41_HTML = eval41.join('');
      var allTab = document.querySelector('#sheet-tabs [data-sfilter="all"]');
      if (allTab) allTab.textContent = 'すべて (' + DRUGS.length + ')';
    });
  }

  // ------------------------------------------------------------ 状態ピルとバッジ
  var lastPillIco = '';
  function updatePill() {
    var s = sync.summary();
    var el = $('pill'), tx = $('pill-text'), ic = $('pill-ico');
    var cls = 'pill pill-idle', text, icoKey = 'info';
    if (s.blocked && s.blocked.kind === 'auth') { cls = 'pill pill-err'; icoKey = 'err'; text = '合言葉が違います。研究者にリンクをもらい直してください'; }
    else if (!s.configured) { cls = 'pill pill-warn'; icoKey = 'warn'; text = s.unsent ? '合言葉リンクから開いてください・未送信 ' + s.unsent + ' 枚' : '合言葉リンクから開いてください'; }
    else if (!s.online) { cls = 'pill pill-warn'; icoKey = 'offline'; text = s.unsent ? 'オフライン・未送信 ' + s.unsent + ' 枚' : 'オフライン'; }
    else if (s.current) { cls = 'pill pill-busy'; icoKey = 'busy'; text = '送信中 ' + Math.round(s.current.ratio * 100) + '%・未送信 ' + s.unsent + ' 枚'; }
    else if (s.unsent) { cls = s.failed ? 'pill pill-warn' : 'pill pill-busy'; icoKey = s.failed ? 'warn' : 'busy'; text = s.failed ? '未送信 ' + s.unsent + ' 枚（再試行待ち）' : '未送信 ' + s.unsent + ' 枚'; }
    else if (s.photos) { cls = 'pill pill-ok'; icoKey = 'ok'; text = 'すべて送信済み ✓'; }
    else { cls = 'pill pill-ok'; icoKey = 'ok'; text = '準備OK'; }
    if (s.held && !(s.blocked && s.blocked.kind === 'auth')) { text += '・保留 ' + s.held + ' 枚'; if (cls === 'pill pill-ok') { cls = 'pill pill-warn'; icoKey = 'warn'; } }
    el.className = cls;
    if (ic && lastPillIco !== icoKey) { ic.innerHTML = ICO[icoKey]; lastPillIco = icoKey; }
    tx.textContent = text;
    el.setAttribute('aria-label', '送信状態: ' + text);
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
      var on = b.dataset.tab === name;
      b.classList.toggle('active', on);
      if (on) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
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
    if (sync.photoState(p).held) return { t: '保留（用途「' + p.purpose + '」は廃止）', c: 'warn' };
    if (!p.purpose) return { t: '保存待ち（保存して用途を選ぶと送信）', c: '' };
    var s = sync.summary();
    if (p.img.state === 'verified') return { t: '到着確認済み ✓', c: 'ok' };
    if (s.current && s.current.photoId === p.photoId) return { t: '送信中 ' + Math.round(s.current.ratio * 100) + '%', c: 'busy' };
    if (p.err) return { t: '失敗・再試行待ち', c: 'err' };
    if (p.img.state === 'sent') return { t: '到着を確認中', c: 'busy' };
    if (p.img.state === 'uploading' && p.img.offset) return { t: '途中まで送信済み ' + Math.round(100 * p.img.offset / p.size) + '%', c: 'warn' };
    return { t: '端末に保存済み', c: '' };
  }
  function labelStatus(p) {
    if (!p.label) return { t: '正解 未保存', c: 'warn' };
    if (sync.photoState(p).held) return { t: '正解 保留', c: 'warn' };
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
  /** 枠つき画像（複数評価用）の状態チップ。複数評価用でなければ null */
  function annotStatus(p) {
    var a = sync.annotOf(p);
    if (!p.label || !a) return null;
    if (a.state === 'verified') return { t: '枠つき ✓', c: 'ok' };
    if (a.state === 'skipped') return { t: '枠つき PCで補う', c: 'warn' };
    if (p.annotErr) return { t: '枠つき 失敗・再試行待ち', c: 'err' };
    return { t: '枠つき 作成・送信待ち', c: 'busy' };
  }
  function chip(st) {
    var ico = st.c === 'ok' ? '' : st.c === 'busy' ? '↑' : st.c === 'err' ? '!' : st.c === 'warn' ? '!' : '◷';
    return '<span class="chip ' + st.c + '">' + (ico ? '<span class="chip-ico" aria-hidden="true">' + ico + '</span>' : '') + esc(st.t) + '</span>';
  }
  function shortId(id) { var m = /^(\d{8})_(\d{2})(\d{2})(\d{2})_([0-9a-z]{4})_(\d+)$/.exec(id); return m ? m[2] + ':' + m[3] + ' #' + m[6] : id; }

  // ------------------------------------------------------------ 撮影画面
  function connectionBanner(s) {
    var rejected = s.blocked && s.blocked.kind === 'auth';
    if (s.configured && !rejected) return '';
    var standalone = navigator.standalone === true || window.matchMedia('(display-mode: standalone)').matches;
    var title = rejected ? '合言葉が違います。' : standalone ? 'このホーム画面アプリは未接続です。' : '合言葉リンクから開いてください';
    var note = rejected ? '研究者にリンクをもらい直してください。届いたリンクはこの画面で取り込めます。' :
      standalone ? 'Safariで設定済みでも、ホーム画面から開いたアプリでは初回に設定が必要です。' : '研究者にもらったリンクをこの画面に貼り付けることもできます。';
    return bannerHtml(rejected ? 'err' : 'warn', '<b>' + title + '</b><br>' + note +
      '<br><button type="button" class="btn small setup-action" data-setup-open aria-haspopup="dialog">合言葉リンクを取り込む</button>');
  }

  function captureState(p) {
    var s = sync.photoState(p);
    if (s.held) return '保留';
    if (p.draft) return '下書き';
    if (!p.label) return '未保存';
    if (s.unsent) return s.failed ? '再試行待ち' : '未送信';
    if ((p.annot && p.annot.state === 'skipped') ||
        (p.crops || []).some(function (c) { return c.state === 'skipped'; })) return '要確認';
    return '到着済み';
  }

  function renderCapture() {
    var v = $('view-capture');
    var sess = activeSession();
    var html = connectionBanner(sync.summary());
    var list = sess ? photosOf(sess.key) : [];
    var labeled = list.filter(function (p) { return p.label; }).length;
    html += '<div class="card"><div class="sub">いまの撮影</div>';
    if (sess) {
      html += '<div class="row between"><div class="row" style="gap:18px"><div><b style="font-size:25px">' + list.length + '</b> <span class="sub">枚撮影</span></div><div><b style="font-size:25px">' + labeled + '</b> <span class="sub">枚保存済み</span></div></div><div class="sub mono">' + esc(sess.remoteId || '') + '</div></div>';
    } else {
      html += '<div style="font-size:17px;font-weight:700;margin-top:2px">撮影を始めましょう</div>';
    }
    html += '<p class="sub" style="margin:8px 0 0">撮ってから、枠と薬剤名をつけ、<b>保存するときに1枚ごとに用途</b>（複数評価用・単体評価用・学習用）を選びます。写真は、保存してから送られます。</p></div>';
    html += '<button id="btn-library" class="btn block" type="button">ライブラリから選ぶ</button>';
    var unl = list.filter(function (p) { return !p.label; });
    if (unl.length) {
      html += bannerHtml('info', '保存していない写真が <b>' + unl.length + '</b> 枚あります（保存するまで送られません）。<br><a data-open="' + unl[0].photoId + '" role="button" tabindex="0">最初の1枚を開く ›</a>', 'margin-top:14px');
    }
    if (list.length) {
      html += '<h3>最近の写真</h3><div class="thumbs" role="list">';
      list.slice(0, 10).forEach(function (p) {
        var state = captureState(p);
        var lbl = shortId(p.photoId) + '、' + state + (p.label ? '、' + p.label.objects.length + '枠' : '');
        html += '<button type="button" class="t" data-open="' + p.photoId + '"' + bgStyle(p) + ' aria-label="' + esc(lbl) + '"><span class="mini" data-state="' + state + '" aria-hidden="true">' + state + '</span></button>';
      });
      html += '</div>';
    }
    html += '<div class="capture-dock"><button id="btn-camera" class="btn primary block big cam-btn" type="button">' + ICO.cam + '<span>' + (list.length ? '次の写真を撮る' : '撮影する') + '</span></button></div>';
    if (sess) html += '<div style="height:16px"></div><button id="btn-end" class="btn block" type="button">この撮影を終える</button>';
    v.innerHTML = html;
  }

  /** 撮影の最初の1枚で、セッションを自動で作る（用途は持たない。用途は写真ごとに、保存で選ぶ） */
  function newSession() {
    var now = new Date();
    var sess = {
      key: 'c' + U.randHex(14), purpose: null, photographer: '',
      // セッションの番号は端末が決める（開始日時_端末ID）。ドライブにセッションのフォルダは作らない（v1.5.0）
      startedAt: U.isoLocal(now), startedMs: now.getTime(), remoteId: U.ymd(now) + '_' + U.hms(now) + '_' + settings.get().deviceId, endedAt: null, endSent: true, err: null, drug: null
    };
    settings.set({ activeSession: sess.key });
    return store.saveSession(sess);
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
      sess.endSent = true;
      settings.set({ activeSession: null });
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

  var hotView = null;          // {photoId, bmp} 直前に縮小した ImageBitmap を使い回す（二重デコード回避）
  var pendingViews = new Map();// photoId -> Promise（裏で進めている view/thumb の IDB 保存）

  function clearHotView() {
    if (hotView && hotView.bmp && typeof hotView.bmp.close === 'function') {
      try { hotView.bmp.close(); } catch (e) { /* 無視 */ }
    }
    hotView = null;
  }

  /** 2048px キャンバスから縮小JPEG・サムネイルを作って IndexedDB へ保存し、キャンバスを解放する */
  function persistViewFromCanvas(p, cv) {
    var pr = (async function () {
      try {
        var vw = cv.width, vh = cv.height;
        var ts = Math.min(1, 320 / Math.max(vw, vh));
        var tc = document.createElement('canvas');
        tc.width = Math.max(1, Math.round(vw * ts));
        tc.height = Math.max(1, Math.round(vh * ts));
        tc.getContext('2d').drawImage(cv, 0, 0, tc.width, tc.height);
        var blobs = await Promise.all([canvasToBlob(cv, 0.88), canvasToBlob(tc, 0.72)]);
        tc.width = 1; tc.height = 1;
        cv.width = 1; cv.height = 1;
        p.thumb = blobs[1];
        await store.putView(p.photoId, blobs[0]);
        await store.savePhoto(p);
      } catch (e) {
        cv.width = 1; cv.height = 1;
        p.prepError = String(e && e.message || e);
      } finally {
        pendingViews.delete(p.photoId);
      }
    })();
    pendingViews.set(p.photoId, pr);
    return pr;
  }

  /** 縮小画像・サムネイル・向きの照合・自動枠を作る。原本は触らない。deferPersist=true なら JPEG保存を裏へ回して即表示する */
  async function previewBitmap(p, blob) {
    if ((p.orientation || 1) !== 1 || typeof createImageBitmap !== 'function') return null;
    var sc = Math.min(1, 2048 / Math.max(p.width, p.height));
    try {
      return await createImageBitmap(blob, {
        resizeWidth: Math.max(1, Math.round(p.width * sc)),
        resizeHeight: Math.max(1, Math.round(p.height * sc)), resizeQuality: 'medium'
      });
    } catch (e) { return null; }
  }

  async function prepare(p, blob, deferPersist, preview) {
    var W = p.width, H = p.height;
    var sc = Math.min(1, 2048 / Math.max(W, H));
    var vw = Math.max(1, Math.round(W * sc)), vh = Math.max(1, Math.round(H * sc));
    var src = null, srcUrl = null, srcBmp = null;

    // 向き 1 は createImageBitmap の resize 機能で 24MP フルデコードを回避（省メモリ・高速）。非対応/失敗時は <img> にフォールバック
    if ((p.orientation || 1) === 1 && typeof createImageBitmap === 'function') {
      try {
        var b0 = await (preview || previewBitmap(p, blob));
        if (b0 && ((b0.width === vw && b0.height === vh) || (b0.width === W && b0.height === H))) {
          srcBmp = b0;
          p.sizeCheck = 'ok';
          p.naturalSize = [W, H];
        } else {
          if (b0 && b0.close) b0.close();
        }
      } catch (e) { /* <img> 経路へフォールバック */ }
    }

    var cv = document.createElement('canvas'); cv.width = vw; cv.height = vh;
    var ctx = cv.getContext('2d');
    if (srcBmp) {
      ctx.imageSmoothingQuality = 'medium';
      ctx.drawImage(srcBmp, 0, 0, vw, vh);
      p.view = { w: vw, h: vh };
      var det1 = await runDetect(srcBmp, W, H);
      p.autoBoxes = det1.boxes; p.detect = det1.info;
      if (deferPersist && srcBmp.width === vw && srcBmp.height === vh) {
        clearHotView();
        hotView = { photoId: p.photoId, bmp: srcBmp };
        var pr1 = new Promise(function (resolve) {
          setTimeout(function () { persistViewFromCanvas(p, cv).then(resolve, resolve); }, 30);
        });
        pendingViews.set(p.photoId, pr1);
        return;
      }
      if (srcBmp.close) srcBmp.close();
      await persistViewFromCanvas(p, cv);
      return;
    }

    var ld = await loadImage(blob);
    src = ld.im; srcUrl = ld.url;
    p.sizeCheck = (src.naturalWidth === W && src.naturalHeight === H) ? 'ok' : 'mismatch';
    p.naturalSize = [src.naturalWidth, src.naturalHeight];
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, vw, vh);       // <img> は EXIF の向きを適用して描く
    src.src = ''; URL.revokeObjectURL(srcUrl);
    p.view = { w: vw, h: vh };
    var det = await runDetect(cv, W, H);
    p.autoBoxes = det.boxes; p.detect = det.info;
    if (deferPersist && typeof createImageBitmap === 'function') {
      try {
        var bmp = await createImageBitmap(cv);
        clearHotView();
        hotView = { photoId: p.photoId, bmp: bmp };
        var pr = new Promise(function (resolve) {
          setTimeout(function () { persistViewFromCanvas(p, cv).then(resolve, resolve); }, 30);
        });
        pendingViews.set(p.photoId, pr);
        return;
      } catch (e) { /* 下の同期保存へフォールバック */ }
    }
    await persistViewFromCanvas(p, cv);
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
      c2.width = 1; c2.height = 1;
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

  async function ingest(file, deferPersist) {
    var buf = await file.arrayBuffer();
    var info = PTP.exif.parse(buf, 1 << 20);
    var blob = file;
    if (!info.ok) {
      blob = await toJpeg(file);
      buf = await blob.arrayBuffer();
      info = PTP.exif.parse(buf, 1 << 20);
      if (!info.ok) throw new Error('JPEG として読めません');
    }
    var sha = await U.sha256Hex(buf);
    if (sha) {
      var dup = store.photos().find(function (q) { return q.sha256 === sha; });
      if (dup) { toast('同じ写真は保存済みです'); return dup; }
    }
    var sess = activeSession() || await newSession();      // v1.6.0: 用途は撮影のときには決めない（保存で選ぶ）
    var d = PTP.exif.toDate(info.dateTime) || (file.lastModified ? new Date(file.lastModified) : new Date());
    var seq = settings.nextSeq(U.ymd(d));
    var photoId = U.ymd(d) + '_' + U.hms(d) + '_' + settings.get().deviceId + '_' + U.pad(seq, 3);
    var p = {
      photoId: photoId, sessionKey: sess.key, purpose: null, sentPurpose: null, relocate: null, createdAt: Date.now(),
      single: null,
      capturedAt: U.isoLocal(d), size: blob.size, mime: 'image/jpeg', sha256: sha,
      rawWidth: info.rawWidth, rawHeight: info.rawHeight, orientation: info.orientation, width: info.width, height: info.height,
      sizeCheck: 'unchecked', thumb: null, view: null, autoBoxes: null, detect: null, draft: null,
      label: null, labelVersion: 0, labelSentVersion: -1, labelState: 'none', labelErr: null,
      img: { state: 'queued', method: null, uri: null, offset: 0 }, blobDeleted: false, err: null
    };
    var preview = previewBitmap(p, blob);
    try { await store.addOriginal(p, blob); }
    catch (e) {
      preview.then(function (bmp) { if (bmp && bmp.close) bmp.close(); });
      throw e;
    }
    try { await prepare(p, blob, deferPersist, preview); } catch (e) { p.prepError = String(e && e.message || e); }
    await store.savePhoto(p);
    return p;                                       // 送信は、保存して用途が決まってから始まる
  }

  async function handleFiles(files) {
    files = Array.from(files || []);
    if (!files.length) return;
    busy(true, files.length > 1 ? '保存中… (0/' + files.length + ')' : '保存中…');
    var made = [];
    var deferPersist = files.length === 1;
    for (var i = 0; i < files.length; i++) {
      try {
        var p = await ingest(files[i], deferPersist);
        if (p) made.push(p);
      } catch (e) {
        toast('取り込めませんでした: ' + (e && e.message ? e.message : e), 4000);
      }
      if (files.length > 1) $('busy-text').textContent = '保存中… (' + (i + 1) + '/' + files.length + ')';
    }
    busy(false);
    checkStorage();
    if (made.length) {
      var first = made[0];
      if (made.length > 1) toast(made.length + ' 枚を保存しました');
      if (first.sizeCheck === 'mismatch') toast('注意: ブラウザが読んだ画像の大きさがEXIFの向きと合いません', 4500);
      openLabeler(first.photoId);
    }
    renderCurrent(true);
    updatePill();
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
    var base = photos.filter(function (p) {
      if (filter === 'all') return true;
      if (filter === 'active') return p.sessionKey === active.key;
      return p.sessionKey === filter;
    });
    var cntUnsent = 0, cntUnlabeled = 0, cntFailed = 0;
    base.forEach(function (p) {
      var st = sync.photoState(p);
      if (st.unsent) cntUnsent++;
      if (!p.label) cntUnlabeled++;
      if (st.failed) cntFailed++;
    });
    var shown = base.filter(function (p) {
      if (listStateFilter === 'all') return true;
      if (listStateFilter === 'unsent') return sync.photoState(p).unsent;
      if (listStateFilter === 'unlabeled') return !p.label;
      if (listStateFilter === 'failed') return sync.photoState(p).failed;
      return true;
    });
    var html = '<div class="row" style="margin-bottom:8px"><select id="list-filter" class="grow" aria-label="表示する撮影セッション">';
    if (active) html += '<option value="active"' + (filter === 'active' ? ' selected' : '') + '>いまの撮影</option>';
    html += '<option value="all"' + (filter === 'all' ? ' selected' : '') + '>すべて（' + photos.length + ' 枚）</option>';
    sessions.forEach(function (s) {
      html += '<option value="' + s.key + '"' + (filter === s.key ? ' selected' : '') + '>' + esc(s.purpose ? s.purpose + ' ' : '') + esc((s.remoteId || s.startedAt.slice(0, 16).replace('T', ' '))) + '</option>';
    });
    html += '</select></div>';
    if (base.length) {
      var tabs = [
        ['all', 'すべて (' + base.length + ')'],
        ['unsent', '↑ 未送信 (' + cntUnsent + ')'],
        ['unlabeled', '! 未入力 (' + cntUnlabeled + ')'],
        ['failed', '! 失敗 (' + cntFailed + ')']
      ];
      html += '<div class="filter-row" role="group" aria-label="状態で絞り込み">';
      tabs.forEach(function (t) {
        var on = listStateFilter === t[0];
        html += '<button type="button" class="chip-btn' + (on ? ' on' : '') + '" data-lstate="' + t[0] + '" aria-pressed="' + (on ? 'true' : 'false') + '">' + t[1] + '</button>';
      });
      html += '</div>';
    }
    if (photos.some(function (p) { return !p.blobDeleted; })) {
      html += '<button class="btn block" type="button" id="batch-open" aria-haspopup="dialog">原本をまとめて保存</button>';
    }
    if (!shown.length) {
      html += '<div class="empty">' + (base.length ? '条件に合う写真はありません。' : 'まだ写真がありません。<br>「撮影」タブから撮影を始めてください。') + '</div>';
    } else {
      html += '<div class="grid">';
      shown.slice(0, 120).forEach(function (p) {
        var ls = labelStatus(p), is = imgStatus(p), cs = cropStatus(p), as = annotStatus(p);
        var aria = shortId(p.photoId) + '、' + (p.label ? p.label.objects.length + '物体' : 'ラベル未入力') + '、' + is.t + '、' + ls.t;
        html += '<div style="min-width:0"><button type="button" style="width:100%" class="photo-card" data-open="' + p.photoId + '" aria-label="' + esc(aria) + '"><div class="img"' + bgStyle(p) + '></div><div class="meta"><b>' + esc(shortId(p.photoId)) + '</b> ';
        html += '<span class="sub">' + (p.label ? p.label.objects.length + ' 物体' : '未保存') + '</span><div class="chips"><span class="chip purpose-chip">' + esc(p.purpose || '用途 未選択') + '</span>' + chip(is) + chip(ls) + (cs ? chip(cs) : '') + (as ? chip(as) : '') + '</div></div></button>';
        html += p.blobDeleted ? '<div class="sub">端末の原本なし</div>' :
          '<button type="button" class="btn block" style="margin-top:4px;min-height:44px" data-original="' + p.photoId + '">原本を保存・共有</button>';
        html += '</div>';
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
    html += connectionBanner(s);
    if (s.blocked && s.blocked.kind === 'app_outdated') html += bannerHtml('err', '<b>アプリが古くなりました。</b>' + esc(s.blocked.message) + '<br>写真は端末に残っています。');
    if (s.held) html += bannerHtml('warn', '<b>保留の写真が ' + s.held + ' 枚あります。</b>廃止した用途（未定）で撮った写真なので、送りません。端末には残っています。研究者に相談してください。');
    if (s.configured && !s.online) html += bannerHtml('warn', 'オフラインです。つながると自動で続きから送ります。');
    var pct = s.bytesTotal ? Math.round(100 * s.bytesSent / s.bytesTotal) : 100;
    html += '<div class="card"><div class="stat-grid"><div class="stat-box"><div class="n" style="color:var(--ok)">' + s.sent + '</div><div class="l">✓ 送信済み（枚）</div></div>';
    html += '<div class="stat-box"><div class="n" style="color:var(--accent)">' + s.unsent + '</div><div class="l">↑ 未送信（枚）</div></div>';
    html += '<div class="stat-box"><div class="n" style="color:' + (s.failed ? 'var(--err)' : 'var(--sub)') + '">' + s.failed + '</div><div class="l">! 失敗・再試行待ち</div></div></div>';
    html += '<div class="breakdown"><div class="sub"><b>未送信の内訳</b>（1枚の写真は、写真 → 正解 → 切り出し／枠つき の順に送ります）</div><div class="bd-row"><span>写真</span><b>' + s.imgPending + ' 枚</b></div><div class="bd-row"><span>正解データ</span><b>' + s.labelsPending + ' 枚</b></div>' + ((s.cropsTotal || s.cropsPending) ? '<div class="bd-row"><span>切り出し（学習用）</span><b>' + s.cropsPending + ' 個</b></div>' : '') + (s.annotTotal ? '<div class="bd-row"><span>枠つき画像（複数評価用）</span><b>' + s.annotPending + ' 枚</b></div>' : '') +
      (s.cropsTotal ? '<div class="sub" style="margin-top:4px">切り出し 送信済み ' + s.cropsDone + ' ／ 全 ' + s.cropsTotal + ' 個' + (s.cropsSkipped ? '（うち ' + s.cropsSkipped + ' 個はPCで作ります）' : '') + '</div>' : '') + '</div>';
    html += '<div class="bar ' + (s.unsent ? '' : 'ok') + '" role="progressbar" aria-valuenow="' + pct + '" aria-valuemin="0" aria-valuemax="100" aria-label="写真の送信進捗"><i style="width:' + pct + '%"></i></div>';
    html += '<div class="row between sub" style="margin-top:6px"><span>写真 ' + U.fmtBytes(s.bytesSent) + ' / ' + U.fmtBytes(s.bytesTotal) + '</span><span>方式 ' + s.method + (s.method === 'B' ? '（直接）' : '（GAS経由）') + '</span></div>';
    html += '<div style="height:12px"></div><button id="btn-resend" class="btn block small" type="button"' + (s.configured ? '' : ' disabled') + '>今すぐ送信する</button></div>';
    var photos = store.photos();
    if (!photos.length) html += '<div class="empty">送信する写真はまだありません。</div>';
    photos.slice(0, 60).forEach(function (p) {
      var is = imgStatus(p), ls = labelStatus(p), cs = cropStatus(p), as = annotStatus(p);
      var cur = s.current && s.current.photoId === p.photoId;
      var aria = shortId(p.photoId) + '、写真 ' + is.t + '、' + ls.t + (cs ? '、' + cs.t : '') + (as ? '、' + as.t : '');
      html += '<button type="button" class="card send-card" data-open="' + p.photoId + '" aria-label="' + esc(aria) + '"><div class="th"' + bgStyle(p) + '></div><div class="grow"><div class="row between"><b>' + esc(shortId(p.photoId)) + '</b><span class="sub">' + U.fmtBytes(p.size) + '</span></div>';
      html += '<div class="chips">' + chip({ t: '写真 ' + is.t, c: is.c }) + chip(ls) + (cs ? chip(cs) : '') + (as ? chip(as) : '') + '</div>';
      if (cur) html += '<div class="mini-bar"><i style="width:' + Math.round(s.current.ratio * 100) + '%"></i></div>';
      if (p.err) html += '<div class="errline">! ' + esc(p.err.message) + '（' + p.err.count + '回目）</div>';
      if (p.labelErr) html += '<div class="errline">! 正解: ' + esc(p.labelErr.message) + '</div>';
      if (p.cropErr) html += '<div class="errline">! 切り出し: ' + esc(p.cropErr.message) + '（' + p.cropErr.count + '回目）</div>';
      html += '</div></button>';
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

    html += '<div class="card"><h2>撮影</h2><div class="switch-row"><div><b>届いたら端末から原本を消す</b><div class="sub">通常はオフ。オンにすると送信済みの過去の原本も削除します。</div></div><input type="checkbox" id="set-autodel"' + (s.autoDelete ? ' checked' : '') + '></div>';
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
      '<text class="s" x="180" y="56" text-anchor="middle">撮影 → 枠・薬剤名 → 用途を選んで保存</text>' +
      '<text class="s" x="180" y="76" text-anchor="middle">撮った写真はすぐ端末内に保存</text>' +
      '<text class="s" x="180" y="94" text-anchor="middle">（サイトデータ消去に注意）</text>' +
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
      [['撮影', '撮影した写真をこの端末のアプリ内に保存します', 'accent'],
       ['保存して送信', '用途を選んで保存すると、裏で送り始めます', 'accent'],
       ['閉じる・画面ロック', 'iPhoneの制限で、送信はここで一時停止', 'warn'],
       ['次に開く', '届いた所の続きから自動で再開します', 'accent'],
       ['到着確認 → 原本を保持', '初期設定では送信後もアプリ内に残ります', 'ok']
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
  var lb = { photo: null, dirty: false, sheetBox: null, undoStack: [], purpose: null };   // purpose: この写真の用途（保存で選ぶ。最初は前の写真と同じ）

  function snapshotBoxes() {
    if (!labeler) return null;
    return {
      selectedId: labeler.selectedId,
      boxes: labeler.boxes.map(function (b) { return Object.assign({}, b); })
    };
  }
  function pushUndo() {
    var snap = snapshotBoxes();
    if (!snap) return;
    lb.undoStack.push(snap);
    if (lb.undoStack.length > 30) lb.undoStack.shift();
    updateUndoBtn();
  }
  function updateUndoBtn() {
    var btn = $('lb-undo');
    if (btn) btn.disabled = lb.undoStack.length === 0;
  }
  function doUndo() {
    if (!labeler || !lb.undoStack.length) return;
    var snap = lb.undoStack.pop();
    labeler.boxes = snap.boxes;
    labeler.selectedId = labeler.getBox(snap.selectedId) ? snap.selectedId : null;
    labeler.draw();
    lb.dirty = true;
    updateUndoBtn();
    renderPanel();
    toast('1つ前に戻しました', 1600);
  }
  function applyPrevLabels() {
    if (!labeler || !lb.photo) return;
    var prev = settings.get().lastLabels || [];
    var order = labeler.ordered();
    if (!prev.length || !order.length) return;
    pushUndo();
    var n = Math.min(order.length, prev.length);
    for (var i = 0; i < n; i++) {
      var b = order[i], pr = prev[i];
      b.name = pr.name;
      b.nameSource = pr.nameSource;
      b.catalogPriority = pr.catalogPriority;
      b.form = pr.form || b.form;
      b.side = pr.side || b.side;
    }
    lb.dirty = true;
    labeler.draw();
    var nextUn = labeler.ordered().find(function (x) { return !x.name; });
    if (nextUn) labeler.select(nextUn.id);
    else renderPanel();
    toast('前回の薬剤名 ' + n + ' 件を引き継ぎました（戻すで取消可）', 3000);
  }

  function ensureLabeler() {
    if (!labeler) {
      labeler = new PTP.Labeler($('lb-canvas'), $('lb-stage'));
      labeler.onBeforeChange = function () { pushUndo(); };
      labeler.onSelect = function () { renderPanel(); };
      labeler.onChange = function () { lb.dirty = true; renderPanel(); };
      labeler.onCreate = function (b) {
        lb.dirty = true;
        if (lb.photo && lb.photo.single && lb.purpose === '単体評価用') { applySingleDrug(b); labeler.draw(); renderPanel(); return; }   // v1.5 以前の端末データ（撮影前に薬剤を選んだ単体評価用）: 薬剤名は自動
        openSheet(b);
      };
      labeler.onMode = function (on) { $('lb-draw').setAttribute('aria-pressed', on ? 'true' : 'false'); };
    }
    return labeler;
  }

  /** 単体評価用: 枠に、撮影前に選んだ薬剤名を入れる */
  function applySingleDrug(b) {
    var d = lb.photo && lb.photo.single;
    if (!d) return;
    b.name = d.name; b.nameSource = d.source; b.catalogPriority = d.source === 'catalog' ? d.priority : null;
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
    hideToast();
    lb.photo = p; lb.dirty = false; lb.undoStack = [];
    var pp = p.purpose ? U.normPurpose(p.purpose) : null;
    if (pp && U.isRetiredPurpose(pp)) pp = null;
    var lastPurpose = U.normPurpose(settings.get().lastPurpose);
    lb.purpose = pp || (U.PURPOSE_LIST.indexOf(lastPurpose) >= 0 ? lastPurpose : null);
    var countInput = $('lb-tablet-count');
    countInput.value = p.label && Number.isSafeInteger(p.label.tabletCount) ? p.label.tabletCount : '';
    countInput.removeAttribute('aria-invalid');
    updateUndoBtn();
    document.body.classList.add('lb-open');
    $('labeler').hidden = false;
    renderPurpose();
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
    var bmp = null;
    if (hotView && hotView.photoId === photoId) {
      bmp = hotView.bmp;
      hotView = null;                              // 所有権を labeler へ移す（二重デコード回避）
    } else {
      if (pendingViews.has(photoId)) { try { await pendingViews.get(photoId); } catch (e) { /* 無視 */ } }
      var vb = await store.getView(photoId);
      if (!vb && !p.blobDeleted) {
        // 縮小画像が無ければ原本から作り直す
        var ob = await store.getBlob(photoId);
        if (ob) { try { await prepare(p, ob, false); await store.savePhoto(p); vb = await store.getView(photoId); } catch (e) { /* 下で扱う */ } }
      }
      if (!vb) { $('lb-busy').hidden = true; toast('画像を読み込めません', 4000); return; }
      try { bmp = await createImageBitmap(vb); } catch (e) {
        var ld = await loadImage(vb); bmp = ld.im;
      }
    }
    if (lb.photo !== p) {
      if (bmp && typeof bmp.close === 'function') { try { bmp.close(); } catch (e) { /* 無視 */ } }
      return;
    }
    L.setImage(bmp, p.width, p.height);
    var boxes;
    if (p.draft) boxes = cloneObjects(p.draft);
    else if (p.label) boxes = cloneObjects(p.label.objects);
    else if (p.single) {
      // 単体評価用: 自動枠のうち最もそれらしい1つだけ出し、薬剤名は自動で入れる。無ければ枠なし（手で描く）
      var best = U.pickSingleBox(p.autoBoxes);
      boxes = best ? [{ id: null, x0: best.x0, y0: best.y0, x1: best.x1, y1: best.y1, name: p.single.name, nameSource: p.single.source,
        catalogPriority: p.single.source === 'catalog' ? p.single.priority : null,
        form: settings.get().lastForm, side: settings.get().lastSide, boxSource: 'auto', note: '' }] : [];
    }
    else boxes = (p.autoBoxes || []).map(function (b) {
      return { id: null, x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, name: null, nameSource: null, catalogPriority: null, form: settings.get().lastForm, side: settings.get().lastSide, boxSource: 'auto', note: '' };
    });
    L.setBoxes(boxes);
    $('lb-busy').hidden = true;
    if (!p.label && !p.draft) {
      if (p.detect && p.detect.ran && !p.detect.error) {
        $('lb-busy').hidden = false;
        $('lb-busy').classList.add('done');
        $('lb-busy-text').textContent = p.single ? (boxes.length ? '最もそれらしい枠を1つ出しました。必要なら直してください' : '枠は見つかりませんでした。ドラッグで1つ描いてください')
          : boxes.length ? '自動で ' + boxes.length + ' 個の枠を見つけました（未確認）' : '枠は見つかりませんでした。ドラッグで描いてください';
        setTimeout(function () { $('lb-busy').hidden = true; $('lb-busy').classList.remove('done'); }, 2600);
      }
    }
    var firstUnnamed = L.ordered().find(function (b) { return !b.name; });
    if (firstUnnamed && !p.label) L.select(firstUnnamed.id);
    else if (p.single && !p.label && boxes.length === 1) L.select(L.ordered()[0].id);   // 単体評価用: 枠を選んでおく（フル/断片・表/裏をすぐ押せる）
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
    document.body.classList.remove('lb-open');
    if (labeler) labeler.setImage(null, 0, 0);
    lb.photo = null; lb.dirty = false; lb.undoStack = []; lb.purpose = null;
    renderCurrent(true);
  }

  function renderPurpose() {
    var row = $('lb-purpose');
    if (!row) return;
    row.querySelectorAll('.lb-p').forEach(function (b) {
      var on = b.dataset.lbp === lb.purpose;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    row.classList.toggle('attn', !lb.purpose);
    var single = lb.purpose === '単体評価用';
    $('lb-tablet-count-row').hidden = !single;
    $('lb-tablet-count').disabled = !single;
    $('lb-tablet-count').required = single;
    if (lb.photo) $('lb-title').textContent = shortId(lb.photo.photoId) + '・' + (lb.purpose || '用途を選んでください');
  }
  /** 前の写真の薬剤名（重複なし）。この枠と同じ並びの番号の薬剤を先頭にする。勝手に確定はしない（候補の先頭に出すだけ） */
  function prevLabelItems(box) {
    var prev = settings.get().lastLabels || [], seen = {}, out = [];
    var order = labeler ? labeler.ordered() : [];
    var k = box ? order.indexOf(box) : -1;
    var first = (k >= 0 && k < prev.length) ? prev[k] : prev[0];
    [first].concat(prev).forEach(function (x) {
      if (!x || !x.name || seen[x.name]) return;
      seen[x.name] = 1; out.push(x);
    });
    return out;
  }

  function updateSaveHints(order) {
    var unnamed = order.filter(function (x) { return !x.name; }).length;
    var priv = $('lb-privacy');
    var chkLabel = priv ? priv.closest('.check') : null;
    if (chkLabel) chkLabel.classList.toggle('attn', order.length > 0 && unnamed === 0 && !priv.checked);
    var saveBtn = $('lb-save');
    if (saveBtn) {
      saveBtn.textContent = unnamed > 0 ? '保存して次へ（未 ' + unnamed + '）' : '保存して次へ';
    }
  }

  function renderStrip(order, sel) {
    var strip = $('lb-strip');
    if (!strip) return;
    if (!labeler || !lb.photo) { strip.innerHTML = ''; return; }
    var parts = [];
    var unnamed = 0;
    for (var i = 0; i < order.length; i++) {
      var x = order[i];
      if (!x.name) unnamed++;
      var isSel = sel && sel.id === x.id;
      var cls = 'bx-pill ' + (isSel ? 'sel' : (x.name ? 'ok' : 'warn'));
      var txt = x.name ? x.name : '未確認';
      var aria = '枠 ' + (i + 1) + '、' + (x.name ? x.name + '、' + x.form + '、' + x.side : '薬剤名未設定');
      parts.push('<button type="button" class="' + cls + '" data-boxid="' + x.id + '" role="listitem" aria-current="' + (isSel ? 'true' : 'false') + '" aria-label="' + esc(aria) + '"><span class="bx-n" aria-hidden="true">' + (i + 1) + '</span><span class="bx-nm">' + esc(txt) + '</span></button>');
    }
    var prev = settings.get().lastLabels || [];
    if (unnamed > 0 && prev.length && order.length && !(lb.photo && lb.photo.single)) {
      var cnt = Math.min(order.length, prev.length);
      parts.push('<button type="button" id="lb-copy-prev" class="bx-pill prev-btn" aria-label="直前の写真と同じ薬剤の並びを引き継ぐ">↺ 前回の並び (' + cnt + ')</button>');
    }
    strip.innerHTML = parts.join('');
    if (sel) {
      var activeEl = strip.querySelector('[data-boxid="' + sel.id + '"]');
      if (activeEl && activeEl.scrollIntoView) {
        try { activeEl.scrollIntoView({ inline: 'nearest', block: 'nearest' }); } catch (e) { /* 無視 */ }
      }
    } else {
      strip.scrollLeft = 0;
    }
  }

  function renderPanel() {
    var panel = $('lb-panel');
    if (!labeler || !lb.photo) { panel.innerHTML = ''; renderStrip([], null); return; }
    var b = labeler.selected();
    var order = labeler.ordered();
    var named = order.filter(function (x) { return x.name; }).length;
    renderStrip(order, b);
    updateSaveHints(order);
    var html;
    if (!b) {
      if (lb.purpose === '単体評価用') {
        html = '<div class="hint"><b style="color:var(--text)">単体評価用</b>　枠 ' + order.length + ' 個<br>' + (order.length === 1 ? '枠をタップすると薬剤名・フル/断片・表/裏を選べます。' : '枠は<b>ちょうど1つ</b>にしてください（ドラッグで描く／枠を選んで削除）。') + '</div>';
      } else
      html = '<div class="hint"><b style="color:var(--text)">' + order.length + ' 枠</b>（薬剤名あり ' + named + ' ／ 未設定 ' + (order.length - named) + '）<br>' +
        '上の枠一覧または写真上の枠をタップで選択。ドラッグで移動・丸で変形。何もない所をドラッグすると新しい枠。</div>';
    } else {
      var n = order.indexOf(b) + 1;
      html = '<div class="row between" style="margin-bottom:6px"><b>枠 ' + n + ' / ' + order.length + '</b><span class="chip ' + (b.name ? 'ok' : 'warn') + '">' + (b.name ? '✓ 確定' : '! 未確認') + (b.boxSource === 'manual' ? '・手描き' : '') + '</span></div>';
      var singleLocked = false;
      html += '<button class="name-btn' + (b.name ? '' : ' empty') + '" id="pn-name" type="button"' + (singleLocked ? ' disabled aria-disabled="true"' : '') + '><span class="nm">' + (b.name ? esc(b.name) : '薬剤名を選ぶ') + '</span><span aria-hidden="true">›</span></button>';
      html += '<div class="opts"><div class="seg" data-seg="form" role="group" aria-label="シートの形状"><button type="button" data-v="フル" class="' + (b.form === 'フル' ? 'on' : '') + '" aria-pressed="' + (b.form === 'フル') + '">フル</button><button type="button" data-v="断片" class="' + (b.form === '断片' ? 'on' : '') + '" aria-pressed="' + (b.form === '断片') + '">断片</button></div>';
      html += '<div class="seg" data-seg="side" role="group" aria-label="シートの表裏"><button type="button" data-v="表" class="' + (b.side === '表' ? 'on' : '') + '" aria-pressed="' + (b.side === '表') + '">表</button><button type="button" data-v="裏" class="' + (b.side === '裏' ? 'on' : '') + '" aria-pressed="' + (b.side === '裏') + '">裏</button></div>';
      html += '<button class="btn danger small" id="pn-del" type="button" aria-label="枠 ' + n + ' を削除">削除</button></div>';
    }
    panel.innerHTML = html;
  }

  // 検索シート
  function recents() { return settings.get().recent || []; }
  function pushRecent(item) {
    var r = recents().filter(function (x) { return x.label !== item.label; });
    r.unshift(item);
    settings.set({ recent: r.slice(0, 10) }, { silent: true });
  }
  var sheetFilter = 'all';   // 'all' | 'eval41'
  function setSheetFilter(f) {
    sheetFilter = f;
    document.querySelectorAll('#sheet-tabs [data-sfilter]').forEach(function (b) {
      var on = b.dataset.sfilter === f;
      b.classList.toggle('on', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
  }
  /** 撮影前に薬剤を1つ選ぶ（単体評価用）。選んだら cb({name, source, priority}) */
  function openSheetPick(cb) {
    lb.sheetPick = cb;
    openSheet(null);
  }
  function openSheet(box) {
    if (box) lb.sheetPick = null;
    lb.sheetBox = box;
    $('sheet').hidden = false;
    $('sheet-q').value = '';
    $('sheet-clear').hidden = true;
    setSheetFilter('all');
    renderSheet('');
    fitSheetToViewport();
    drawSheetZoom(box);
    setTimeout(function () { $('sheet-q').focus(); }, 60);
  }

  /** 薬剤名を選ぶ間、いま囲んでいる枠の中身を拡大して見せる。縮小画像（labeler が持つ向き適用後の絵）から切り出す。
   *  枠の座標は「向き適用後の画素」なので、縮小画像との比（img.width / W）だけで対応する（EXIF の回転は縮小画像を作る時点で済んでいる） */
  function drawSheetZoom(box) {
    var z = $('sheet-zoom'), cv = $('sheet-zoom-cv');
    var L = labeler;
    if (!box || !L || !L.img || !L.W || !L.H || !(box.x1 > box.x0) || !(box.y1 > box.y0)) { z.hidden = true; cv.removeAttribute('data-src'); return; }
    z.hidden = false;
    var r = z.getBoundingClientRect();
    var dpr = Math.min(window.devicePixelRatio || 1, 3);
    var cw = Math.max(1, Math.round(r.width * dpr)), ch = Math.max(1, Math.round(r.height * dpr));
    if (cv.width !== cw) cv.width = cw;
    if (cv.height !== ch) cv.height = ch;
    var m = Math.max(box.x1 - box.x0, box.y1 - box.y0) * 0.08;               // 枠のまわりを少し足して、囲みが見えるようにする
    var sx0 = Math.max(0, box.x0 - m), sy0 = Math.max(0, box.y0 - m);
    var sx1 = Math.min(L.W, box.x1 + m), sy1 = Math.min(L.H, box.y1 + m);
    var sw = sx1 - sx0, sh = sy1 - sy0;
    var s = Math.min(cw / sw, ch / sh);
    var dw = sw * s, dh = sh * s, ox = (cw - dw) / 2, oy = (ch - dh) / 2;
    var kx = L.img.width / L.W, ky = L.img.height / L.H;
    var ctx = cv.getContext('2d');
    ctx.fillStyle = '#111';
    ctx.fillRect(0, 0, cw, ch);
    try { ctx.drawImage(L.img, sx0 * kx, sy0 * ky, sw * kx, sh * ky, ox, oy, dw, dh); } catch (e) { /* 画像が閉じられていたら黒のまま */ }
    ctx.strokeStyle = '#4da3ff'; ctx.lineWidth = Math.max(2, 2 * dpr); ctx.setLineDash([6 * dpr, 4 * dpr]);
    ctx.strokeRect(ox + (box.x0 - sx0) * s, oy + (box.y0 - sy0) * s, (box.x1 - box.x0) * s, (box.y1 - box.y0) * s);
    cv.dataset.src = [sx0, sy0, sw, sh].map(Math.round).join(',');
    cv.dataset.box = [box.x0, box.y0, box.x1, box.y1].map(Math.round).join(',');
    var n = L.ordered().indexOf(box) + 1;
    $('sheet-zoom-cap').textContent = (n ? '枠 ' + n : 'この枠') + (box.name ? '：' + box.name : '');
  }
  // ------------------------------------------------------------ 枠の全画面拡大（v1.5.1）
  /** 薬剤名シートの拡大画像をタップすると、枠の中身を黒背景で画面いっぱいに出す。ピンチ・ドラッグ・ダブルタップ・×・背景タップ・下スワイプ。
   *  画素は原本（IndexedDB）から枠の範囲だけを切り出す（向き1は createImageBitmap の範囲指定、向き1以外は <img>＝EXIF適用済みから drawImage で切る。crops.js と同じ方法）。
   *  長辺は 2400px まで（iOS のキャンバス上限を避ける）。原本が無い・切り出しに失敗・約1,600万画素超なら、縮小画像から切った絵にする（data-res = view）。 */
  var ZV_MAX_SIDE = 2400;
  var zv = null;
  async function buildZoomCanvas(box) {
    var L = labeler, p = lb.photo;
    var m = Math.max(box.x1 - box.x0, box.y1 - box.y0) * 0.08;
    var x0 = Math.max(0, Math.floor(box.x0 - m)), y0 = Math.max(0, Math.floor(box.y0 - m));
    var x1 = Math.min(L.W, Math.ceil(box.x1 + m)), y1 = Math.min(L.H, Math.ceil(box.y1 + m));
    var w = x1 - x0, h = y1 - y0;
    var sc = Math.min(1, ZV_MAX_SIDE / Math.max(w, h));
    var cw = Math.max(1, Math.round(w * sc)), ch = Math.max(1, Math.round(h * sc));
    var cv = document.createElement('canvas'); cv.width = cw; cv.height = ch;
    var ctx = cv.getContext('2d');
    var res = 'view';
    try {
      var blob = (p && !p.blobDeleted && w * h <= 16000000) ? await store.getBlob(p.photoId) : null;
      if (blob) {
        if ((p.orientation || 1) === 1 && typeof createImageBitmap === 'function') {
          var bmp = await createImageBitmap(blob, x0, y0, w, h);
          try { ctx.drawImage(bmp, 0, 0, w, h, 0, 0, cw, ch); } finally { if (bmp.close) bmp.close(); }
        } else {
          var ld = await loadImage(blob);
          try {
            if (ld.im.naturalWidth !== L.W || ld.im.naturalHeight !== L.H) throw new Error('size');
            ctx.drawImage(ld.im, x0, y0, w, h, 0, 0, cw, ch);
          } finally { ld.im.src = ''; URL.revokeObjectURL(ld.url); }
        }
        res = 'original';
      }
    } catch (e) { res = 'view'; }
    if (res === 'view') {
      var kx = L.img.width / L.W, ky = L.img.height / L.H;
      ctx.clearRect(0, 0, cw, ch);
      ctx.drawImage(L.img, x0 * kx, y0 * ky, w * kx, h * ky, 0, 0, cw, ch);
    }
    cv.dataset.res = res;
    cv.dataset.src = [x0, y0, w, h].join(',');
    return cv;
  }
  async function openZoomViewer(box) {
    if (zv || !box || !labeler || !labeler.img || !lb.photo) return;
    zv = { busy: true };
    var src;
    try { src = await buildZoomCanvas(box); } catch (e) { zv = null; toast('拡大を開けません', 3000); return; }
    var root = $('zv'), cv = $('zv-cv');
    cv.width = src.width; cv.height = src.height;
    cv.getContext('2d').drawImage(src, 0, 0);
    cv.dataset.res = src.dataset.res; cv.dataset.src = src.dataset.src;
    cv.dataset.box = [box.x0, box.y0, box.x1, box.y1].map(Math.round).join(',');
    root.hidden = false;
    root.style.background = '#000';
    var r = root.getBoundingClientRect();
    var s0 = Math.min(r.width / cv.width, r.height / cv.height);
    zv = { k: s0, tx: (r.width - cv.width * s0) / 2, ty: (r.height - cv.height * s0) / 2, minK: s0, maxK: Math.max(s0 * 8, 3), vw: r.width, vh: r.height, ptr: new Map(), drag: null, lastTap: null };
    zvApply();
  }
  function zvClamp() {
    var cv = $('zv-cv'), w = cv.width * zv.k, h = cv.height * zv.k;
    zv.tx = w <= zv.vw ? (zv.vw - w) / 2 : Math.min(0, Math.max(zv.vw - w, zv.tx));
    zv.ty = h <= zv.vh ? (zv.vh - h) / 2 : Math.min(0, Math.max(zv.vh - h, zv.ty));
  }
  function zvApply(extraY) {
    var cv = $('zv-cv');
    cv.style.transform = 'translate(' + zv.tx + 'px,' + (zv.ty + (extraY || 0)) + 'px) scale(' + zv.k + ')';
    cv.dataset.k = (zv.k / zv.minK).toFixed(3);
  }
  function closeZoomViewer() {
    if (!zv) return;
    var root = $('zv'), cv = $('zv-cv');
    root.hidden = true;
    cv.width = 1; cv.height = 1; cv.style.transform = '';
    zv = null;
  }
  function zvZoomAt(cx, cy, k) {
    k = Math.max(zv.minK, Math.min(zv.maxK, k));
    var px = (cx - zv.tx) / zv.k, py = (cy - zv.ty) / zv.k;
    zv.k = k; zv.tx = cx - px * k; zv.ty = cy - py * k;
    zvClamp(); zvApply();
  }
  function initZoomViewer() {
    var root = $('zv'), cv = $('zv-cv');
    function pts() { return Array.from(zv.ptr.values()); }
    function startPinch() {
      var a = pts(); if (a.length < 2) return;
      var d = Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) || 1;
      zv.pinch = { d: d, k: zv.k, mx: (a[0].x + a[1].x) / 2, my: (a[0].y + a[1].y) / 2, tx: zv.tx, ty: zv.ty };
      zv.drag = null;
    }
    root.addEventListener('pointerdown', function (e) {
      if (!zv || zv.busy || e.target.closest('.zv-close')) return;
      if (e.pointerType === 'mouse' && e.button !== 0) return;
      try { root.setPointerCapture(e.pointerId); } catch (x) { /* 無視 */ }
      zv.ptr.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (zv.ptr.size === 1) {
        zv.drag = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t0: e.timeStamp, lx: e.clientX, ly: e.clientY, moved: 0, pinched: false, swipe: 0 };
      } else if (zv.ptr.size === 2) {
        zv.pinched = true; startPinch();
      }
    });
    root.addEventListener('pointermove', function (e) {
      if (!zv || zv.busy || !zv.ptr.has(e.pointerId)) return;
      zv.ptr.set(e.pointerId, { x: e.clientX, y: e.clientY });
      if (zv.pinch && zv.ptr.size >= 2) {
        var a = pts(), d = Math.hypot(a[0].x - a[1].x, a[0].y - a[1].y) || 1;
        var mx = (a[0].x + a[1].x) / 2, my = (a[0].y + a[1].y) / 2;
        var k = Math.max(zv.minK * 0.8, Math.min(zv.maxK, zv.pinch.k * d / zv.pinch.d));
        var px = (zv.pinch.mx - zv.pinch.tx) / zv.pinch.k, py = (zv.pinch.my - zv.pinch.ty) / zv.pinch.k;
        zv.k = k; zv.tx = mx - px * k; zv.ty = my - py * k;
        zvClamp(); zvApply();
        return;
      }
      var g = zv.drag;
      if (!g || g.id !== e.pointerId) return;
      var dx = e.clientX - g.lx, dy = e.clientY - g.ly;
      g.lx = e.clientX; g.ly = e.clientY;
      g.moved = Math.max(g.moved, Math.hypot(e.clientX - g.x0, e.clientY - g.y0));
      if (zv.k > zv.minK * 1.02) { zv.tx += dx; zv.ty += dy; zvClamp(); zvApply(); }
      else if (g.moved >= 10) {                       // 等倍のときの縦ドラッグ: 指に合わせて下がり、離すと閉じる／戻る
        g.swipe = Math.max(0, e.clientY - g.y0);
        zvApply(g.swipe);
        root.style.background = 'rgba(0,0,0,' + (1 - Math.min(0.6, g.swipe / 400)) + ')';
      }
    });
    function up(e) {
      if (!zv || zv.busy || !zv.ptr.has(e.pointerId)) return;
      var cancel = e.type === 'pointercancel', g = zv.drag, wasPinch = !!zv.pinch;
      zv.ptr.delete(e.pointerId);
      if (zv.ptr.size < 2) zv.pinch = null;
      if (zv.ptr.size === 1) {                          // ピンチから指1本に戻ったら、そのままドラッグを続ける
        var rest = pts()[0], id = Array.from(zv.ptr.keys())[0];
        zv.drag = { id: id, x0: rest.x, y0: rest.y, t0: e.timeStamp, lx: rest.x, ly: rest.y, moved: 99, pinched: true, swipe: 0 };
        return;
      }
      if (zv.ptr.size > 0 || !g || g.id !== e.pointerId) return;
      zv.drag = null;
      if (zv.k < zv.minK) zvZoomAt(zv.vw / 2, zv.vh / 2, zv.minK);
      var dt = Math.max(1, e.timeStamp - g.t0);
      if (cancel) { root.style.background = '#000'; zvApply(); return; }
      if (g.swipe > 0 && !zv.pinched) {
        if (g.swipe >= 80 || (g.swipe >= 24 && g.swipe / dt >= 0.5)) { closeZoomViewer(); return; }
        root.style.background = '#000'; zvApply(); return;
      }
      if (g.moved < 10 && !g.pinched && !wasPinch && dt < 500) {          // タップ
        var r = cv.getBoundingClientRect();
        var inside = e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom;
        if (!inside) { closeZoomViewer(); return; }                          // 背景（余白）のタップ
        var lt = zv.lastTap;
        if (lt && e.timeStamp - lt.t < 320 && Math.hypot(e.clientX - lt.x, e.clientY - lt.y) < 40) {
          zv.lastTap = null;
          if (zv.k > zv.minK * 1.05) zvZoomAt(e.clientX, e.clientY, zv.minK);   // ダブルタップ: 拡大 ⇄ 元に戻す
          else zvZoomAt(e.clientX, e.clientY, Math.min(zv.maxK, zv.minK * 3));
        } else zv.lastTap = { t: e.timeStamp, x: e.clientX, y: e.clientY };
      }
      if (zv && !zv.ptr.size) zv.pinched = false;
    }
    root.addEventListener('pointerup', up);
    root.addEventListener('pointercancel', up);
    $('zv-close').addEventListener('click', function () { closeZoomViewer(); });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && zv && !zv.busy) { e.stopPropagation(); closeZoomViewer(); } }, true);
    window.addEventListener('resize', function () {
      if (!zv || zv.busy) return;
      var r = root.getBoundingClientRect(), s0 = Math.min(r.width / cv.width, r.height / cv.height);
      zv.vw = r.width; zv.vh = r.height; zv.k = s0; zv.minK = s0; zv.maxK = Math.max(s0 * 8, 3); zvClamp(); zvApply();
    });
  }
  /** つまみ・拡大画像を下へ引くと、検索シートを閉じる（80px 以上、または速いスワイプ）。指に合わせてシートが下がり、足りなければ戻る。
   *  Pointer Events を使う（iOS Safari 13 以上で touch も pointer として届く）。対象は touch-action:none にしてあるので、候補一覧のスクロールとは干渉しない。
   *  閉じる処理は「閉じる」ボタンの click をそのまま呼ぶ。 */
  function initSheetDragClose() {
    var card = document.querySelector('#sheet .sheet-card');
    var st = null;
    function onDown(e) {
      if (st || (e.pointerType === 'mouse' && e.button !== 0)) return;
      st = { id: e.pointerId, x0: e.clientX, y0: e.clientY, t0: e.timeStamp, dy: 0, moved: 0, el: e.currentTarget };
      try { st.el.setPointerCapture(e.pointerId); } catch (x) { /* 無視 */ }
      card.classList.remove('settling'); card.classList.add('dragging');
    }
    function onMove(e) {
      if (!st || e.pointerId !== st.id) return;
      st.dy = Math.max(0, e.clientY - st.y0);
      st.moved = Math.max(st.moved, Math.hypot(e.clientX - st.x0, e.clientY - st.y0));
      card.style.transform = 'translateY(' + st.dy + 'px)';
    }
    function onUp(e) {
      if (!st || e.pointerId !== st.id) return;
      var dy = st.dy, dt = Math.max(1, e.timeStamp - st.t0), cancel = e.type === 'pointercancel';
      var isTap = !cancel && st.moved < 10 && st.el.id === 'sheet-zoom';      // 移動10px未満のタップ: 全画面で拡大（下へのドラッグはシートを閉じる）
      st = null;
      card.classList.remove('dragging');
      if (isTap) { card.style.transform = ''; openZoomViewer(lb.sheetBox); return; }
      if (!cancel && (dy >= 80 || (dy >= 24 && dy / dt >= 0.5))) {
        card.classList.add('settling');
        card.style.transform = 'translateY(100%)';
        setTimeout(function () {
          card.classList.remove('settling'); card.style.transform = '';
          if (!$('sheet').hidden) $('sheet-close').click();
        }, 200);
      } else {
        card.classList.add('settling');
        card.style.transform = '';
        setTimeout(function () { card.classList.remove('settling'); }, 220);
      }
    }
    ['#sheet .sheet-handle', '#sheet-zoom'].forEach(function (sel) {
      var el = document.querySelector(sel);
      el.addEventListener('pointerdown', onDown);
      el.addEventListener('pointermove', onMove);
      el.addEventListener('pointerup', onUp);
      el.addEventListener('pointercancel', onUp);
    });
  }
  /** キーボードが出て見える範囲が狭くなったら、検索シートを見える範囲に収める（拡大写真・検索欄・候補が同時に見える） */
  function fitSheetToViewport() {
    var sh = $('sheet');
    if (sh.hidden) return;
    var vv = window.visualViewport;
    var fit = !!vv && (vv.height < window.innerHeight - 40 || vv.offsetTop > 1);
    sh.classList.toggle('vvfit', fit);
    sh.style.top = fit ? vv.offsetTop + 'px' : '';
    sh.style.bottom = fit ? 'auto' : '';
    sh.style.height = fit ? vv.height + 'px' : '';
    if (lb.sheetBox) requestAnimationFrame(function () { if (!sh.hidden) drawSheetZoom(lb.sheetBox); });
  }
  function drugRow(label, tag, attrs, cls) {
    return buildDrugRowHtml(label, tag, attrs, cls);
  }
  // 濁点などを読み替える場合も、数字は別の規格の一部と誤認しない。
  function suggestedPosition(name, query) {
    var leftNumber = /^\d/.test(query), rightNumber = /\d$/.test(query);
    for (var pos = name.indexOf(query); pos >= 0; pos = name.indexOf(query, pos + 1)) {
      if (leftNumber && /[\d.]/.test(name.charAt(pos - 1))) continue;
      if (rightNumber && /[\d.]/.test(name.charAt(pos + query.length))) continue;
      return pos;
    }
    return -1;
  }

  function drugSuggestions(query) {
    if (!/[ぁ-ゖ].*[ぁ-ゖ]/.test(query)) return [];
    var kana = U.foldDrugKana(query);
    var prefix = [], other = [];
    for (var i = 0; i < DRUGS.length; i++) {
      var d = DRUGS[i];
      if (sheetFilter === 'eval41' && !d.is41) continue;
      var pos = suggestedPosition(d.kana, kana);
      if (pos === 0) prefix.push(d);
      else if (pos > 0) other.push(d);
    }
    return prefix.concat(other).slice(0, 6);
  }

  var sheetShowAll = false;
  function renderSheet(query, showAll) {
    sheetShowAll = !!showAll;
    $('sheet-clear').hidden = !query;
    var nq = U.normalizeQuery(query);
    var parts = [];
    var rec = recents();
    var recSet = Object.create(null);
    for (var ri = 0; ri < rec.length; ri++) recSet[rec[ri].label] = 1;
    function recChips() {
      var out = ['<div class="recent-grid">'];
      for (var i = 0; i < rec.length; i++) {
        var r = rec[i];
        var d = r.source === 'catalog' ? DRUG_BY_P[r.priority] : null;
        if (sheetFilter === 'eval41' && (!d || !d.is41)) continue;
        if (d) out.push(buildDrugRowHtml(d.label, d.is41 ? '★ 評価' : '', 'data-kind="catalog" data-p="' + d.priority + '"', 'rec-chip'));
        else out.push(buildDrugRowHtml(r.label, '自由', 'data-kind="free" data-name="' + esc(r.label) + '"', 'rec-chip'));
      }
      out.push('</div>');
      return out.length > 2 ? out.join('') : '';
    }
    if (!nq) {
      var prevItems = lb.sheetBox ? prevLabelItems(lb.sheetBox) : [];
      if (prevItems.length) {
        var pv = ['<div class="recent-grid">'];
        prevItems.forEach(function (x) {
          var d = x.nameSource === 'catalog' ? DRUG_BY_P[x.catalogPriority] : null;
          if (d) pv.push(buildDrugRowHtml(d.label, d.is41 ? '★ 評価' : '', 'data-kind="catalog" data-p="' + d.priority + '"', 'rec-chip prev-chip'));
          else pv.push(buildDrugRowHtml(x.name, '自由', 'data-kind="free" data-name="' + esc(x.name) + '"', 'rec-chip prev-chip'));
        });
        pv.push('</div>');
        parts.push('<div class="sheet-sec">前の写真と同じ薬剤（タップで選択）</div>', pv.join(''));
      }
      var rc = rec.length ? recChips() : '';
      if (rc) parts.push('<div class="sheet-sec">最近使った（1タップ選択）</div>', rc);
      parts.push('<div class="sheet-sec">★ 評価の41薬剤</div>', DRUG_41_HTML);
      if (sheetFilter !== 'eval41') {
        parts.push('<div class="sheet-sec">その他の薬剤は、名前を入力して探します（全 ' + DRUGS.length + ' 種）</div>');
      }
    } else {
      var recHits = [], evalPrefix = [], evalSub = [], otherPrefix = [], otherSub = [];
      for (var i = 0; i < DRUGS.length; i++) {
        var d = DRUGS[i];
        if (sheetFilter === 'eval41' && !d.is41) continue;
        var pos = d.n.indexOf(nq);
        if (pos < 0) continue;
        if (recSet[d.label]) recHits.push(d);
        else if (d.is41) (pos === 0 ? evalPrefix : evalSub).push(d);
        else (pos === 0 ? otherPrefix : otherSub).push(d);
      }
      var matches = recHits.concat(evalPrefix, evalSub, otherPrefix, otherSub);
      var limit = sheetShowAll ? matches.length : 16;
      parts.push('<div class="sheet-sec">' + matches.length + ' 件' + (matches.length > limit ? '（上位' + limit + '件を表示）' : '') + '</div>');
      var end = Math.min(matches.length, limit);
      for (var j = 0; j < end; j++) parts.push(catalogRow(matches[j]));
      if (matches.length > limit) {
        parts.push('<button type="button" class="btn block small" id="sheet-more" style="margin:6px 0">残り ' + (matches.length - limit) + ' 件も表示</button>');
      }
      if (!matches.length) {
        var suggestions = drugSuggestions(nq);
        if (suggestions.length) {
          parts.push('<section class="sheet-suggest" aria-labelledby="sheet-suggest-title">' +
            '<h2 class="sheet-sec" id="sheet-suggest-title">もしかして</h2>');
          suggestions.forEach(function (d) { parts.push(catalogRow(d)); });
          parts.push('</section>');
        }
      }
      var free = String(query).trim();
      parts.push('<div class="sheet-sec">一覧に無いとき</div>', drugRow('「' + free + '」を一覧に無い薬剤として入力', '', 'data-kind="free" data-name="' + esc(free) + '"', 'free'));
    }
    var listEl = $('sheet-list');
    listEl.innerHTML = parts.join('');
    if (!showAll) listEl.scrollTop = 0;
  }

  function chooseDrug(kind, el) {
    if (lb.sheetPick) {
      var item = null;
      if (kind === 'catalog') {
        var dd = DRUG_BY_P[parseInt(el.dataset.p, 10)];
        if (dd) { item = { name: dd.label, source: 'catalog', priority: dd.priority }; pushRecent({ label: dd.label, source: 'catalog', priority: dd.priority }); }
      } else {
        var fn = String(el.dataset.name || '').trim().slice(0, 100);
        if (fn) { item = { name: fn, source: 'free', priority: null }; pushRecent({ label: fn, source: 'free', priority: null }); }
      }
      if (!item) return;
      var cb = lb.sheetPick;
      lb.sheetPick = null;
      $('sheet').hidden = true;
      cb(item);
      return;
    }
    var b = lb.sheetBox || (labeler && labeler.selected());
    if (!b) return;
    pushUndo();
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

  /** 用途を決める・直す。ドライブにまだ何も送っていなければ、端末内の用途を変えるだけ。
   *  すでに送り始めている（写真・正解・切り出しがドライブにある）なら、古い用途側から新しい用途側へ移す仕事（p.relocate）を立てる。移すのは送信係（GAS の movePhoto）。 */
  async function applyPurpose(p, to) {
    var from = p.purpose ? U.normPurpose(p.purpose) : null;
    p.single = null;
    if (from === to) return;
    var trashIds = [], delKeys = [];
    (p.crops || []).forEach(function (c) {
      if (c.driveId) trashIds.push(c.driveId);
      if (c.state === 'queued' || c.state === 'uploading' || c.state === 'building') delKeys.push(c.key);
    });
    (p.cropTrash || []).forEach(function (id) { trashIds.push(id); });
    if (delKeys.length) { try { await store.deleteCrops(delKeys); } catch (e) { /* 無視 */ } }
    p.crops = []; p.cropTrash = []; p.cropErr = null;
    var origin = p.relocate ? p.relocate.from : (p.sentPurpose ? U.normPurpose(p.sentPurpose) : null);
    var carried = p.relocate ? (p.relocate.trashIds || []) : [];
    p.purpose = to;
    p.moveErr = null;
    if (origin && origin !== to) {
      p.relocate = { from: origin, to: to, trashIds: Array.from(new Set(carried.concat(trashIds))) };
    } else {
      p.relocate = null;
      if (origin === to) p.cropTrash = trashIds;       // 元の用途へ戻した: ドライブにある古い切り出しは消して、作り直す
    }
  }

  var saving = false;
  async function saveLabel() {
    if (saving || !labeler || !labeler.img) return;
    saving = true;
    var buttons = [$('lb-save'), $('lb-save-top'), $('lb-back')];
    buttons.forEach(function (b) { b.disabled = true; });
    try { await commitLabel(); }
    catch (e) { toast('保存できませんでした。空き容量を確認して、もう一度保存してください。', 5000); }
    finally {
      saving = false;
      buttons.forEach(function (b) { b.disabled = false; });
    }
  }

  async function commitLabel() {
    var p = lb.photo;
    if (!p || !labeler) return;
    var boxes = labeler.ordered();
    var unnamed = boxes.filter(function (b) { return !b.name; });
    if (unnamed.length) {
      labeler.select(unnamed[0].id);
      toast('薬剤名が未設定の枠が ' + unnamed.length + ' 個あります（不要なら削除）', 3600);
      return;
    }
    if (!lb.purpose) {
      renderPurpose();
      toast('この写真の用途（複数評価用・単体評価用・学習用）を選んでください', 3600);
      return;
    }
    if (lb.purpose === '単体評価用' && boxes.length !== 1) {
      toast(boxes.length === 0
        ? '単体評価用は、枠がちょうど1つ必要です。ドラッグで1つ描いてください。'
        : '単体評価用は、枠がちょうど1つだけです（いま ' + boxes.length + ' 個）。薬剤が複数写っているなら用途を「複数評価用」か「学習用」に、1つだけなら余分な枠を削除してください。', 6000);
      return;
    }
    var tabletCount = null;
    if (lb.purpose === '単体評価用') {
      var countInput = $('lb-tablet-count');
      tabletCount = countInput.valueAsNumber;
      if (!countInput.validity.valid || !Number.isSafeInteger(tabletCount)) {
        countInput.setAttribute('aria-invalid', 'true');
        toast('写真に写っている錠剤数を0以上の整数で入力してください。', 3600);
        countInput.focus();
        return;
      }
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
    hideToast();
    await applyPurpose(p, lb.purpose);
    settings.set({ lastPurpose: lb.purpose }, { silent: true });
    p.label = {
      labeledAt: U.isoLocal(new Date()), noPersonalInfo: true, tabletCount: tabletCount,
      objects: boxes.map(function (b) {
        return { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y1, name: b.name, nameSource: b.nameSource, catalogPriority: b.catalogPriority, form: b.form, side: b.side, boxSource: b.boxSource, note: b.note || '' };
      })
    };
    p.draft = null;
    p.labelVersion = (p.labelVersion || 0) + 1;
    p.labelState = 'pending';
    p.labelErr = null;
    // 切り出しの計画だけ即座に立て、PNG 作成は保存後に裏で順番に処理する（次の撮影を待たせない）
    var cinfo;
    try { cinfo = await PTP.crops.plan(p); }
    catch (e) { cinfo = PTP.crops.markAllError(p, e); }
    // 複数評価用だけ、枠つき画像（確認用）を作る計画を立てる。ほかの用途なら端末内のものを捨てる（設計書 §20）
    try { await PTP.annot.plan(p); }
    catch (e) { p.annot = { labelVersion: p.labelVersion, labeledAt: p.label.labeledAt, state: 'skipped', status: 'skipped_error', err: String(e && e.message || e) }; }
    await store.savePhoto(p);
    if (boxes.length) {
      settings.set({
        lastLabels: boxes.map(function (b) {
          return { name: b.name, nameSource: b.nameSource, catalogPriority: b.catalogPriority, form: b.form, side: b.side };
        })
      }, { silent: true });
    }
    lb.dirty = false;
    var sessKey = p.sessionKey;
    $('labeler').hidden = true;
    document.body.classList.remove('lb-open');
    if (labeler) labeler.setImage(null, 0, 0);
    lb.photo = null;
    // 保存済みの計画を kick が拾う。既存の再試行待ちを新しい写真で解除しない。
    setTimeout(function () { sync.kick(false); }, 0);
    var note = '';
    if (cinfo.noOriginal) note += '\n原本が端末に無いため、切り出し ' + cinfo.noOriginal + ' 個はPCで作ります。';
    if (cinfo.tooLarge) note += '\n大きすぎる枠 ' + cinfo.tooLarge + ' 個の切り出しはPCで作ります。';
    if (cinfo.error) note += '\n切り出しを作れなかった枠が ' + cinfo.error + ' 個あります（PCで作ります）。';
    toast('保存しました（' + p.purpose + '）' + note, note ? 6000 : 2600);
    var next = photosOf(sessKey).slice().reverse().find(function (q) { return !q.label && q.photoId !== p.photoId; });
    if (next && activeSession() && activeSession().key === sessKey) { openLabeler(next.photoId); return; }
    if (activeSession()) showTab('capture'); else renderCurrent(true);
  }

  // ------------------------------------------------------------ 起動・イベント結線
  function wireSetupDialog() {
    var dialog = $('setup-dialog'), input = $('setup-link'), error = $('setup-error');

    function clearError() {
      error.hidden = true;
      error.textContent = '';
      input.removeAttribute('aria-invalid');
      input.removeAttribute('aria-describedby');
    }

    $('setup-close').addEventListener('click', function () { dialog.close(); });
    dialog.addEventListener('close', function () {
      input.value = '';
      clearError();
    });
    input.addEventListener('input', clearError);
    $('setup-form').addEventListener('submit', function (e) {
      e.preventDefault();
      var hash = '';
      try {
        var url = new URL(input.value.trim());
        var appPath = location.pathname.replace(/index\.html$/, '');
        if (url.origin === location.origin && url.pathname.replace(/index\.html$/, '') === appPath) hash = url.hash;
      } catch (ex) { /* URL の形式でない */ }
      if (!/^#(?:k|setup)=[A-Za-z0-9_-]+$/.test(hash) || !applySetup(hash)) {
        error.hidden = false;
        error.textContent = '設定リンクを読み取れませんでした。アプリのURL全体を貼り付けてください。';
        input.setAttribute('aria-invalid', 'true');
        input.setAttribute('aria-describedby', error.id);
        input.focus();
        return;
      }
      dialog.close();
      updatePill();
      renderCurrent(true);
      verifyPass();
      toast('設定しました');
    });
  }

  async function exportOriginal(id) {
    try {
      var blob = await store.getBlob(id);
      if (!blob) { toast('この端末に原本がありません。'); return; }
      var file = new File([blob], id + '.jpg', { type: 'image/jpeg' });
      if (navigator.share && navigator.canShare && navigator.canShare({files:[file]})) {
        await navigator.share({files:[file]});
        return;
      }
      var link = document.createElement('a');
      link.href = URL.createObjectURL(blob);
      link.download = file.name;
      link.click();
      setTimeout(function () { URL.revokeObjectURL(link.href); }, 60000);
    } catch (err) {
      if (!err || err.name !== 'AbortError') toast('原本を保存できませんでした。端末の空き容量や共有設定をご確認ください。');
    }
  }

  function openBatch() {
    var photos = store.photos().filter(function (p) { return !p.blobDeleted; });
    var today = U.ymd(new Date());
    function day(p) { return p.photoId.slice(0, 8); }
    var dates = Array.from(new Set(photos.map(day))).sort().reverse();
    var box = document.createElement('dialog');
    box.id = 'batch';
    box.setAttribute('aria-label', '原本をまとめて保存');
    box.innerHTML = '<div class="row between"><b>原本をまとめて保存</b><button class="btn" id="batch-close">閉じる</button></div>' +
      '<select id="batch-date" aria-label="撮影日"><option value="">全撮影日</option></select>' +
      '<div class="dialog-btns"><button class="btn" id="batch-all">全選択</button><button class="btn" id="batch-none">全解除</button></div>' +
      '<div id="batch-grid"></div><div role="status" id="batch-note"></div>' +
      '<button class="btn primary block" id="batch-share" disabled>準備中…</button>';
    document.body.appendChild(box);
    var date = $('batch-date'), grid = $('batch-grid'), note = $('batch-note'), share = $('batch-share');
    var close = $('batch-close'), all = $('batch-all'), none = $('batch-none');
    var generation = 0, files = [], batch = [], sending = false;
    dates.forEach(function (d) {
      date.add(new Option((d === today ? '今日 · ' : '') + d.slice(0,4) + '/' + d.slice(4,6) + '/' + d.slice(6), d));
    });
    date.value = dates.includes(today) ? today : '';
    function draw() {
      grid.innerHTML = photos.filter(function (p) { return !date.value || date.value === day(p); }).map(function (p) {
        return '<label><span' + bgStyle(p) + '></span><input type="checkbox" value="' + esc(p.photoId) + '">' +
          esc(day(p).slice(4,6) + '/' + day(p).slice(6) + ' ' + shortId(p.photoId)) + '</label>';
      }).join('');
      grid.scrollTop = 0;
      selectAll(!!date.value);
    }
    function selectAll(on) {
      grid.querySelectorAll('input').forEach(function (el) { el.checked = on; });
      prepareBatch();
    }
    // 共有ボタンのタップ時に同期的に share を呼べるよう、先頭の最大10枚だけ先読みする。
    async function prepareBatch(message) {
      var token = ++generation;
      var selected = Array.from(grid.querySelectorAll('input:checked'));
      files = [];
      batch = selected.slice(0, 10);
      share.disabled = true;
      share.textContent = batch.length ? '準備中…' : '写真を選択';
      note.textContent = message || '全セッションの端末内原本が対象です。撮影日を変えると選択が切り替わります。';
      if (!batch.length) return;
      try {
        var loaded = await Promise.all(batch.map(async function (el) {
          var blob = await store.getBlob(el.value);
          if (!blob) throw new Error();
          return new File([blob], el.value + '.jpg', {type:'image/jpeg'});
        }));
        if (token !== generation) return;
        if (!navigator.share || !navigator.canShare || !navigator.canShare({files:loaded})) {
          note.textContent = 'この組み合わせは共有できません。枚数を減らすか、一覧から1枚ずつ保存してください。';
          share.textContent = '共有できません';
          return;
        }
        files = loaded;
        note.textContent = (message || '') + '共有画面で「画像を保存」を選んでください。最大10枚ずつ共有します。';
        share.textContent = selected.length + '枚中 ' + files.length + '枚を共有';
        share.disabled = false;
      } catch (e) {
        if (token !== generation) return;
        note.textContent = '原本を読み込めません。選択を減らしてお試しください。';
        share.textContent = '準備できません';
      }
    }
    date.onchange = draw;
    grid.onchange = function () { prepareBatch(); };
    all.onclick = function () { selectAll(true); };
    none.onclick = function () { selectAll(false); };
    close.onclick = function () { box.close(); };
    box.oncancel = function (e) { if (sending) e.preventDefault(); };
    box.onclose = function () { generation++; files = []; box.remove(); };
    share.onclick = async function () {
      if (sending || !files.length) return;
      function lock(on) {
        sending = on;
        grid.inert = on;
        close.disabled = date.disabled = all.disabled = none.disabled = share.disabled = on;
      }
      lock(true);
      try {
        await navigator.share({files:files});
      } catch (e) {
        note.textContent = e && e.name === 'AbortError' ? '共有を中止しました。同じ選択で再試行できます。' : '共有できませんでした。枚数を減らして再試行してください。';
        return;
      } finally { lock(false); }
      batch.forEach(function (el) { el.checked = false; });
      prepareBatch(batch.length + '枚を共有しました。「写真」で保存を確認してください。');
    };
    draw();
    box.showModal();
  }

  function wire() {
    $('view-list').addEventListener('click', function (e) {
      if (e.target.closest('#batch-open')) openBatch();
    });
    $('view-list').addEventListener('click', function (e) {
      var button = e.target.closest('[data-original]');
      if (button) exportOriginal(button.dataset.original);
    });
    wireSetupDialog();
    document.querySelectorAll('#tabbar .tab').forEach(function (b) {
      b.addEventListener('click', function () { showTab(b.dataset.tab); });
    });
    $('btn-help').addEventListener('click', function () { showTab(currentTab === 'how' ? prevTab : 'how'); });
    $('pill').addEventListener('click', function () { showTab('status'); });

    document.body.addEventListener('click', function (e) {
      var t = e.target.closest('[data-go],[data-open],[data-back],[data-lstate],[data-setup-open],#btn-camera,#btn-library,#btn-end,#btn-resend,#btn-save-conn,#btn-import,#btn-copylink,#btn-reset-method,#admin-close');
      if (!t) return;
      if (t.hasAttribute('data-setup-open')) { $('setup-dialog').showModal(); return; }
      if (t.dataset.go) { showTab(t.dataset.go); return; }
      if (t.dataset.back) { showTab(prevTab); return; }
      if (t.dataset.open) { openLabeler(t.dataset.open); return; }
      if (t.dataset.lstate) { listStateFilter = t.dataset.lstate; renderList(); return; }
      switch (t.id) {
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

    document.body.addEventListener('change', function (e) {
      var t = e.target;
      if (t.id === 'list-filter') { listFilter = t.value; renderList(); }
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
    $('lb-undo').addEventListener('click', doUndo);
    $('lb-fit').addEventListener('click', function () { labeler && labeler.fit(); });
    $('lb-zoomin').addEventListener('click', function () { labeler && labeler.zoomBy(1.5); });
    $('lb-zoomout').addEventListener('click', function () { labeler && labeler.zoomBy(1 / 1.5); });
    $('lb-draw').addEventListener('click', function () { if (labeler) labeler.setDrawMode(!labeler.drawMode); });
    $('lb-tablet-count').addEventListener('input', function (e) {
      lb.dirty = true;
      if (e.target.validity.valid) e.target.removeAttribute('aria-invalid');
    });
    $('lb-privacy').addEventListener('change', function () {
      if (labeler) updateSaveHints(labeler.ordered());
    });
    $('lb-purpose').addEventListener('click', function (e) {
      var t = e.target.closest('[data-lbp]');
      if (!t || !lb.photo) return;
      if (lb.purpose !== t.dataset.lbp) lb.dirty = true;
      lb.purpose = t.dataset.lbp;
      renderPurpose();
      if (labeler) {
        var n = labeler.ordered().length;
        if (lb.purpose === '単体評価用' && n !== 1) toast('単体評価用は、枠がちょうど1つだけです（いま ' + n + ' 個）', 3600);
        renderPanel();
      }
    });
    $('lb-strip').addEventListener('click', function (e) {
      if (e.target.closest('#lb-copy-prev')) { applyPrevLabels(); return; }
      var btn = e.target.closest('[data-boxid]');
      if (!btn || !labeler) return;
      var id = parseInt(btn.dataset.boxid, 10);
      var b = labeler.getBox(id);
      if (!b) return;
      labeler.select(id);
      labeler.focusBox(b);
    });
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
        if (b[k] !== t.dataset.v) pushUndo();
        b[k] = t.dataset.v;
        lb.dirty = true;
        if (k === 'form') { settings.set({ lastForm: t.dataset.v }); labeler.defaults.form = t.dataset.v; }
        else { settings.set({ lastSide: t.dataset.v }); labeler.defaults.side = t.dataset.v; }
        renderPanel();
      }
    });
    if (window.visualViewport) {
      window.visualViewport.addEventListener('resize', fitSheetToViewport);
      window.visualViewport.addEventListener('scroll', fitSheetToViewport);
    }
    window.addEventListener('resize', function () { if (!$('sheet').hidden && lb.sheetBox) drawSheetZoom(lb.sheetBox); });
    $('sheet-q').addEventListener('input', function () { renderSheet($('sheet-q').value); });
    $('sheet-clear').addEventListener('click', function () {
      $('sheet-q').value = '';
      renderSheet('');
      $('sheet-q').focus();
    });
    $('sheet-tabs').addEventListener('click', function (e) {
      var b = e.target.closest('[data-sfilter]');
      if (!b) return;
      setSheetFilter(b.dataset.sfilter);
      renderSheet($('sheet-q').value);
    });
    $('sheet-close').addEventListener('click', function () {
      $('sheet').hidden = true;
      lb.sheetPick = null;
      var b = lb.sheetBox; lb.sheetBox = null;
      // 描いたばかりで名前を決めずに閉じた枠は、そのまま残す（未確認）
      if (b && labeler) { labeler.draw(); renderPanel(); }
    });
    initSheetDragClose();
    initZoomViewer();
    $('sheet-list').addEventListener('click', function (e) {
      if (e.target.closest('#sheet-more')) { renderSheet($('sheet-q').value, true); return; }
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
    PTP.on('photos', function () {
      onSync();
      if (currentTab !== 'capture' || lb.photo) return;
      // 送信の進捗ごとに撮影ボタンを作り直すとタップ途中で指の下から消える。
      document.querySelectorAll('#view-capture .t[data-open]').forEach(function (el) {
        var p = store.photo(el.dataset.open);
        if (!p) return;
        var badge = el.querySelector('.mini'), state = captureState(p);
        if (badge.dataset.state !== state) {
          badge.dataset.state = state;
          badge.textContent = state;
          el.setAttribute('aria-label', shortId(p.photoId) + '、' + state + (p.label ? '、' + p.label.objects.length + '枠' : ''));
        }
        if (!el.style.backgroundImage && p.thumb) el.style.backgroundImage = 'url("' + thumbUrl(p) + '")';
      });
    });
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
    // IndexedDB 初期化と薬剤一覧の取得・事前正規化を並列実行
    var drugsP = loadDrugs().catch(function (e) { toast('薬剤名一覧を読めません: ' + e.message, 5000); });
    try { await store.init(); } catch (e) {
      $('view-capture').innerHTML = '<div class="banner err"><b>この端末の保存領域（IndexedDB）を開けません。</b><br>プライベートブラウズを使っている場合は通常のタブで開いてください。<br>' + esc(e && e.message || e) + '</div>';
      return;
    }
    await drugsP;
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
