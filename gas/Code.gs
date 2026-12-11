/**
 * 薬剤部撮影アプリ  GAS 側（API だけ。画面は GitHub Pages から配信する）  v1.6.0
 *
 * - doPost に text/plain の JSON を受け取る（CORS の事前確認を避けるため）。
 *     {"action":"...", "pass":"合言葉", "appVersion":"1.7.0", ...}
 * - 返り値は常に JSON。 {"ok":true, ...} または {"ok":false, "error":"auth|locked|app_outdated|bad_request|server", "message":"..."}
 * - 合言葉とルートフォルダ ID は Script Properties（コードには書かない）:
 *     PASSPHRASE     : 合言葉
 *     ROOT_FOLDER_ID : 保存先ルートフォルダ（PTP撮影データ）の ID。初期設定() で作れる
 *
 * 保存先の構造（設計書 §18）。用途は 学習用 / 複数評価用 / 単体評価用 の3つだけ:
 *   PTP撮影データ/学習用/元画像/{写真ID}.jpg
 *   PTP撮影データ/学習用/切り出し/{薬剤名}_{表|裏}_{通し番号3桁}.png      ← 枠ごとの切り出し（学習用だけ）
 *   PTP撮影データ/学習用/labels.json
 *   PTP撮影データ/複数評価用/元画像/{写真ID}.jpg , labels.json              ← 切り出しは作らない
 *   PTP撮影データ/複数評価用/枠つき/{写真ID}.jpg                              ← 枠・番号・薬剤名を描き込んだ確認用の画像（複数評価用だけ。設計書 §20）
 *   PTP撮影データ/単体評価用/元画像/{薬剤名}_{表|裏}_{錠剤数}錠_{通し番号3桁}.jpg , labels.json
 *
 * アクション:
 *   ping                  合言葉と保存先の確認
 *   createUploadSession   方式B: 写真1枚専用の resumable 送り先 URL を発行（本体は iPhone から直接送る）
 *   uploadBase64          方式A: 写真を base64 のかけらで受け取り、Drive へ中継する
 *   saveLabel             1枚ぶんの正解を 用途/labels.json に追加または置き換え（単体評価用は元画像を 薬剤名_面_番号 に改名）
 *   verifyFile            到着確認（写真: 存在と大きさ／正解: labels.json に載っているか）
 *   createCropUpload      方式B: 切り出し PNG の送り先を発行（学習用/切り出し/。通し番号はここで振る）
 *   uploadCropBase64      方式A: 切り出し PNG を base64 のかけらで中継
 *   verifyCrop            切り出しの到着確認（存在・大きさ・ファイルID）
 *   movePhoto             用途を直した写真を、古い用途から外す（写真を新しい用途の元画像へ移し、古い正解と切り出し・枠つきを消す）。新しい用途の正解は、このあと saveLabel で入れる
 *   createAnnotUpload     方式B: 枠つき画像（複数評価用/枠つき/{写真ID}.jpg）の送り先を発行（同じ名前が既にあれば、古いほうはゴミ箱へ）
 *   uploadAnnotBase64     方式A: 枠つき画像を base64 のかけらで中継
 *   verifyAnnot           枠つき画像の到着確認（存在・大きさ・ファイルID）
 *   finishAnnot           届いた枠つき画像を labels.json のその写真の件に記録（annot_file・annot_drive_id・annot_labeled_at・annot_status）
 *   listLabels            用途の labels.json の要約（読むだけ。後から枠つきを作る道具が、写真IDと正解の対応を確かめるのに使う）
 *   trashFiles            古い切り出しをゴミ箱へ（このアプリが作った 学習用/切り出し/ 配下のファイルだけ）
 *
 * エディタから手動で実行する関数: 初期設定 / 移行の下見 / 旧構造から移行
 */

var VERSION = '1.6.0';
var MIN_APP_VERSION = '1.8.0';
var ROOT_NAME = 'PTP撮影データ';
var DIR_IMAGES = '元画像';
var DIR_CROPS = '切り出し';        // 学習用だけにある
var DIR_ANNOT = '枠つき';          // 複数評価用だけにある（枠つき画像）
var LABELS_NAME = 'labels.json';
var CROP_MARK = 'ptp-capture-crop';   // アプリが作った切り出しの印（Drive の説明欄）。trashFiles はこの印があるものしか消さない
var ANNOT_MARK = 'ptp-capture-annot'; // アプリが作った枠つき画像の印（Drive の説明欄）。movePhoto はこの印があるものしか消さない
var SIDES = ['表', '裏'];
var FORMS = ['フル', '断片'];
var PURPOSES = ['学習用', '複数評価用', '単体評価用'];
var PURPOSE_LEARN = '学習用';
var PURPOSE_SINGLE = '単体評価用';
var PURPOSE_MULTI = '複数評価用';
var FAIL_LIMIT = 20;          // 10 分間にこの回数を超えて失敗したら一時拒否
var FAIL_WINDOW_SEC = 600;
var TZ = 'Asia/Tokyo';
var LABELS_SCHEMA = 2;

// 旧構造（v1.2.0 まで）の名前。移行にだけ使う
var OLD_DIR_PHOTOS = '元写真';
var OLD_DIR_CROPS = '薬剤別';
var LEGACY_PURPOSE_FOLDERS = { '複数評価用': '複数評価', '単体評価用': '単剤評価' };
var OLD_PURPOSE_TARGET = { '未定': '複数評価用', '複数評価': '複数評価用', '単剤評価': '単体評価用', '評価用': '複数評価用', '複数評価用': '複数評価用', '単体評価用': '単体評価用', '学習用': '学習用' };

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
    checkApp_(body);                     // 古いアプリは、分かる言葉で更新を促して止める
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
  createUploadSession: createUploadSession_,
  uploadBase64: uploadBase64_,
  saveLabel: saveLabel_,
  verifyFile: verifyFile_,
  createCropUpload: createCropUpload_,
  uploadCropBase64: uploadCropBase64_,
  verifyCrop: verifyCrop_,
  trashFiles: trashFiles_,
  movePhoto: movePhoto_,
  createAnnotUpload: createAnnotUpload_,
  uploadAnnotBase64: uploadAnnotBase64_,
  verifyAnnot: verifyAnnot_,
  finishAnnot: finishAnnot_,
  listLabels: listLabels_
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

// ---------------------------------------------------------------- 合言葉・アプリの版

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

/** アプリの版が MIN_APP_VERSION 以上か（x.y.z の数の比較）。appVersion が無い・読めない = 古いアプリ（1.4.x 以前は付けない／1.4 系の値） */
function versionAtLeast_(v, min) {
  var a = /^(\d+)\.(\d+)\.(\d+)/.exec(String(v || ''));
  var b = /^(\d+)\.(\d+)\.(\d+)/.exec(String(min));
  if (!a) return false;
  for (var i = 1; i <= 3; i++) {
    var x = parseInt(a[i], 10), y = parseInt(b[i], 10);
    if (x !== y) return x > y;
  }
  return true;
}

function checkApp_(body) {
  if (!versionAtLeast_(body.appVersion, MIN_APP_VERSION)) {
    throw err_('app_outdated', 'アプリが古いため、このサーバー（保存先の構造が新しくなりました）では使えません。' +
      'アプリを更新してください（ホーム画面のアプリを完全に閉じて開き直す。それでも変わらないときは Safari で撮影アプリのページを開いて再読み込みし、ホーム画面に追加し直す）。' +
      '更新するまで、端末内の写真は消えずに残ります。');
  }
}

// ---------------------------------------------------------------- 入力検査

function checkPurpose_(purpose) {
  purpose = String(purpose == null ? '' : purpose);
  if (purpose === '評価用' || purpose === LEGACY_PURPOSE_FOLDERS[PURPOSE_MULTI]) purpose = PURPOSE_MULTI;
  if (purpose === LEGACY_PURPOSE_FOLDERS[PURPOSE_SINGLE]) purpose = PURPOSE_SINGLE;
  if (PURPOSES.indexOf(purpose) < 0) throw err_('bad_request', '用途が不正です（学習用・複数評価用・単体評価用のどれか）。');
  return purpose;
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
function checkOrigin_(origin) {
  var o = String(origin || '');
  if (!/^https?:\/\/[A-Za-z0-9.\-:\[\]]+$/.test(o)) throw err_('bad_request', 'origin が不正です。');
  return o;
}

// ---------------------------------------------------------------- 排他（LockService）

var lockDepth_ = 0;
/** 台帳（labels.json）・通し番号・フォルダ作成を直列化する。この実行の中での入れ子は、そのまま通す */
function withLock_(fn) {
  if (lockDepth_ > 0) return fn();
  var lock = LockService.getScriptLock();
  lock.waitLock(30000);
  lockDepth_++;
  try {
    return fn();
  } finally {
    lockDepth_--;
    lock.releaseLock();
  }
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

function findFiles_(folder, name) {
  var out = [];
  var it = folder.getFilesByName(name);
  while (it.hasNext()) {
    var f = it.next();
    if (f.isTrashed && f.isTrashed()) continue;
    out.push(f);
  }
  return out;
}

function ensureReadme_(root) {
  var text = readmeText_();
  var files = findFiles_(root, 'README.txt');
  if (files.length) {
    try { if (files[0].getBlob().getDataAsString() !== text) files[0].setContent(text); } catch (ex) { /* 読めなければそのまま */ }
    return;
  }
  root.createFile('README.txt', text, MimeType.PLAIN_TEXT);
}

function readmeText_() {
  return [
    'PTP撮影データ（薬剤部撮影アプリが作るフォルダ）',
    '',
    '用途は 学習用 / 複数評価用 / 単体評価用 の3つ。写真を保存するときに選ぶ。',
    '',
    '構成:',
    '  学習用/元画像/{写真ID}.jpg                          撮ったままの写真（無加工 JPEG。EXIF の向きは未適用）',
    '  学習用/切り出し/{薬剤名}_{表|裏}_{通し番号3桁}.png    枠ごとの切り出し（アプリが撮影の場で作って送る。余白0・リサイズなし・PNG）',
    '  学習用/labels.json                                  学習用の全写真の正解（1ファイル）',
    '  複数評価用/元画像/{写真ID}.jpg , 複数評価用/labels.json   複数薬剤の評価用。切り出しは作らない',
    '  複数評価用/枠つき/{写真ID}.jpg                          枠・番号・薬剤名・表/裏・フル/断片を描き込んだ確認用の画像（長辺2000px。元画像と labels.json は変えない。学習には使わない）',
    '  単体評価用/元画像/{薬剤名}_{表|裏}_{錠剤数}錠_{通し番号3桁}.jpg , 単体評価用/labels.json   1枚に1薬剤だけの評価用。切り出しは作らない',
    '',
    '薬剤名は一覧の表記そのまま（「/」などファイル名に使えない文字は全角に置換）。一覧に無い名前は「【一覧外】名前」。',
    '通し番号は同じファイル名の基部ごとに 001 から（単体評価用は錠剤数も含む）。',
    'フル/断片 はフォルダにもファイル名にも入れず、labels.json の各物体の form に記録する。',
    '',
    'labels.json: {schema_version, purpose, updated_at, photo_count, photos:[写真ごとのエントリ]}',
    '  エントリ: photo_id, image（ルートからの相対パス）, width, height, coord_space, captured_at, labeled_at, session_id, session_started_at,',
    '            device_id, device, scene（単剤/複数）, objects:[{index, name, name_source, catalog_priority, bbox_xyxy, form, side, box_source,',
    '            confidence, crop_file/crop_drive_id/crop_status（学習用だけ）, note}], drive:{image_id, json_size, saved_at}',
    '  同じ写真IDを保存し直すと、そのエントリを置き換える。',
    '座標: JPEG の EXIF 向きを適用した後の画素座標 [x0,y0,x1,y1]（PIL の crop と同じ）。width / height も向き適用後。',
    'crop_status: sent（切り出しが届いた）/ pending / skipped_too_large（約1,600万画素超）/ skipped_no_original / skipped_error',
    '  → sent 以外は convert_png.py --fill-crops で PC が作る。',
    '間違えて撮った場合は PC 側で手作業で移す。',
    '',
    '作成: 薬剤部撮影アプリ gas/Code.gs'
  ].join('\n');
}

function purposePath_(purpose) { return purpose; }
function imagePath_(purpose, name) { return purpose + '/' + DIR_IMAGES + '/' + name; }
function cropPath_(name) { return PURPOSE_LEARN + '/' + DIR_CROPS + '/' + name; }

/** 用途のフォルダ（元画像、学習用は切り出し、複数評価用は枠つきも）。無ければ作る。ID は 6 時間キャッシュ */
function currentPurposeFolder_(root, purpose) {
  var oldName = LEGACY_PURPOSE_FOLDERS[purpose];
  var current = root.getFoldersByName(purpose);
  var old = oldName && root.getFoldersByName(oldName);
  if (!old || !old.hasNext()) return current.hasNext() ? current.next() : root.createFolder(purpose);
  if (current.hasNext()) throw err_('server', '新旧の用途フォルダが両方あります。統合するフォルダを確認してください。');
  var dir = old.next();
  if (old.hasNext()) throw err_('server', '旧用途フォルダが複数あります。移行するフォルダを確認してください。');
  var labels = findFiles_(dir, LABELS_NAME);
  if (labels.length > 1) throw err_('server', '旧用途フォルダに labels.json が複数あります。');
  if (labels.length) {
    var data = readLabels_(labels[0], purpose);
    data.photos.forEach(function (entry) {
      entry.purpose = purpose;
      ['image', 'annot_file'].forEach(function (key) {
        var path = entry[key];
        if (typeof path === 'string' && path.indexOf(oldName + '/') === 0) entry[key] = purpose + path.slice(oldName.length);
      });
    });
    writeLabels_(labels[0], data, purpose);
  }
  dir.setName(purpose);
  return dir;
}

function purposeDirs_(props, purpose) {
  purpose = checkPurpose_(purpose);
  var cache = CacheService.getScriptCache();
  var key = 'pd3:' + purpose;
  var hit = cache.get(key);
  if (hit) {
    try {
      var o = JSON.parse(hit);
      var r = {
        dir: DriveApp.getFolderById(o.dir), images: DriveApp.getFolderById(o.images),
        crops: o.crops ? DriveApp.getFolderById(o.crops) : null, annot: o.annot ? DriveApp.getFolderById(o.annot) : null
      };
      if (!(r.dir.isTrashed && r.dir.isTrashed()) && !(r.images.isTrashed && r.images.isTrashed()) &&
          !(r.crops && r.crops.isTrashed && r.crops.isTrashed()) && !(r.annot && r.annot.isTrashed && r.annot.isTrashed())) return r;
    } catch (ex) { /* 作り直す */ }
  }
  return withLock_(function () {
    var root = getRoot_(props);
    var dir = currentPurposeFolder_(root, purpose);
    var images = childFolder_(dir, DIR_IMAGES);
    var crops = purpose === PURPOSE_LEARN ? childFolder_(dir, DIR_CROPS) : null;
    var annot = purpose === PURPOSE_MULTI ? childFolder_(dir, DIR_ANNOT) : null;
    cache.put(key, JSON.stringify({ dir: dir.getId(), images: images.getId(), crops: crops ? crops.getId() : null, annot: annot ? annot.getId() : null }), 21600);
    return { dir: dir, images: images, crops: crops, annot: annot };
  });
}

// ---------------------------------------------------------------- ping

function ping_(props, body) {
  var rootOk = false, rootName = null;
  if (props.root) {
    try { var r = DriveApp.getFolderById(props.root); rootOk = true; rootName = r.getName(); } catch (ex) { rootOk = false; }
  }
  return { version: VERSION, minAppVersion: MIN_APP_VERSION, rootConfigured: !!props.root, rootOk: rootOk, rootName: rootName, purposes: PURPOSES };
}

// ---------------------------------------------------------------- 薬剤名 → ファイル名

/** 薬剤名の、ファイル名に使える形。app/js/util.js の cropDirName と同じ規則（tools/tests/crop_name_cases.json で一致を確認） */
function cropDirName_(name, source) {
  var FW = { '/': '／', '\\': '＼', ':': '：', '*': '＊', '?': '？', '"': '＂', '<': '＜', '>': '＞', '|': '｜' };
  var n = String(name == null ? '' : name).replace(/[\u0000-\u001f\u007f]/g, '');
  n = n.replace(/[\\\/:*?"<>|]/g, function (c) { return FW[c]; });
  n = n.replace(/^[ 　]+|[ 　]+$/g, '');
  n = Array.from(n).slice(0, 100).join('');
  n = n.replace(/^[ 　]+|[ 　]+$/g, '');
  n = n.replace(/^\.+/, function (m) { return new Array(m.length + 1).join('．'); });
  n = n.replace(/\.+$/, function (m) { return new Array(m.length + 1).join('．'); });
  if (!n) n = '名称なし';
  return source === 'free' ? '【一覧外】' + n : n;
}

function pad3_(n) { return n < 10 ? '00' + n : n < 100 ? '0' + n : String(n); }

/** ファイル名の頭（通し番号の前）: {薬剤名}_{表|裏} */
function baseName_(drug, source, side) {
  drug = String(drug == null ? '' : drug);
  if (!drug.trim() || drug.length > 300) throw err_('bad_request', '薬剤名が不正です。');
  if (source !== 'catalog' && source !== 'free') throw err_('bad_request', 'nameSource が不正です。');
  if (SIDES.indexOf(String(side)) < 0) throw err_('bad_request', '表/裏が不正です。');
  return cropDirName_(drug, source) + '_' + side;
}

/**
 * 通し番号を振って、まだ無い名前を返す。同じ薬剤名・同じ面の中で 001 から。LockService の中で行う。
 * 採番表はその用途の labels.json の `numbering`（{ "<薬剤名>_<面>": 最後に振った番号 }）に持つ（Script Properties は使わない）。
 * 表の番号の次から数え、フォルダに同じ名前が既にあれば飛ばす（表が失われても重複しない）。
 * 切り出し（.png）は 学習用/切り出し、単体評価用の元画像（.jpg）は 単体評価用/元画像 の中で数える。
 */
function assignName_(pd, purpose, base, ext) {
  var folder = (ext === '.png') ? pd.crops : pd.images;
  return withLock_(function () {
    var lf = labelsFile_(pd, purpose);
    var obj = readLabels_(lf, purpose);
    if (!obj.numbering || typeof obj.numbering !== 'object') obj.numbering = {};
    var n = parseInt(obj.numbering[base] || '0', 10) || 0;
    var name;
    var guard = 0;
    do {
      n++;
      name = base + '_' + pad3_(n) + ext;
    } while (findFiles_(folder, name).length && ++guard < 100000);
    obj.numbering[base] = n;
    writeLabels_(lf, obj, purpose);
    return name;
  });
}

/** 「{base}_{3桁以上}{ext}」の形か */
function matchesBase_(name, base, ext) {
  var prefix = base + '_';
  if (String(name).indexOf(prefix) !== 0) return false;
  var rest = String(name).slice(prefix.length);
  return rest.length > ext.length && rest.slice(-ext.length) === ext && /^\d{3,}$/.test(rest.slice(0, rest.length - ext.length));
}

// ---------------------------------------------------------------- 台帳（用途/labels.json）

function labelsFile_(pd, purpose) {
  var files = findFiles_(pd.dir, LABELS_NAME);
  if (files.length) return files[0];
  return withLock_(function () {          // 同時に2つ作らない
    var again = findFiles_(pd.dir, LABELS_NAME);
    if (again.length) return again[0];
    return pd.dir.createFile(LABELS_NAME, JSON.stringify({ schema_version: LABELS_SCHEMA, purpose: purpose, updated_at: nowIso_(), photo_count: 0, photos: [] }, null, 2), MimeType.PLAIN_TEXT);
  });
}

function nowIso_() { return Utilities.formatDate(new Date(), TZ, "yyyy-MM-dd'T'HH:mm:ssXXX"); }

/** labels.json を読む。壊れていたら上書きしないよう、例外で止める */
function readLabels_(file, purpose) {
  var text = file.getBlob().getDataAsString();
  var obj;
  try { obj = JSON.parse(text); } catch (ex) { throw err_('server', purpose + '/labels.json を JSON として読めません。上書きを避けるため止めました（研究者が確認してください）。'); }
  if (!obj || typeof obj !== 'object' || !Array.isArray(obj.photos)) throw err_('server', purpose + '/labels.json の形が違います。上書きを避けるため止めました。');
  return obj;
}

function writeLabels_(file, obj, purpose) {
  obj.schema_version = LABELS_SCHEMA;
  obj.purpose = purpose;
  obj.updated_at = nowIso_();
  obj.photo_count = obj.photos.length;
  file.setContent(JSON.stringify(obj, null, 2));
}

function indexOfPhoto_(obj, photoId) {
  for (var i = 0; i < obj.photos.length; i++) if (obj.photos[i] && obj.photos[i].photo_id === photoId) return i;
  return -1;
}

function utf8Len_(text) {
  return Utilities.newBlob(text).getBytes().length;
}

/** driveメタを除いたエントリの JSON の大きさ（アプリが送った本文と同じ書き方） */
function entrySize_(entry) {
  var c = {};
  Object.keys(entry).forEach(function (k) { if (k !== 'drive') c[k] = entry[k]; });
  return utf8Len_(JSON.stringify(c, null, 2));
}

function getFileSafe_(id) {
  if (!id) return null;
  try {
    var f = DriveApp.getFileById(id);
    return (f.isTrashed && f.isTrashed()) ? null : f;
  } catch (ex) { return null; }
}

/** 元画像（写真ID.jpg）。単体評価用は 薬剤名_面_番号 に改名済みのことがあるので、台帳のファイルIDからも探す */
function findImage_(pd, purpose, photoId, labelsObj) {
  var fresh = findFiles_(pd.images, photoId + '.jpg');
  if (fresh.length) return fresh[0];
  if (purpose === PURPOSE_SINGLE) {
    var obj = labelsObj || readLabels_(labelsFile_(pd, purpose), purpose);
    var i = indexOfPhoto_(obj, photoId);
    if (i >= 0 && obj.photos[i].drive) return getFileSafe_(obj.photos[i].drive.image_id);
  }
  return null;
}

/**
 * 元画像の置き場所を決める。単体評価用は {薬剤名}_{表|裏}_{通し番号3桁}.jpg に改名する（同じ薬剤・面のままの保存し直しは、いまの名前を保つ）。
 * 戻り値: {file(null かも), path}
 */
function placeImage_(pd, purpose, photoId, entry, prev, preserveUnknownCount) {
  var fresh = findFiles_(pd.images, photoId + '.jpg');
  var file = fresh.length ? fresh[0] : null;
  if (purpose !== PURPOSE_SINGLE) {
    return { file: file, path: imagePath_(purpose, photoId + '.jpg') };
  }
  var objs = entry.objects;
  if (!Array.isArray(objs) || objs.length !== 1) throw err_('bad_request', '単体評価用は物体を1つだけにしてください。');
  var o = objs[0] || {};
  var base = baseName_(o.name, o.name_source, o.side);
  if (Number.isSafeInteger(entry.tablet_count) && entry.tablet_count >= 0) {
    base += '_' + entry.tablet_count + '錠';
  } else if (!preserveUnknownCount) {
    throw err_('bad_request', '写真に写っている錠剤数を0以上の整数で指定してください。');
  }
  var prevFile = (prev && prev.drive) ? getFileSafe_(prev.drive.image_id) : null;
  if (file) {
    var name = assignName_(pd, purpose, base, '.jpg');     // 新しく届いた写真
    file.setName(name);
    if (prevFile && prevFile.getId() !== file.getId()) prevFile.setTrashed(true);
    return { file: file, path: imagePath_(purpose, name) };
  }
  if (prevFile) {
    if (matchesBase_(prevFile.getName(), base, '.jpg')) return { file: prevFile, path: imagePath_(purpose, prevFile.getName()) };
    var name2 = assignName_(pd, purpose, base, '.jpg');     // 薬剤名か面を直した
    prevFile.setName(name2);
    return { file: prevFile, path: imagePath_(purpose, name2) };
  }
  throw err_('bad_request', '写真がまだ届いていません（届いてから正解を保存します）。');
}

/**
 * 複数評価用の件に、枠つき画像の記録（annot_file・annot_drive_id・annot_labeled_at・annot_status）を入れる。
 * 保存し直しのとき、前の件の drive_id・labeled_at を引き継ぐ。annot_status は GAS が決める:
 *   sent = 前の件の枠つきが、この版の正解（labeled_at が同じ）から作られたもの／ pending = まだ（作成中・送信待ち。古い画像が残っていることもある）／
 *   skipped_*（アプリが「端末に画像が無い」「描画に失敗」と知らせたとき。PC の道具で補う）
 */
function applyAnnotFields_(entry, prev) {
  var skip = (typeof entry.annot_status === 'string' && entry.annot_status.indexOf('skipped') === 0) ? entry.annot_status : null;
  var id = prev && prev.annot_drive_id ? prev.annot_drive_id : null;
  var at = prev && prev.annot_labeled_at ? prev.annot_labeled_at : null;
  entry.annot_file = annotRel_(entry.photo_id);
  entry.annot_drive_id = id;
  entry.annot_labeled_at = at;
  entry.annot_status = skip || ((id && at && at === entry.labeled_at) ? 'sent' : 'pending');
}

function saveLabel_(props, body) {
  var purpose = checkPurpose_(body.purpose);
  var photoId = checkPhotoId_(body.photoId);
  var text = String(body.json || '');
  if (text.length > 2000000) throw err_('bad_request', 'JSON が大きすぎます。');
  var entry;
  try { entry = JSON.parse(text); } catch (ex) { throw err_('bad_request', 'JSON として読めません。'); }
  if (!entry || typeof entry !== 'object' || entry.photo_id !== photoId) throw err_('bad_request', 'photo_id が一致しません。');
  if (checkPurpose_(entry.purpose) !== purpose) throw err_('bad_request', 'purpose が一致しません。');
  entry.purpose = purpose;
  var pd = purposeDirs_(props, purpose);
  return withLock_(function () {
    var file = labelsFile_(pd, purpose);
    var data = readLabels_(file, purpose);
    var idx = indexOfPhoto_(data, photoId);
    var placed = placeImage_(pd, purpose, photoId, entry, idx >= 0 ? data.photos[idx] : null);
    var fresh = readLabels_(file, purpose);        // 採番（assignName_）が labels.json の numbering を更新したので、読み直して引き継ぐ
    if (fresh.numbering) data.numbering = fresh.numbering;
    entry.image = placed.path;
    if (purpose === PURPOSE_MULTI) applyAnnotFields_(entry, idx >= 0 ? data.photos[idx] : null);
    entry.drive = { image_id: placed.file ? placed.file.getId() : null, json_size: utf8Len_(text), saved_at: nowIso_() };
    if (idx >= 0) data.photos[idx] = entry; else data.photos.push(entry);
    writeLabels_(file, data, purpose);
    return { size: utf8Len_(text), fileId: file.getId(), image: placed.path };
  });
}

// ---------------------------------------------------------------- 方式B: 送り先発行（写真）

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
  var purpose = checkPurpose_(body.purpose);
  var pd = purposeDirs_(props, purpose);
  var photoId = checkPhotoId_(body.photoId);
  var size = checkSize_(body.size);
  var origin = checkOrigin_(body.origin);
  var name = photoId + '.jpg';
  var existing = prepareImageName_(pd.images, name, size);
  if (existing) return { alreadyUploaded: true, fileId: existing.getId() };
  if (purpose === PURPOSE_SINGLE) {
    // すでに 薬剤名_面_番号 に改名された同じ写真があれば、再送しない
    var done = findImage_(pd, purpose, photoId, null);
    if (done && done.getSize() === size) return { alreadyUploaded: true, fileId: done.getId() };
  }
  var uri = openResumable_(pd.images.getId(), name, size, 'image/jpeg', origin);
  return { uri: uri };
}

// ---------------------------------------------------------------- 方式A: GAS 経由

/**
 * body: photoId, purpose, total, offset, data(base64)
 * offset=0 で送り先を作り、以降は同じ送り先へ続きを PUT する。
 * かけらは 256KiB の倍数（最後だけ例外）。応答: {received} 途中 / {done:true,size} 完了
 */
function uploadBase64_(props, body) {
  var pd = purposeDirs_(props, String(body.purpose));
  var photoId = checkPhotoId_(body.photoId);
  return relay_(body, {
    key: 'up:' + photoId, folder: pd.images, name: photoId + '.jpg', mime: 'image/jpeg', description: null, replaceAlways: false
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

// ---------------------------------------------------------------- 切り出し（学習用/切り出し/）

function trashSameName_(folder, name) {
  var files = findFiles_(folder, name);
  for (var i = 0; i < files.length; i++) files[i].setTrashed(true);
}

/** 学習用だけが切り出しを持つ */
function checkCropPurpose_(body) {
  var purpose = checkPurpose_(body.purpose);
  if (purpose !== PURPOSE_LEARN) throw err_('bad_request', '切り出しを作るのは学習用だけです。');
  return purpose;
}

/** 切り出しファイル名（学習用/切り出し/ からの相対）が、この薬剤名・面のものとして正しい形なら、その名前を返す */
function reusableCropName_(cropFile, base) {
  var prefix = cropPath_('');
  if (typeof cropFile !== 'string' || cropFile.indexOf(prefix) !== 0) return null;
  var name = cropFile.slice(prefix.length);
  return matchesBase_(name, base, '.png') ? name : null;
}

/**
 * 切り出し1つぶんの送り先（フォルダ・ファイル名・ルートからの相対パス）を決める。通し番号はここで振る。
 * 同じ枠の再送は同じ名前になる: アプリが前に受け取った cropFile を送ってくる／直近 6 時間は枠ごとに記憶（応答が失われた場合）
 */
function cropTarget_(props, body) {
  checkCropPurpose_(body);
  var pd = purposeDirs_(props, PURPOSE_LEARN);
  var photoId = checkPhotoId_(body.photoId);
  var index = Math.floor(Number(body.index));
  if (!(index >= 1 && index <= 999)) throw err_('bad_request', '物体番号が不正です。');
  if (body.form != null && FORMS.indexOf(String(body.form)) < 0) throw err_('bad_request', 'フル/断片が不正です。');
  var base = baseName_(body.drugName, String(body.nameSource || ''), String(body.side || ''));
  var cache = CacheService.getScriptCache();
  var ckey = 'cn:' + photoId + ':' + index + ':' + base;
  var name = reusableCropName_(body.cropFile, base);
  if (!name) {
    var c = cache.get(ckey);
    if (c && matchesBase_(c, base, '.png')) name = c;
  }
  if (!name) name = assignName_(pd, PURPOSE_LEARN, base, '.png');
  cache.put(ckey, name, 21600);
  return { folder: pd.crops, name: name, rel: cropPath_(name), photoId: photoId, index: index };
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
  var offset = Math.floor(Number(body.offset));
  var t;
  if (offset === 0) {
    t = cropTarget_(props, body);
  } else {
    // 続きのかけら: 送り先は offset 0 のときの記憶（キャッシュ）から取る。名前は要らない
    checkCropPurpose_(body);
    var photoId = checkPhotoId_(body.photoId);
    var index = Math.floor(Number(body.index));
    if (!(index >= 1 && index <= 999)) throw err_('bad_request', '物体番号が不正です。');
    t = { folder: null, name: null, photoId: photoId, index: index, rel: null };
  }
  var r = relay_(body, {
    key: 'upc:' + t.photoId + ':' + t.index, folder: t.folder, name: t.name, mime: 'image/png', description: CROP_MARK, replaceAlways: true
  });
  if (t.rel) r.cropFile = t.rel;
  return r;
}

function verifyCrop_(props, body) {
  checkCropPurpose_(body);
  var pd = purposeDirs_(props, PURPOSE_LEARN);
  var rel = String(body.cropFile || '');
  var prefix = cropPath_('');
  var name = rel.indexOf(prefix) === 0 ? rel.slice(prefix.length) : '';
  if (!name || !/^[^\/\\]+_(表|裏)_\d{3,}\.png$/.test(name)) throw err_('bad_request', 'cropFile が不正です。');
  var files = findFiles_(pd.crops, name);
  if (!files.length) return { exists: false, size: 0, count: 0, cropFile: rel };
  var best = files[0];
  for (var i = 1; i < files.length; i++) {
    if (files[i].getLastUpdated() > best.getLastUpdated()) best = files[i];
  }
  return { exists: true, size: best.getSize(), count: files.length, fileId: best.getId(), cropFile: rel };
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
 * 古い切り出しをゴミ箱へ。任意のファイルIDは消せない: 「このアプリが作った印（説明欄）があり、学習用/切り出し/ の配下にある」ものだけ。
 * 応答: {trashed:[id...], rejected:[id...]}（rejected = 存在しない・対象外。アプリはこれらを再送しない）
 */
function trashFiles_(props, body) {
  var ids = body.ids;
  if (!Array.isArray(ids) || ids.length > 100) throw err_('bad_request', 'ids は100個までの配列にしてください。');
  return trashCropIds_(purposeDirs_(props, PURPOSE_LEARN), ids);
}

/** 切り出しのファイルID群をゴミ箱へ（印と配下を確かめたものだけ）。trashFiles と movePhoto が使う */
function trashCropIds_(pd, ids) {
  var trashed = [], rejected = [];
  ids.forEach(function (raw) {
    var id = String(raw);
    if (!/^[A-Za-z0-9_\-]{3,100}$/.test(id)) { rejected.push(id); return; }
    var f = getFileSafe_(id);
    if (!f) { rejected.push(id); return; }
    var mark = '';
    try { mark = f.getDescription() || ''; } catch (ex2) { mark = ''; }
    if (mark !== CROP_MARK || !isUnder_(f, pd.crops.getId())) { rejected.push(id); return; }
    f.setTrashed(true);
    trashed.push(id);
  });
  return { trashed: trashed, rejected: rejected };
}

// ---------------------------------------------------------------- 枠つき画像（複数評価用/枠つき/。v1.5.0）

function checkAnnotPurpose_(body) {
  var purpose = checkPurpose_(body.purpose);
  if (purpose !== PURPOSE_MULTI) throw err_('bad_request', '枠つき画像を作るのは複数評価用だけです。');
  return purpose;
}
function annotName_(photoId) { return photoId + '.jpg'; }
function annotRel_(photoId) { return PURPOSE_MULTI + '/' + DIR_ANNOT + '/' + annotName_(photoId); }

/** 送り先を作る。同じ名前（同じ写真の古い枠つき）はごみ箱へ送って、新しいものに置き換える */
function createAnnotUpload_(props, body) {
  checkAnnotPurpose_(body);
  var pd = purposeDirs_(props, PURPOSE_MULTI);
  var photoId = checkPhotoId_(body.photoId);
  var size = checkSize_(body.size);
  var origin = checkOrigin_(body.origin);
  trashSameName_(pd.annot, annotName_(photoId));
  var uri = openResumable_(pd.annot.getId(), annotName_(photoId), size, 'image/jpeg', origin, ANNOT_MARK);
  return { uri: uri, annotFile: annotRel_(photoId) };
}

function uploadAnnotBase64_(props, body) {
  checkAnnotPurpose_(body);
  var photoId = checkPhotoId_(body.photoId);
  var offset = Math.floor(Number(body.offset));
  var folder = offset === 0 ? purposeDirs_(props, PURPOSE_MULTI).annot : null;     // 続きのかけらは、送り先を記憶（キャッシュ）から取る
  var r = relay_(body, { key: 'upa:' + photoId, folder: folder, name: annotName_(photoId), mime: 'image/jpeg', description: ANNOT_MARK, replaceAlways: true });
  r.annotFile = annotRel_(photoId);
  return r;
}

function verifyAnnot_(props, body) {
  checkAnnotPurpose_(body);
  var pd = purposeDirs_(props, PURPOSE_MULTI);
  var photoId = checkPhotoId_(body.photoId);
  var files = findFiles_(pd.annot, annotName_(photoId));
  if (!files.length) return { exists: false, size: 0, count: 0, annotFile: annotRel_(photoId) };
  var best = files[0];
  for (var i = 1; i < files.length; i++) if (files[i].getLastUpdated() > best.getLastUpdated()) best = files[i];
  return { exists: true, size: best.getSize(), count: files.length, fileId: best.getId(), annotFile: annotRel_(photoId) };
}

/** 届いた枠つき画像を、labels.json のその写真の件に記録する。body: photoId, labeledAt（この枠つきを作った版の正解の labeled_at）, size */
function finishAnnot_(props, body) {
  checkAnnotPurpose_(body);
  var pd = purposeDirs_(props, PURPOSE_MULTI);
  var photoId = checkPhotoId_(body.photoId);
  var labeledAt = String(body.labeledAt || '');
  if (!labeledAt) throw err_('bad_request', 'labeledAt がありません。');
  return withLock_(function () {
    var files = findFiles_(pd.annot, annotName_(photoId));
    if (!files.length) throw err_('bad_request', '枠つき画像がまだ届いていません。');
    var f = files[0];
    for (var i = 1; i < files.length; i++) if (files[i].getLastUpdated() > f.getLastUpdated()) f = files[i];
    if (body.size != null && f.getSize() !== Number(body.size)) throw err_('bad_request', '枠つき画像の大きさが合いません。');
    var file = labelsFile_(pd, PURPOSE_MULTI);
    var data = readLabels_(file, PURPOSE_MULTI);
    var idx = indexOfPhoto_(data, photoId);
    if (idx < 0) throw err_('bad_request', 'labels.json にこの写真の正解がまだありません（正解を送ってから記録します）。');
    var e = data.photos[idx];
    e.annot_file = annotRel_(photoId);
    e.annot_drive_id = f.getId();
    e.annot_labeled_at = labeledAt;
    e.annot_status = (e.labeled_at === labeledAt) ? 'sent' : 'pending';       // 古い版の正解から作った枠つきなら、まだ pending（新しい版のものが続けて届く）
    writeLabels_(file, data, PURPOSE_MULTI);
    return { fileId: f.getId(), annotFile: annotRel_(photoId), status: e.annot_status };
  });
}

/** 写真の枠つき画像をごみ箱へ（用途を複数評価用から直したとき）。説明欄の印があり、枠つきフォルダの配下にあるものだけ。戻り値: ごみ箱へ送った数 */
function trashAnnot_(pd, photoId, entry) {
  var n = 0, done = {};
  var cands = findFiles_(pd.annot, annotName_(photoId));
  if (entry && entry.annot_drive_id) { var f0 = getFileSafe_(entry.annot_drive_id); if (f0) cands.push(f0); }
  cands.forEach(function (f) {
    var id = f.getId();
    if (done[id]) return;
    done[id] = true;
    var mark = '';
    try { mark = f.getDescription() || ''; } catch (ex) { mark = ''; }
    if (mark !== ANNOT_MARK || !isUnder_(f, pd.annot.getId())) return;
    f.setTrashed(true);
    n++;
  });
  return n;
}

/** 用途の labels.json の要約（読むだけ）。写真IDごとに、正解の中身（物体の名前・枠・面・フル/断片）と枠つきの記録を返す */
function listLabels_(props, body) {
  var purpose = checkPurpose_(body.purpose);
  var pd = purposeDirs_(props, purpose);
  var data = readLabels_(labelsFile_(pd, purpose), purpose);
  return {
    purpose: purpose, photoCount: data.photos.length,
    photos: data.photos.map(function (e) {
      return {
        photo_id: e.photo_id, image: e.image, width: e.width, height: e.height, labeled_at: e.labeled_at, captured_at: e.captured_at,
        objects: (e.objects || []).map(function (o) { return { index: o.index, name: o.name, bbox_xyxy: o.bbox_xyxy, side: o.side, form: o.form }; }),
        annot_file: e.annot_file || null, annot_drive_id: e.annot_drive_id || null, annot_status: e.annot_status || null, annot_labeled_at: e.annot_labeled_at || null
      };
    })
  };
}

// ---------------------------------------------------------------- 用途の付け替え（v1.4.0）

/**
 * 写真1枚の用途を、from から to へ直す前半。body: photoId, fromPurpose, toPurpose, trashIds(省略可)
 *  1. 古い切り出し（古い正解に載っている crop_drive_id と、アプリが知っている trashIds。どちらも切り出しの印がある物だけ）をゴミ箱へ
 *  2. 元画像を to/元画像/{写真ID}.jpg へ移す（from の中を、写真ID.jpg か古い正解のファイルIDから探す。単体評価用の 薬剤名_面_番号 も写真ID.jpg に戻す）
 *  3. from/labels.json から、その写真の件を消す
 * 新しい用途の正解は、アプリがこのあと saveLabel で入れる（単体評価用は、そのとき薬剤名_面_番号 に改名する）。
 * 途中で止まっても、もう一度呼べば続きから進む（移し済み・消し済みでも壊れない）。
 * 応答: {imageFound, entryRemoved, trashed}
 */
function movePhoto_(props, body) {
  var from = checkPurpose_(body.fromPurpose);
  var to = checkPurpose_(body.toPurpose);
  if (from === to) throw err_('bad_request', '移し元と移し先が同じです。');
  var photoId = checkPhotoId_(body.photoId);
  var ids = Array.isArray(body.trashIds) ? body.trashIds : [];
  if (ids.length > 100) throw err_('bad_request', 'trashIds は100個までにしてください。');
  var pdFrom = purposeDirs_(props, from);
  var pdTo = purposeDirs_(props, to);
  return withLock_(function () {
    var file = labelsFile_(pdFrom, from);
    var data = readLabels_(file, from);
    var idx = indexOfPhoto_(data, photoId);
    var entry = idx >= 0 ? data.photos[idx] : null;
    // 1. 古い切り出し
    var cropIds = ids.map(String);
    if (entry && Array.isArray(entry.objects)) {
      entry.objects.forEach(function (o) { if (o && o.crop_drive_id) cropIds.push(String(o.crop_drive_id)); });
    }
    var trashed = [];
    if (cropIds.length) trashed = trashCropIds_(purposeDirs_(props, PURPOSE_LEARN), Array.from(new Set(cropIds))).trashed;
    // 1b. 枠つき画像（複数評価用から出すとき。印と配下を確かめたものだけ）
    var annotTrashed = 0;
    if (from === PURPOSE_MULTI && pdFrom.annot) annotTrashed = trashAnnot_(pdFrom, photoId, entry);
    // 2. 元画像
    var img = findFiles_(pdFrom.images, photoId + '.jpg')[0] || null;
    if (!img && entry && entry.drive) img = getFileSafe_(entry.drive.image_id);
    var imageFound = false;
    if (img) {
      var same = findFiles_(pdTo.images, photoId + '.jpg');
      for (var i = 0; i < same.length; i++) if (same[i].getId() !== img.getId()) same[i].setTrashed(true);
      img.moveTo(pdTo.images);
      img.setName(photoId + '.jpg');
      imageFound = true;
    } else {
      imageFound = findFiles_(pdTo.images, photoId + '.jpg').length > 0;     // 前回すでに移し終えていた
    }
    // 3. 古い正解の件
    var removed = false;
    if (idx >= 0) {
      data.photos.splice(idx, 1);
      writeLabels_(file, data, from);
      removed = true;
    }
    return { imageFound: imageFound, entryRemoved: removed, trashed: trashed.length, annotTrashed: annotTrashed };
  });
}

// ---------------------------------------------------------------- 到着確認

function verifyFile_(props, body) {
  var purpose = checkPurpose_(body.purpose);
  var pd = purposeDirs_(props, purpose);
  var photoId = checkPhotoId_(body.photoId);
  var kind = String(body.kind);
  if (kind === 'image') {
    var files = findFiles_(pd.images, photoId + '.jpg');
    if (!files.length && purpose === PURPOSE_SINGLE) {
      var f1 = findImage_(pd, purpose, photoId, null);
      if (f1) files = [f1];
    }
    if (!files.length) return { exists: false, size: 0, count: 0 };
    var best = files[0];
    for (var i = 1; i < files.length; i++) {
      if (files[i].getLastUpdated() > best.getLastUpdated()) best = files[i];
    }
    return { exists: true, size: best.getSize(), count: files.length, fileId: best.getId() };
  }
  if (kind === 'label') {
    var data = readLabels_(labelsFile_(pd, purpose), purpose);
    var idx = indexOfPhoto_(data, photoId);
    if (idx < 0) return { exists: false, size: 0, count: 0 };
    var e = data.photos[idx];
    var size = (e.drive && e.drive.json_size != null) ? e.drive.json_size : entrySize_(e);
    return { exists: true, size: size, count: 1, fileId: (e.drive && e.drive.image_id) || null };
  }
  throw err_('bad_request', 'kind が不正です。');
}

// ---------------------------------------------------------------- 初期設定（エディタから手動実行）

/**
 * 初回に1度だけ、Apps Script エディタで実行する。
 * 保存先ルートフォルダ（PTP撮影データ）を自分のドライブに作り、ID を Script Properties に保存する。
 * 用途ごとのフォルダ（元画像、学習用は切り出しも）と空の labels.json も作る。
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
  var props = { pass: sp.getProperty('PASSPHRASE'), root: root.getId() };
  PURPOSES.forEach(function (p) {
    var pd = purposeDirs_(props, p);
    labelsFile_(pd, p);
  });
  var hasPass = !!sp.getProperty('PASSPHRASE');
  Logger.log('保存先フォルダ: ' + root.getName() + '（' + root.getUrl() + '）');
  Logger.log(hasPass ? 'PASSPHRASE は設定済みです。' : '【要対応】Script Properties に PASSPHRASE（合言葉）を追加してください。');
}

// ---------------------------------------------------------------- 旧構造からの移行

/**
 * 旧構造（v1.2.0 まで: 元写真/{用途}/{日付_Snn}/{images,labels,png,session.json} と 薬剤別/{薬剤名}/{形}/{用途}/）を新構造へ移す。
 *   用途 未定・評価用・複数評価用 → 複数評価用、単体評価用 → 単体評価用、学習用 → 学習用
 *   元画像は 移動（コピーでない）。写真ごとの正解JSONは 用途/labels.json にまとめる。
 *   複数評価用・単体評価用では切り出しを持たないので、旧切り出しと、空になった旧フォルダはゴミ箱へ（完全削除はしない）。
 *   学習用の旧切り出しは 学習用/切り出し/ へ移して 薬剤名_面_番号 に改名する。
 * 先に 移行の下見() で、何をどこへ動かし何をゴミ箱へ送るかを見る（何も変更しない）。
 * 二重に実行しても壊れない（移行済みのものは旧構造に残っていないので、何もしない）。
 */
function 移行の下見() {
  var rep = migrate_(true);
  Logger.log(rep.lines.join('\n'));
  return rep.counts;
}

function 旧構造から移行() {
  var rep = migrate_(false);
  Logger.log(rep.lines.join('\n'));
  return rep.counts;
}

function migrate_(dry) {
  trashPlan_ = {};
  var t0 = Date.now();
  var LIMIT_MS = 5 * 60 * 1000;       // Apps Script の実行時間の上限（6分）に余裕を持たせる。足りなければ途中で止め、もう一度実行すれば続きから
  var props = getProps_();
  var root = getRoot_(props);
  var rep = {
    lines: [],
    counts: { photos: 0, images_moved: 0, labels_merged: 0, label_files_trashed: 0, crops_moved: 0, crops_trashed: 0, folders_trashed: 0, skipped: 0, notes: 0, timeout: false }
  };
  function log(s) { rep.lines.push(s); }
  function over() { return Date.now() - t0 > LIMIT_MS; }
  log((dry ? '【下見】何も変更しません。' : '【移行】実行します。') + ' 保存先: ' + root.getName());

  var oldPhotos = null;
  var it0 = root.getFoldersByName(OLD_DIR_PHOTOS);
  if (it0.hasNext()) oldPhotos = it0.next();
  if (!oldPhotos) log('旧構造の「' + OLD_DIR_PHOTOS + '」フォルダはありません。');

  // --- 1. 元写真/{旧用途}/{セッション}/ の写真と正解
  var sessionDirs = [];
  if (oldPhotos) {
    var pit = oldPhotos.getFolders();
    while (pit.hasNext()) {
      var pf = pit.next();
      var target = OLD_PURPOSE_TARGET[pf.getName()];
      if (!target) { log('対象外のフォルダ（そのまま残します）: ' + OLD_DIR_PHOTOS + '/' + pf.getName()); rep.counts.notes++; continue; }
      var sit = pf.getFolders();
      while (sit.hasNext()) sessionDirs.push({ purposeFolder: pf, oldPurpose: pf.getName(), target: target, dir: sit.next() });
    }
  }
  var movedCropIds = {};
  for (var si = 0; si < sessionDirs.length; si++) {
    if (over()) { rep.counts.timeout = true; break; }
    var s = sessionDirs[si];
    var spath = OLD_DIR_PHOTOS + '/' + s.oldPurpose + '/' + s.dir.getName();
    var sess = readJsonIn_(s.dir, 'session.json');
    var imagesF = firstFolder_(s.dir, 'images'), labelsF = firstFolder_(s.dir, 'labels'), pngF = firstFolder_(s.dir, 'png');
    var labelFiles = labelsF ? listFiles_(labelsF) : [];
    log('--- ' + spath + '  → ' + s.target + '（正解JSON ' + labelFiles.length + ' 件）');
    var handled = {};
    for (var li = 0; li < labelFiles.length; li++) {
      if (over()) { rep.counts.timeout = true; break; }
      var lf = labelFiles[li];
      if (!/\.json$/.test(lf.getName())) { log('  対象外のファイル（残します）: ' + spath + '/labels/' + lf.getName()); rep.counts.notes++; continue; }
      migratePhoto_(props, dry, rep, log, { target: s.target, oldPurpose: s.oldPurpose, spath: spath, sess: sess, imagesF: imagesF, labelFile: lf, handled: handled, movedCropIds: movedCropIds });
    }
    // ラベルの無い写真（撮ったが正解を付けなかった・未送信だった）も移す。写真の取りこぼしを出さない
    var imgs = imagesF ? listFiles_(imagesF) : [];
    for (var ii = 0; ii < imgs.length; ii++) {
      var im = imgs[ii];
      if (handled[im.getId()]) continue;
      var m = /^(\d{8}_\d{6}_[0-9a-z]{4}_\d{3,4})\.jpe?g$/i.exec(im.getName());
      if (!m) { log('  対象外のファイル（残します）: ' + spath + '/images/' + im.getName()); rep.counts.notes++; continue; }
      log('  移動（正解なし）: ' + spath + '/images/' + im.getName() + ' → ' + s.target + '/' + DIR_IMAGES + '/');
      if (!dry) moveImage_(props, s.target, im, log, rep);
      else { rep.counts.images_moved++; trashPlan_[im.getId()] = true; }
    }
    // 空になった旧セッションフォルダはゴミ箱へ（png/ に PNG が残っていれば残す）
    trashSessionIfEmpty_(dry, rep, log, s.dir, spath, imagesF, labelsF, pngF);
  }

  // --- 2. 旧用途フォルダが空ならゴミ箱へ。元写真/ も空なら
  if (oldPhotos && !rep.counts.timeout) {
    var pit2 = oldPhotos.getFolders();
    while (pit2.hasNext()) {
      var pf2 = pit2.next();
      if (!OLD_PURPOSE_TARGET[pf2.getName()]) continue;
      if (isEmptyFolder_(pf2, dry ? trashPlan_ : null)) {
        log('ゴミ箱へ（空）: ' + OLD_DIR_PHOTOS + '/' + pf2.getName());
        if (!dry) pf2.setTrashed(true);
        rep.counts.folders_trashed++;
        trashPlan_[pf2.getId()] = true;
      }
    }
    if (isEmptyFolder_(oldPhotos, dry ? trashPlan_ : null)) {
      log('ゴミ箱へ（空）: ' + OLD_DIR_PHOTOS);
      if (!dry) oldPhotos.setTrashed(true);
      rep.counts.folders_trashed++;
    }
  }

  // --- 3. 薬剤別/ の旧切り出し。学習用で 学習用/切り出し/ へ移していないもの以外（旧 未定・評価用・複数評価用・単体評価用）はゴミ箱へ
  var it1 = root.getFoldersByName(OLD_DIR_CROPS);
  if (it1.hasNext() && !rep.counts.timeout) {
    var oldCrops = it1.next();
    sweepOldCrops_(dry, rep, log, oldCrops, movedCropIds, over);
  } else if (!it1.hasNext()) {
    log('旧構造の「' + OLD_DIR_CROPS + '」フォルダはありません。');
  }

  // --- 4. 用いなくなった Script Properties（旧 startSession の再送用キー ck_*）
  var sp = PropertiesService.getScriptProperties();
  var keys = Object.keys(sp.getProperties ? sp.getProperties() : {}).filter(function (k) { return /^ck_/.test(k); });
  if (keys.length) {
    log('不要になった Script Properties（旧セッション再送用 ck_*）: ' + keys.length + ' 件' + (dry ? '（下見のため残します）' : ' を削除'));
    if (!dry) keys.forEach(function (k) { sp.deleteProperty(k); });
  }
  if (!dry) ensureReadme_(root);

  if (rep.counts.timeout) log('※ 時間切れで途中までです。もう一度実行すると続きから移します。');
  var c = rep.counts;
  log('== ' + (dry ? '下見' : '移行') + 'の集計: 写真 ' + c.photos + ' 枚、元画像の移動 ' + c.images_moved + '、labels.json への取り込み ' + c.labels_merged +
    '、旧正解JSONをゴミ箱へ ' + c.label_files_trashed + '、切り出しの移動 ' + c.crops_moved + '、旧切り出しをゴミ箱へ ' + c.crops_trashed +
    '、空フォルダをゴミ箱へ ' + c.folders_trashed + '、飛ばした ' + c.skipped + '、残した対象外 ' + c.notes + (dry ? '（件数は予定）' : ''));
  return rep;
}

var trashPlan_ = {};      // 下見で「ゴミ箱へ送る予定」の印（空判定で、予定のものを無いものとして数える）

function firstFolder_(parent, name) {
  var it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : null;
}
function listFiles_(folder) {
  var out = [];
  var it = folder.getFiles();
  while (it.hasNext()) out.push(it.next());
  return out;
}
function readJsonIn_(folder, name) {
  var fs = findFiles_(folder, name);
  if (!fs.length) return null;
  try { return JSON.parse(fs[0].getBlob().getDataAsString()); } catch (ex) { return null; }
}

/** フォルダが空か（ファイルが無く、子フォルダもすべて空）。plan があれば、ゴミ箱へ送る予定のファイル・フォルダは無いものとして数える */
function isEmptyFolder_(folder, plan) {
  var fi = folder.getFiles();
  while (fi.hasNext()) {
    var f = fi.next();
    if (!(plan && plan[f.getId()])) return false;
  }
  var di = folder.getFolders();
  while (di.hasNext()) {
    var d = di.next();
    if (plan && plan[d.getId()]) continue;
    if (!isEmptyFolder_(d, plan)) return false;
  }
  return true;
}

function trashSessionIfEmpty_(dry, rep, log, dir, spath, imagesF, labelsF, pngF) {
  var plan = dry ? trashPlan_ : null;
  var imgEmpty = !imagesF || isEmptyFolder_(imagesF, plan);
  var labEmpty = !labelsF || isEmptyFolder_(labelsF, plan);
  var pngEmpty = !pngF || isEmptyFolder_(pngF, plan);
  // session.json 以外に何か残っていれば残す
  var others = [];
  var fi = dir.getFiles();
  while (fi.hasNext()) { var f = fi.next(); if (f.getName() !== 'session.json') others.push(f.getName()); }
  var di = dir.getFolders();
  while (di.hasNext()) { var d = di.next(); if (['images', 'labels', 'png'].indexOf(d.getName()) < 0) others.push(d.getName() + '/'); }
  if (imgEmpty && labEmpty && pngEmpty && !others.length) {
    log('  ゴミ箱へ（空になった旧セッション）: ' + spath);
    if (!dry) dir.setTrashed(true);
    rep.counts.folders_trashed++;
    trashPlan_[dir.getId()] = true;
  } else {
    log('  残す（まだ中身がある）: ' + spath + (imgEmpty ? '' : ' [images/]') + (labEmpty ? '' : ' [labels/]') + (pngEmpty ? '' : ' [png/ に PNG]') + (others.length ? ' [' + others.join(', ') + ']' : ''));
    rep.counts.notes++;
  }
}

/** 写真1枚ぶん: 元画像を移し、正解を labels.json に入れ、旧正解JSONをゴミ箱へ。学習用は切り出しも移す */
function migratePhoto_(props, dry, rep, log, c) {
  var text = c.labelFile.getBlob().getDataAsString();
  var j;
  try { j = JSON.parse(text); } catch (ex) { log('  読めない JSON（残します）: ' + c.spath + '/labels/' + c.labelFile.getName()); rep.counts.skipped++; return; }
  var photoId = String(j && j.photo_id || '');
  if (!/^\d{8}_\d{6}_[0-9a-z]{4}_\d{3,4}$/.test(photoId)) { log('  photo_id が不正な JSON（残します）: ' + c.spath + '/labels/' + c.labelFile.getName()); rep.counts.skipped++; return; }
  rep.counts.photos++;
  var nobj = Array.isArray(j.objects) ? j.objects.length : 0;
  var img = null;
  if (c.imagesF) { var fs = findFiles_(c.imagesF, photoId + '.jpg'); img = fs.length ? fs[0] : null; }
  if (img) c.handled[img.getId()] = true;
  log('  ' + photoId + '（物体 ' + nobj + '）');
  if (img) log('    元画像を移動: ' + c.spath + '/images/' + img.getName() + ' → ' + c.target + '/' + DIR_IMAGES + '/' + (c.target === PURPOSE_SINGLE ? '（薬剤名_面_番号 に改名）' : img.getName()));
  else log('    元画像なし（移動済みか未送信）。正解だけ取り込みます。');
  log('    正解を ' + c.target + '/labels.json へ取り込み、旧正解JSONをゴミ箱へ');
  if (c.target === PURPOSE_SINGLE && nobj !== 1) {
    log('    ★ 単体評価用なのに物体が ' + nobj + ' 個。移さずに残します（要確認）。');
    rep.counts.skipped++; rep.counts.photos--; return;
  }
  var crops = [];
  (j.objects || []).forEach(function (o, k) {
    if (c.target === PURPOSE_LEARN && o && o.crop_drive_id) crops.push(k);
  });
  if (crops.length) log('    切り出し ' + crops.length + ' 個を ' + PURPOSE_LEARN + '/' + DIR_CROPS + '/ へ移動（薬剤名_面_番号 に改名）');
  if (dry) {
    rep.counts.images_moved += img ? 1 : 0;
    rep.counts.labels_merged++;
    rep.counts.label_files_trashed++;
    rep.counts.crops_moved += crops.length;
    trashPlan_[c.labelFile.getId()] = true;
    if (img) trashPlan_[img.getId()] = true;
    crops.forEach(function (k) { c.movedCropIds[j.objects[k].crop_drive_id] = true; });
    return;
  }

  var pd = purposeDirs_(props, c.target);
  // 1) 元画像を移動（同名が新しい場所に既にあれば、同じ大きさのときだけ旧をゴミ箱へ。違えば触らない）
  var imgPlaced = null;
  if (img) {
    var ex = findFiles_(pd.images, photoId + '.jpg');
    if (ex.length && ex[0].getId() !== img.getId()) {
      if (ex[0].getSize() === img.getSize()) { img.setTrashed(true); rep.counts.images_moved++; imgPlaced = ex[0]; }
      else { log('    ★ 移動先に同名で大きさの違う写真があるため、この写真は移さず残します（要確認）。'); rep.counts.skipped++; rep.counts.photos--; return; }
    } else {
      img.moveTo(pd.images);
      rep.counts.images_moved++;
      imgPlaced = img;
    }
  } else {
    var ex2 = findFiles_(pd.images, photoId + '.jpg');
    if (ex2.length) imgPlaced = ex2[0];
  }
  // 2) 学習用の切り出しを移して改名
  var cropInfo = {};
  crops.forEach(function (k) {
    var o = j.objects[k];
    var cf = getFileSafe_(o.crop_drive_id);
    var mark = '';
    try { mark = cf ? (cf.getDescription() || '') : ''; } catch (ex3) { mark = ''; }
    if (!cf || mark !== CROP_MARK) return;
    var base;
    try { base = baseName_(o.name, o.name_source, o.side); } catch (ex4) { return; }
    var name = assignName_(pd, PURPOSE_LEARN, base, '.png');
    cf.moveTo(pd.crops);
    cf.setName(name);
    c.movedCropIds[cf.getId()] = true;
    cropInfo[k] = name;
    rep.counts.crops_moved++;
  });
  // 3) 新しい形のエントリにして台帳へ
  var entry = convertEntry_(j, c, cropInfo);
  try {
    withLock_(function () {
    var file = labelsFile_(pd, c.target);
    var data = readLabels_(file, c.target);
    var placed = (c.target === PURPOSE_SINGLE) ? placeImage_(pd, c.target, photoId, entry, null, true) : { file: imgPlaced, path: imagePath_(c.target, photoId + '.jpg') };
    entry.image = placed.path;
    entry.drive = { image_id: placed.file ? placed.file.getId() : null, json_size: entrySize_(entry), saved_at: nowIso_() };
    var idx = indexOfPhoto_(data, photoId);
    if (idx >= 0) data.photos[idx] = entry; else data.photos.push(entry);
    writeLabels_(file, data, c.target);
    rep.counts.labels_merged++;
    });
  } catch (ex5) {
    log('    ★ 台帳に取り込めませんでした（旧正解JSONは残します。もう一度実行できます）: ' + (ex5 && ex5.message ? ex5.message : ex5));
    rep.counts.skipped++;
    return;
  }
  // 4) 台帳に入ったので、旧正解JSONをゴミ箱へ
  c.labelFile.setTrashed(true);
  rep.counts.label_files_trashed++;
}

/** 写真だけ（正解なし）を移す。単体評価用は 薬剤名 が分からないので写真ID のまま */
function moveImage_(props, target, im, log, rep) {
  var pd = purposeDirs_(props, target);
  var ex = findFiles_(pd.images, im.getName());
  if (ex.length && ex[0].getId() !== im.getId()) {
    if (ex[0].getSize() === im.getSize()) { im.setTrashed(true); rep.counts.images_moved++; }
    else { log('    ★ 移動先に同名で大きさの違う写真があるため、残します（要確認）: ' + im.getName()); rep.counts.skipped++; }
    return;
  }
  im.moveTo(pd.images);
  rep.counts.images_moved++;
}

function convertEntry_(j, c, cropInfo) {
  var e = {};
  Object.keys(j).forEach(function (k) { e[k] = j[k]; });
  e.schema_version = LABELS_SCHEMA;
  e.purpose = c.target;
  e.scene = c.target === PURPOSE_SINGLE ? '単剤' : '複数';
  var s = c.sess || {};
  e.session_started_at = s.started_at || null;
  if (s.device_id && !e.device_id) e.device_id = s.device_id;
  if (s.photographer && !e.photographer) e.photographer = s.photographer;
  e.migrated_from = { purpose: c.oldPurpose, session_id: j.session_id || (s.session_id || null), path: c.spath + '/labels/' + (j.photo_id || '') + '.json' };
  e.objects = (j.objects || []).map(function (o, k) {
    var n = {};
    Object.keys(o || {}).forEach(function (kk) { n[kk] = o[kk]; });
    if (c.target === PURPOSE_LEARN) {
      if (cropInfo[k]) { n.crop_file = cropPath_(cropInfo[k]); n.crop_status = 'sent'; }
      else {
        n.crop_file = null; n.crop_drive_id = null;
        n.crop_status = (typeof o.crop_status === 'string' && o.crop_status.indexOf('skipped_') === 0) ? o.crop_status : 'pending';
      }
    } else {
      delete n.crop_file; delete n.crop_drive_id; delete n.crop_status;      // 複数評価用・単体評価用は切り出しを持たない
    }
    return n;
  });
  return e;
}

/** 薬剤別/ を掃除する。印（CROP_MARK）のある旧切り出しのうち、学習用の 学習用/切り出し/ へ移していないものをゴミ箱へ。ただし旧学習用の用途フォルダの中のものは残す */
function sweepOldCrops_(dry, rep, log, oldCrops, movedIds, over) {
  var keepNotes = 0;
  var drugs = oldCrops.getFolders();
  while (drugs.hasNext()) {
    var drug = drugs.next();
    var forms = drug.getFolders();
    while (forms.hasNext()) {
      var form = forms.next();
      var purps = form.getFolders();
      while (purps.hasNext()) {
        if (over()) { rep.counts.timeout = true; return; }
        var pf = purps.next();
        var isLearn = pf.getName() === '学習用';
        var files = listFiles_(pf);
        for (var i = 0; i < files.length; i++) {
          var f = files[i];
          if (movedIds[f.getId()]) { trashPlan_[f.getId()] = true; continue; }          // 学習用: 下見では「移す予定」。実行では既に移動済みでここには無い
          var mark = '';
          try { mark = f.getDescription() || ''; } catch (ex) { mark = ''; }
          if (mark !== CROP_MARK) { log('  対象外のファイル（残します）: ' + OLD_DIR_CROPS + '/' + drug.getName() + '/' + form.getName() + '/' + pf.getName() + '/' + f.getName()); rep.counts.notes++; continue; }
          if (isLearn) {
            if (keepNotes++ < 20) log('  学習用の旧切り出しで台帳に載っていないもの（残します・要確認）: ' + OLD_DIR_CROPS + '/' + drug.getName() + '/' + form.getName() + '/学習用/' + f.getName());
            rep.counts.notes++;
            continue;
          }
          log('  ゴミ箱へ（旧切り出し）: ' + OLD_DIR_CROPS + '/' + drug.getName() + '/' + form.getName() + '/' + pf.getName() + '/' + f.getName());
          if (!dry) f.setTrashed(true);
          trashPlan_[f.getId()] = true;
          rep.counts.crops_trashed++;
        }
      }
    }
  }
  // 空になったフォルダ（用途→形→薬剤名→薬剤別）をゴミ箱へ
  var plan = dry ? trashPlan_ : null;
  var drugs2 = oldCrops.getFolders();
  while (drugs2.hasNext()) {
    var d2 = drugs2.next();
    var forms2 = d2.getFolders();
    while (forms2.hasNext()) {
      var f2 = forms2.next();
      var pit = f2.getFolders();
      while (pit.hasNext()) {
        var p2 = pit.next();
        if (isEmptyFolder_(p2, plan)) { if (!dry) p2.setTrashed(true); trashPlan_[p2.getId()] = true; rep.counts.folders_trashed++; }
      }
      if (isEmptyFolder_(f2, plan)) { if (!dry) f2.setTrashed(true); trashPlan_[f2.getId()] = true; rep.counts.folders_trashed++; }
    }
    if (isEmptyFolder_(d2, plan)) {
      log('ゴミ箱へ（空）: ' + OLD_DIR_CROPS + '/' + d2.getName());
      if (!dry) d2.setTrashed(true);
      trashPlan_[d2.getId()] = true;
      rep.counts.folders_trashed++;
    }
  }
  if (isEmptyFolder_(oldCrops, plan)) {
    log('ゴミ箱へ（空）: ' + OLD_DIR_CROPS);
    if (!dry) oldCrops.setTrashed(true);
    rep.counts.folders_trashed++;
  }
}
