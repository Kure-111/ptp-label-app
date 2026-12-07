/**
 * 薬剤部撮影アプリ  GAS 側（API だけ。画面は GitHub Pages から配信する）
 *
 * - doPost に text/plain の JSON を受け取る（CORS の事前確認を避けるため）。
 *     {"action":"...", "pass":"合言葉", ...}
 * - 返り値は常に JSON。 {"ok":true, ...} または {"ok":false, "error":"auth|locked|bad_request|server", "message":"..."}
 * - 合言葉とルートフォルダ ID は Script Properties（コードには書かない）:
 *     PASSPHRASE     : 合言葉
 *     ROOT_FOLDER_ID : 保存先ルートフォルダ（PTP撮影データ）の ID。初期設定() で作れる
 *
 * アクション:
 *   ping                  合言葉と保存先の確認
 *   startSession          元写真/{用途}/ の下にセッションフォルダ（日付_Snn）を作る
 *   createUploadSession   方式B: 写真1枚専用の resumable 送り先 URL を発行（本体は iPhone から直接送る）
 *   uploadBase64          方式A: 写真を base64 のかけらで受け取り、Drive へ中継する
 *   saveLabel             正解 JSON を labels/ に作成または上書き
 *   saveSessionJson       session.json を作成または上書き
 *   verifyFile            到着確認（存在と大きさ）
 *   createCropUpload      方式B: 切り出し PNG の送り先を発行（薬剤別/{薬剤名}/{フル|断片}/{用途}/ に作る）
 *   uploadCropBase64      方式A: 切り出し PNG を base64 のかけらで中継
 *   verifyCrop            切り出しの到着確認（存在・大きさ・ファイルID）
 *   trashFiles            古い切り出しをゴミ箱へ（このアプリが作った 薬剤別/ 配下のファイルだけ）
 */

var VERSION = '1.2.0';
var ROOT_NAME = 'PTP撮影データ';
var DIR_PHOTOS = '元写真';       // 写真全体と正解（複数薬剤評価・再切り出し用）: 元写真/{用途}/{日付_Snn}/
var DIR_CROPS = '薬剤別';        // 枠ごとの切り出し: 薬剤別/{薬剤名}/{フル|断片}/{用途}/{写真ID}_{番号2桁}_{表|裏}.png
var CROP_MARK = 'ptp-capture-crop';   // アプリが作った切り出しの印（Drive の説明欄）。trashFiles はこの印があるものしか消さない
var FORMS = ['フル', '断片'];
var SIDES = ['表', '裏'];
var PURPOSES = ['複数評価', '単剤評価', '学習用', '未定'];
var LEGACY_PURPOSES = { '評価用': '複数評価' };   // 旧クライアントの用途名。受け取ったら新しい名前に読み替える（既存の 評価用 フォルダは消さない・動かさない）
var LEGACY_PURPOSE_DIRS = ['評価用'];             // 旧バージョンが作った元写真/ 配下の用途フォルダ（既存セッションの探索にだけ使う）
var FAIL_LIMIT = 20;          // 10 分間にこの回数を超えて失敗したら一時拒否
var FAIL_WINDOW_SEC = 600;
var TZ = 'Asia/Tokyo';

// ---------------------------------------------------------------- 入口

function doGet() {
  // 画面は配信しない。動作確認用の最小の応答だけ。
  return json_({ ok: true, app: 'ptp-capture-api', version: VERSION, note: 'POST の JSON API です。' });
}

function doPost(e) {
  try {
    var body = parseBody_(e);
    var action = String(body.action || '');
    var props = checkPass_(body.pass);   // 全アクション共通。合わなければ例外（何もしない）
    var handler = HANDLERS_[action];
    if (!handler) throw err_('bad_request', '未知のアクションです: ' + action);
    var result = handler(props, body);
    result.ok = true;
    return json_(result);
  } catch (ex) {
    if (ex && ex.apiCode) {
      return json_({ ok: false, error: ex.apiCode, message: ex.message });
    }
    return json_({ ok: false, error: 'server', message: String(ex && ex.message ? ex.message : ex) });
  }
}

var HANDLERS_ = {
  ping: ping_,
  startSession: startSession_,
  createUploadSession: createUploadSession_,
  uploadBase64: uploadBase64_,
  saveLabel: saveLabel_,
  saveSessionJson: saveSessionJson_,
  verifyFile: verifyFile_,
  createCropUpload: createCropUpload_,
  uploadCropBase64: uploadCropBase64_,
  verifyCrop: verifyCrop_,
  trashFiles: trashFiles_
};

function json_(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(ContentService.MimeType.JSON);
}

function err_(code, message) {
  var e = new Error(message);
  e.apiCode = code;
  return e;
}

function parseBody_(e) {
  if (!e || !e.postData || !e.postData.contents) throw err_('bad_request', '本文が空です。');
  try {
    var b = JSON.parse(e.postData.contents);
    if (!b || typeof b !== 'object') throw new Error('not object');
    return b;
  } catch (ex) {
    throw err_('bad_request', 'JSON として読めません。');
  }
}

// ---------------------------------------------------------------- 合言葉

function getProps_() {
  var p = PropertiesService.getScriptProperties();
  var pass = p.getProperty('PASSPHRASE');
  var root = p.getProperty('ROOT_FOLDER_ID');
  if (!pass) throw err_('server', 'Script Properties の PASSPHRASE が未設定です。');
  return { pass: pass, root: root };
}

function safeEqual_(a, b) {
  var la = a.length, lb = b.length;
  var diff = la ^ lb;
  var n = Math.max(la, lb);
  for (var i = 0; i < n; i++) {
    diff |= (a.charCodeAt(i % (la || 1)) || 0) ^ (b.charCodeAt(i % (lb || 1)) || 0);
  }
  return diff === 0;
}

function checkPass_(pass) {
  var cache = CacheService.getScriptCache();
  var n = parseInt(cache.get('failcount') || '0', 10);
  if (n > FAIL_LIMIT) {
    throw err_('locked', '合言葉の失敗が続いたため、しばらく受け付けません（10分ほど待ってください）。');
  }
  var props = getProps_();
  if (!safeEqual_(String(pass == null ? '' : pass), props.pass)) {
    cache.put('failcount', String(n + 1), FAIL_WINDOW_SEC);
    throw err_('auth', '合言葉が違います。');
  }
  return props;
}

// ---------------------------------------------------------------- 入力検査

/** 用途を検査して返す。旧名（評価用）は 複数評価 に読み替える */
function checkPurpose_(purpose) {
  purpose = String(purpose == null ? '' : purpose);
  if (Object.prototype.hasOwnProperty.call(LEGACY_PURPOSES, purpose)) purpose = LEGACY_PURPOSES[purpose];
  if (PURPOSES.indexOf(purpose) < 0) throw err_('bad_request', '用途が不正です。');
  return purpose;
}
function isLegacyPurpose_(purpose) {
  return Object.prototype.hasOwnProperty.call(LEGACY_PURPOSES, String(purpose == null ? '' : purpose));
}
function checkSessionId_(id) {
  if (!/^\d{8}_S\d{2,3}$/.test(String(id))) throw err_('bad_request', 'セッションIDが不正です。');
  return String(id);
}
function checkPhotoId_(id) {
  if (!/^\d{8}_\d{6}_[0-9a-z]{4}_\d{3,4}$/.test(String(id))) throw err_('bad_request', '写真IDが不正です。');
  return String(id);
}
function checkSize_(n) {
  n = Number(n);
  if (!(n > 0) || n > 200 * 1024 * 1024) throw err_('bad_request', '大きさが不正です。');
  return Math.floor(n);
}

// ---------------------------------------------------------------- フォルダ

function getRoot_(props) {
  if (!props.root) throw err_('server', 'ROOT_FOLDER_ID が未設定です。エディタで 初期設定 を実行してください。');
  try {
    return DriveApp.getFolderById(props.root);
  } catch (ex) {
    throw err_('server', 'ROOT_FOLDER_ID のフォルダを開けません。');
  }
}

function childFolder_(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

function ensureReadme_(root) {
  var text = readmeText_();
  var it = root.getFilesByName('README.txt');
  if (it.hasNext()) {
    var f = it.next();
    try { if (f.getBlob().getDataAsString() !== text) f.setContent(text); } catch (ex) { /* 読めなければそのまま */ }
    return;
  }
  root.createFile('README.txt', text, MimeType.PLAIN_TEXT);
}

function readmeText_() {
  return [
    'PTP撮影データ（薬剤部撮影アプリが作るフォルダ）',
    '',
    '構成:',
    '  薬剤別/{薬剤名}/{フル|断片}/{用途}/{写真ID}_{番号2桁}_{表|裏}.png',
    '      枠ごとの切り出し。撮影の場でアプリが元画像から切り出して送る（余白0・リサイズなし・PNG）。',
    '      薬剤名は一覧の表記そのまま（「/」などフォルダ名に使えない文字は全角に置換）。一覧に無い名前は「【一覧外】名前」。',
    '  元写真/{用途}/{撮影日_Snn}/ images, labels, png, session.json',
    '      写真全体と正解（複数薬剤の評価・単剤の評価・再切り出し用）。用途は 複数評価 / 単剤評価 / 学習用 / 未定。',
    '      （旧バージョンの 評価用 は 複数評価 と同じ意味。すでにある 評価用 フォルダはそのまま残してある）',
    '      単剤評価 は 1枚に1薬剤だけが写る写真（正解JSON の scene が「単剤」、物体は必ず1つ）。',
    '      images/  JPEG 原本（無加工。EXIF の向きは未適用のまま）',
    '      labels/  正解 JSON（写真IDと同名）。各物体に crop_file / crop_drive_id / crop_status がある',
    '      png/     PC の tools/convert_png.py が作る PNG（EXIF の向きを適用済み）',
    '      session.json  セッション情報（用途・撮影者・端末・開始時刻）',
    '正解 JSON の scene: 「単剤」（用途が単剤評価）または「複数」（それ以外）。',
    '',
    '正解 JSON の座標: JPEG の EXIF 向きを適用した後の画素座標 [x0,y0,x1,y1]（PIL の crop と同じ）。',
    'width / height も向き適用後。切り出しも同じ座標（余白0）。',
    'crop_status: sent（切り出しが届いた）/ pending / skipped_too_large（約1,600万画素超）/ skipped_no_original / skipped_error',
    '  → sent 以外は convert_png.py --fill-crops で PC が同じ場所に作る。',
    '用途は撮影時に決めた値で、後から変えない（評価集合を混ぜないため）。',
    '間違えて撮った場合は PC 側で手作業で移し、session.json に記録する。',
    '',
    '作成: 薬剤部撮影アプリ gas/Code.gs'
  ].join('\n');
}

/** 用途/セッションのフォルダ（images, labels）を返す。ID は 6 時間キャッシュ。 */
function sessionFolders_(props, purpose, sessionId, create) {
  purpose = checkPurpose_(purpose);
  checkSessionId_(sessionId);
  var cache = CacheService.getScriptCache();
  var key = 'sf:' + purpose + ':' + sessionId;
  var hit = cache.get(key);
  if (hit) {
    try {
      var o = JSON.parse(hit);
      return {
        dir: DriveApp.getFolderById(o.dir),
        images: DriveApp.getFolderById(o.images),
        labels: DriveApp.getFolderById(o.labels)
      };
    } catch (ex) { /* 作り直す */ }
  }
  var root = getRoot_(props);
  var photos = root.getFoldersByName(DIR_PHOTOS);
  if (!photos.hasNext()) throw err_('bad_request', 'セッションが見つかりません（元写真フォルダなし）。');
  var photosDir = photos.next();
  var sf = null;
  var pf = photosDir.getFoldersByName(purpose);
  if (pf.hasNext()) {
    var cand = pf.next().getFoldersByName(sessionId);
    if (cand.hasNext()) sf = cand;
  }
  // 複数評価 のセッションが、旧バージョンの 評価用 フォルダにある場合（改名前に始めたセッション）
  if (!sf && purpose === '複数評価') {
    for (var li = 0; li < LEGACY_PURPOSE_DIRS.length && !sf; li++) {
      var lf = photosDir.getFoldersByName(LEGACY_PURPOSE_DIRS[li]);
      if (!lf.hasNext()) continue;
      var cand2 = lf.next().getFoldersByName(sessionId);
      if (cand2.hasNext()) sf = cand2;
    }
  }
  if (!sf) throw err_('bad_request', 'セッションが見つかりません。');
  var dir = sf.next();
  var images = childFolder_(dir, 'images');
  var labels = childFolder_(dir, 'labels');
  cache.put(key, JSON.stringify({ dir: dir.getId(), images: images.getId(), labels: labels.getId() }), 21600);
  return { dir: dir, images: images, labels: labels };
}

// ---------------------------------------------------------------- ping

function ping_(props, body) {
  var rootOk = false, rootName = null;
  if (props.root) {
    try { var r = DriveApp.getFolderById(props.root); rootOk = true; rootName = r.getName(); } catch (ex) { rootOk = false; }
  }
  return { version: VERSION, rootConfigured: !!props.root, rootOk: rootOk, rootName: rootName, purposes: PURPOSES };
}

// ---------------------------------------------------------------- startSession

function startSession_(props, body) {
  var purpose = checkPurpose_(String(body.purpose || ''));
  var clientKey = String(body.clientKey || '');
  if (clientKey && !/^[0-9A-Za-z_\-]{6,64}$/.test(clientKey)) throw err_('bad_request', 'clientKey が不正です。');
  var sp = PropertiesService.getScriptProperties();

  // 同じ clientKey の再送は同じセッションを返す（通信が切れて再送しても重複しない）
  if (clientKey) {
    var known = sp.getProperty('ck_' + clientKey);
    if (known) {
      var parts = known.split('|');
      if (parts.length === 2) return { sessionId: parts[1], purpose: checkPurpose_(parts[0]), existing: true };
    }
  }

  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    var root = getRoot_(props);
    ensureReadme_(root);
    var photosDir = childFolder_(root, DIR_PHOTOS);
    var pFolder = childFolder_(photosDir, purpose);
    childFolder_(root, DIR_CROPS);
    var date = Utilities.formatDate(new Date(), TZ, 'yyyyMMdd');
    var maxN = 0;
    var re = new RegExp('^' + date + '_S(\\d+)$');
    var scan = [pFolder];
    if (purpose === '複数評価') {
      // 旧 評価用 フォルダの既存セッションと番号が重ならないようにする（旧セッションを 複数評価 として探索するため）
      LEGACY_PURPOSE_DIRS.forEach(function (d) {
        var lf = photosDir.getFoldersByName(d);
        if (lf.hasNext()) scan.push(lf.next());
      });
    }
    scan.forEach(function (folder) {
      var it = folder.getFolders();
      while (it.hasNext()) {
        var m = re.exec(it.next().getName());
        if (m) maxN = Math.max(maxN, parseInt(m[1], 10));
      }
    });
    var n = maxN + 1;
    var sessionId = date + '_S' + (n < 10 ? '0' + n : String(n));
    var dir = pFolder.createFolder(sessionId);
    dir.createFolder('images');
    dir.createFolder('labels');
    var info = {
      schema_version: 1,
      session_id: sessionId,
      purpose: purpose,
      photographer: String(body.photographer || '').slice(0, 20),
      device_id: String(body.deviceId || '').slice(0, 16),
      device: String(body.device || '').slice(0, 300),
      started_at: String(body.startedAt || '').slice(0, 40),
      server_created_at: Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm:ssXXX"),
      client_key: clientKey,
      app_version: String(body.appVersion || '').slice(0, 20)
    };
    dir.createFile('session.json', JSON.stringify(info, null, 2), MimeType.PLAIN_TEXT);
    if (clientKey) sp.setProperty('ck_' + clientKey, purpose + '|' + sessionId);
    return { sessionId: sessionId, purpose: purpose, existing: false };
  } finally {
    lock.releaseLock();
  }
}

// ---------------------------------------------------------------- 方式B: 送り先発行

function checkOrigin_(origin) {
  var o = String(origin || '');
  if (!/^https?:\/\/[A-Za-z0-9.\-:\[\]]+$/.test(o)) throw err_('bad_request', 'origin が不正です。');
  return o;
}

function findFiles_(folder, name) {
  var out = [];
  var it = folder.getFilesByName(name);
  while (it.hasNext()) out.push(it.next());
  return out;
}

/** 既に同じ大きさのファイルがあれば再送しない。違う大きさの同名はごみ箱へ。 */
function prepareImageName_(folder, name, size) {
  var files = findFiles_(folder, name);
  for (var i = 0; i < files.length; i++) {
    if (files[i].getSize() === size) return files[i];
  }
  for (var j = 0; j < files.length; j++) files[j].setTrashed(true);
  return null;
}

function openResumable_(folderId, name, size, mime, origin, description) {
  var url = 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,size';
  var headers = {
    'Authorization': 'Bearer ' + ScriptApp.getOAuthToken(),
    'X-Upload-Content-Type': mime,
    'X-Upload-Content-Length': String(size)
  };
  if (origin) headers['Origin'] = origin;
  var res = UrlFetchApp.fetch(url, {
    method: 'post',
    contentType: 'application/json; charset=UTF-8',
    headers: headers,
    payload: JSON.stringify(description ? { name: name, parents: [folderId], description: description } : { name: name, parents: [folderId] }),
    muteHttpExceptions: true
  });
  var code = res.getResponseCode();
  if (code !== 200) throw err_('server', '送り先の作成に失敗しました status=' + code + ' ' + String(res.getContentText()).slice(0, 200));
  var loc = null;
  var hs = res.getAllHeaders();
  for (var k in hs) if (String(k).toLowerCase() === 'location') loc = hs[k];
  if (!loc) throw err_('server', 'Location ヘッダがありません。');
  return String(Array.isArray(loc) ? loc[0] : loc);
}

function createUploadSession_(props, body) {
  var f = sessionFolders_(props, String(body.purpose), String(body.sessionId));
  var photoId = checkPhotoId_(body.photoId);
  var size = checkSize_(body.size);
  var origin = checkOrigin_(body.origin);
  var name = photoId + '.jpg';
  var existing = prepareImageName_(f.images, name, size);
  if (existing) return { alreadyUploaded: true, fileId: existing.getId() };
  var uri = openResumable_(f.images.getId(), name, size, 'image/jpeg', origin);
  return { uri: uri };
}

// ---------------------------------------------------------------- 方式A: GAS 経由

/**
 * body: photoId, purpose, sessionId, total, offset, data(base64)
 * offset=0 で送り先を作り、以降は同じ送り先へ続きを PUT する。
 * かけらは 256KiB の倍数（最後だけ例外）。応答: {received} 途中 / {done:true,size} 完了
 */
function uploadBase64_(props, body) {
  var f = sessionFolders_(props, String(body.purpose), String(body.sessionId));
  var photoId = checkPhotoId_(body.photoId);
  return relay_(body, {
    key: 'up:' + photoId, folder: f.images, name: photoId + '.jpg', mime: 'image/jpeg', description: null, replaceAlways: false
  });
}

/** 方式A の中継の共通部分（写真・切り出し）。ctx: {key, folder, name, mime, description, replaceAlways} */
function relay_(body, ctx) {
  var total = checkSize_(body.total);
  var offset = Math.floor(Number(body.offset));
  if (!(offset >= 0) || offset >= total) throw err_('bad_request', 'offset が不正です。');
  var cache = CacheService.getScriptCache();
  var uri;
  if (offset === 0) {
    if (ctx.replaceAlways) {
      trashSameName_(ctx.folder, ctx.name);               // 切り出しは、同じ名前が既にあれば作り直す
    } else {
      var existing = prepareImageName_(ctx.folder, ctx.name, total);
      if (existing) return { done: true, size: existing.getSize(), alreadyUploaded: true };
    }
    uri = openResumable_(ctx.folder.getId(), ctx.name, total, ctx.mime, null, ctx.description);
    cache.put(ctx.key, uri, 21600);
  } else {
    uri = cache.get(ctx.key);
    if (!uri) throw err_('session_lost', '送り先が失われました。最初から送り直してください。');
  }
  var bytes = Utilities.base64Decode(String(body.data || ''));
  if (!bytes.length) throw err_('bad_request', 'データが空です。');
  var end = offset + bytes.length;
  if (end > total) throw err_('bad_request', '大きさが合いません。');
  var res = UrlFetchApp.fetch(uri, {
    method: 'put',
    contentType: ctx.mime,
    payload: bytes,
    headers: { 'Content-Range': 'bytes ' + offset + '-' + (end - 1) + '/' + total },
    muteHttpExceptions: true,
    followRedirects: false
  });
  var code = res.getResponseCode();
  if (code === 308) {
    var received = 0;
    var hs = res.getAllHeaders();
    for (var k in hs) {
      if (String(k).toLowerCase() === 'range') {
        var m = /bytes=0-(\d+)/.exec(String(hs[k]));
        if (m) received = parseInt(m[1], 10) + 1;
      }
    }
    return { received: received };
  }
  if (code === 200 || code === 201) {
    cache.remove(ctx.key);
    return { done: true, size: total };
  }
  if (code === 404 || code === 410) throw err_('session_lost', '送り先が期限切れです。最初から送り直してください。');
  throw err_('server', '中継に失敗しました status=' + code + ' ' + String(res.getContentText()).slice(0, 200));
}

// ---------------------------------------------------------------- 正解・セッション

function writeText_(folder, name, text) {
  var files = findFiles_(folder, name);
  if (files.length) {
    files[0].setContent(text);          // 上書き（ドライブの版履歴に旧版が残る）
    for (var i = 1; i < files.length; i++) files[i].setTrashed(true);
    return files[0];
  }
  return folder.createFile(name, text, MimeType.PLAIN_TEXT);
}

function utf8Len_(text) {
  return Utilities.newBlob(text).getBytes().length;
}

function saveLabel_(props, body) {
  var f = sessionFolders_(props, String(body.purpose), String(body.sessionId));
  var photoId = checkPhotoId_(body.photoId);
  var text = String(body.json || '');
  if (text.length > 2000000) throw err_('bad_request', 'JSON が大きすぎます。');
  var obj;
  try { obj = JSON.parse(text); } catch (ex) { throw err_('bad_request', 'JSON として読めません。'); }
  if (!obj || obj.photo_id !== photoId) throw err_('bad_request', 'photo_id が一致しません。');
  if (isLegacyPurpose_(body.purpose) || isLegacyPurpose_(obj.purpose)) {
    // 旧クライアント: 用途名を読み替え、切り出しのパスも 複数評価 に直し、scene を補う
    obj.purpose = checkPurpose_(obj.purpose);
    if (!obj.scene) obj.scene = '複数';
    (obj.objects || []).forEach(function (o) {
      if (o && typeof o.crop_file === 'string') o.crop_file = o.crop_file.replace(/^(薬剤別\/.+\/(?:フル|断片)\/)評価用\//, '$1複数評価/');
    });
    text = JSON.stringify(obj, null, 2);
  }
  var file = writeText_(f.labels, photoId + '.json', text);
  return { size: utf8Len_(text), fileId: file.getId() };
}

function saveSessionJson_(props, body) {
  var f = sessionFolders_(props, String(body.purpose), String(body.sessionId));
  var text = String(body.json || '');
  var obj;
  try { obj = JSON.parse(text); } catch (ex) { throw err_('bad_request', 'JSON として読めません。'); }
  if (!obj || obj.session_id !== body.sessionId || checkPurpose_(obj.purpose) !== checkPurpose_(body.purpose)) {
    throw err_('bad_request', 'session_id / purpose が一致しません。');
  }
  if (isLegacyPurpose_(obj.purpose)) {
    obj.purpose = checkPurpose_(obj.purpose);
    text = JSON.stringify(obj, null, 2);
  }
  writeText_(f.dir, 'session.json', text);
  return { size: utf8Len_(text) };
}

// ---------------------------------------------------------------- 切り出し（薬剤別/）

/** 薬剤別フォルダの名前。app/js/util.js の cropDirName と同じ規則（tools/tests/crop_name_cases.json で一致を確認） */
function cropDirName_(name, source) {
  var FW = { '/': '／', '\\': '＼', ':': '：', '*': '＊', '?': '？', '"': '＂', '<': '＜', '>': '＞', '|': '｜' };
  var n = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f]/g, '');
  n = n.replace(/[\\\/:*?"<>|]/g, function (c) { return FW[c]; });
  n = n.replace(/^[ \u3000]+|[ \u3000]+$/g, '');
  n = Array.from(n).slice(0, 100).join('');
  n = n.replace(/^[ \u3000]+|[ \u3000]+$/g, '');
  n = n.replace(/^\.+/, function (m) { return new Array(m.length + 1).join('．'); });
  n = n.replace(/\.+$/, function (m) { return new Array(m.length + 1).join('．'); });
  if (!n) n = '名称なし';
  return source === 'free' ? '【一覧外】' + n : n;
}

function pad2_(n) { return n < 10 ? '0' + n : String(n); }

/** 薬剤別/ の入口フォルダ。create=false なら無ければ null */
function cropsRoot_(props, create) {
  var root = getRoot_(props);
  var it = root.getFoldersByName(DIR_CROPS);
  if (it.hasNext()) return it.next();
  return create ? root.createFolder(DIR_CROPS) : null;
}

/** 薬剤別/{薬剤名}/{形}/{用途}/ を、無ければ作って返す。作成は LockService で排他、ID は 6 時間キャッシュ */
function cropFolder_(props, dirName, form, purpose) {
  var cache = CacheService.getScriptCache();
  var key = 'cf:' + dirName + '/' + form + '/' + purpose;
  function fromCache() {
    var id = cache.get(key);
    if (!id) return null;
    try {
      var f = DriveApp.getFolderById(id);
      if (f.isTrashed()) return null;
      return f;
    } catch (ex) { return null; }
  }
  var hit = fromCache();
  if (hit) return hit;
  var lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    hit = fromCache();
    if (hit) return hit;
    var f1 = childFolder_(cropsRoot_(props, true), dirName);
    var f2 = childFolder_(f1, form);
    var f3 = childFolder_(f2, purpose);
    cache.put(key, f3.getId(), 21600);
    return f3;
  } finally {
    lock.releaseLock();
  }
}

/** 切り出し1つぶんの送り先（フォルダ・ファイル名・ルートからの相対パス）を、リクエストから決める */
function cropTarget_(props, body) {
  var purpose = checkPurpose_(String(body.purpose || ''));
  var photoId = checkPhotoId_(body.photoId);
  var index = Math.floor(Number(body.index));
  if (!(index >= 1 && index <= 999)) throw err_('bad_request', '物体番号が不正です。');
  var form = String(body.form || '');
  if (FORMS.indexOf(form) < 0) throw err_('bad_request', 'フル/断片が不正です。');
  var side = String(body.side || '');
  if (SIDES.indexOf(side) < 0) throw err_('bad_request', '表/裏が不正です。');
  var source = String(body.nameSource || '');
  if (source !== 'catalog' && source !== 'free') throw err_('bad_request', 'nameSource が不正です。');
  var drug = String(body.drugName == null ? '' : body.drugName);
  if (!drug.trim() || drug.length > 300) throw err_('bad_request', '薬剤名が不正です。');
  var dirName = cropDirName_(drug, source);
  var folder = cropFolder_(props, dirName, form, purpose);
  var name = photoId + '_' + pad2_(index) + '_' + side + '.png';
  return { folder: folder, name: name, rel: DIR_CROPS + '/' + dirName + '/' + form + '/' + purpose + '/' + name, photoId: photoId, index: index };
}

function trashSameName_(folder, name) {
  var files = findFiles_(folder, name);
  for (var i = 0; i < files.length; i++) files[i].setTrashed(true);
}

function createCropUpload_(props, body) {
  var t = cropTarget_(props, body);
  var size = checkSize_(body.size);
  var origin = checkOrigin_(body.origin);
  trashSameName_(t.folder, t.name);                      // 作り直し（同じ名前の古いものは残さない）
  var uri = openResumable_(t.folder.getId(), t.name, size, 'image/png', origin, CROP_MARK);
  return { uri: uri, cropFile: t.rel };
}

function uploadCropBase64_(props, body) {
  var t = cropTarget_(props, body);
  return relay_(body, {
    key: 'upc:' + t.photoId + ':' + t.index, folder: t.folder, name: t.name, mime: 'image/png', description: CROP_MARK, replaceAlways: true
  });
}

function verifyCrop_(props, body) {
  var t = cropTarget_(props, body);
  var files = findFiles_(t.folder, t.name);
  if (!files.length) return { exists: false, size: 0, count: 0, cropFile: t.rel };
  var best = files[0];
  for (var i = 1; i < files.length; i++) {
    if (files[i].getLastUpdated() > best.getLastUpdated()) best = files[i];
  }
  return { exists: true, size: best.getSize(), count: files.length, fileId: best.getId(), cropFile: t.rel };
}

/** file が folderId の配下にあるか（親をたどる。深さ上限つき） */
function isUnder_(file, folderId) {
  var level = [file];
  for (var depth = 0; depth < 6; depth++) {
    var next = [];
    for (var i = 0; i < level.length; i++) {
      var it = level[i].getParents();
      while (it.hasNext()) {
        var p = it.next();
        if (p.getId() === folderId) return true;
        next.push(p);
      }
    }
    if (!next.length) return false;
    level = next;
  }
  return false;
}

/**
 * 古い切り出しをゴミ箱へ。任意のファイルIDは消せない: 「このアプリが作った印（説明欄）があり、薬剤別/ の配下にある」ものだけ。
 * 応答: {trashed:[id...], rejected:[id...]}（rejected = 存在しない・対象外。アプリはこれらを再送しない）
 */
function trashFiles_(props, body) {
  var ids = body.ids;
  if (!Array.isArray(ids) || ids.length > 100) throw err_('bad_request', 'ids は100個までの配列にしてください。');
  var croot = cropsRoot_(props, false);
  var trashed = [], rejected = [];
  ids.forEach(function (raw) {
    var id = String(raw);
    if (!/^[A-Za-z0-9_\-]{3,100}$/.test(id) || !croot) { rejected.push(id); return; }
    var f;
    try { f = DriveApp.getFileById(id); } catch (ex) { rejected.push(id); return; }
    var mark = '';
    try { mark = f.getDescription() || ''; } catch (ex2) { mark = ''; }
    if (mark !== CROP_MARK || !isUnder_(f, croot.getId())) { rejected.push(id); return; }
    f.setTrashed(true);
    trashed.push(id);
  });
  return { trashed: trashed, rejected: rejected };
}

// ---------------------------------------------------------------- 到着確認

function verifyFile_(props, body) {
  var f = sessionFolders_(props, String(body.purpose), String(body.sessionId));
  var photoId = checkPhotoId_(body.photoId);
  var kind = String(body.kind);
  var folder, name;
  if (kind === 'image') { folder = f.images; name = photoId + '.jpg'; }
  else if (kind === 'label') { folder = f.labels; name = photoId + '.json'; }
  else throw err_('bad_request', 'kind が不正です。');
  var files = findFiles_(folder, name);
  if (!files.length) return { exists: false, size: 0, count: 0 };
  // 最後に更新されたものを見る
  var best = files[0];
  for (var i = 1; i < files.length; i++) {
    if (files[i].getLastUpdated() > best.getLastUpdated()) best = files[i];
  }
  return { exists: true, size: best.getSize(), count: files.length, fileId: best.getId() };
}

// ---------------------------------------------------------------- 初期設定（エディタから手動実行）

/**
 * 初回に1度だけ、Apps Script エディタで実行する。
 * 保存先ルートフォルダ（PTP撮影データ）を自分のドライブに作り、ID を Script Properties に保存する。
 * 合言葉（PASSPHRASE）は Script Properties に手で入れる（コードには書かない）。
 */
function 初期設定() {
  var sp = PropertiesService.getScriptProperties();
  var id = sp.getProperty('ROOT_FOLDER_ID');
  var root = null;
  if (id) {
    try { root = DriveApp.getFolderById(id); } catch (ex) { root = null; }
  }
  if (!root) {
    root = DriveApp.createFolder(ROOT_NAME);
    sp.setProperty('ROOT_FOLDER_ID', root.getId());
  }
  ensureReadme_(root);
  var photos = childFolder_(root, DIR_PHOTOS);
  PURPOSES.forEach(function (p) { childFolder_(photos, p); });
  childFolder_(root, DIR_CROPS);
  var hasPass = !!sp.getProperty('PASSPHRASE');
  Logger.log('保存先フォルダ: ' + root.getName() + '（' + root.getUrl() + '）');
  Logger.log(hasPass ? 'PASSPHRASE は設定済みです。' : '【要対応】Script Properties に PASSPHRASE（合言葉）を追加してください。');
}
