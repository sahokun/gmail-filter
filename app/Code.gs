var CODE_MODULE_VERSION_ = '1.1.4';
var APP_VERSION_ = 'import-1';
var SNAPSHOT_PREFIX_ = '取込_';
var SNAPSHOT_SCHEMA_ = 1;
var SNAPSHOT_HEADERS_ = ['種別', 'ID', '条件', '処理・ラベル名', '保存データ（編集しない）'];

/** 既存の検証版と同じ設定を利用する。エディタから実行して権限も承認する。 */
function setup() {
  var owner = Session.getEffectiveUser().getEmail();
  var book = SpreadsheetApp.getActiveSpreadsheet();
  if (!owner || !book) throw new Error('対象アカウントのスプレッドシートから実行してください。');
  var props = PropertiesService.getScriptProperties();
  if (props.getProperty('OWNER_EMAIL') && props.getProperty('OWNER_EMAIL') !== owner) {
    throw new Error('初期設定したアカウントと異なります。');
  }
  if (props.getProperty('SPREADSHEET_ID') && props.getProperty('SPREADSHEET_ID') !== book.getId()) {
    throw new Error('初期設定したスプレッドシートと異なります。');
  }
  props.setProperties({ OWNER_EMAIL: owner, SPREADSHEET_ID: book.getId() });
}

function assertOwner_() {
  var owner = PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL');
  var active = Session.getActiveUser().getEmail();
  var effective = Session.getEffectiveUser().getEmail();
  if (!owner) throw new Error('初期設定がありません。エディタで setup を実行してください。');
  if (!active || !effective) throw new Error('本人確認ができません。Googleからアカウント情報を取得できませんでした。');
  if (active !== owner || effective !== owner) throw new Error('初期設定したGoogleアカウントで開いてください。');
  return owner;
}

function openBook_() {
  return SpreadsheetApp.openById(PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID'));
}

function doGet(e) {
  assertOwner_();
  return HtmlService.createHtmlOutputFromFile(e && e.parameter && e.parameter.view === 'import' ? 'Import' : 'Index').setTitle('Gmailフィルタ管理')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function getAppState() {
  var owner = assertOwner_();
  var snapshots = [];
  var incomplete = 0;
  var invalid = 0;
  openBook_().getSheets().forEach(function (sheet) {
    if (sheet.getName().indexOf(SNAPSHOT_PREFIX_) !== 0) return;
    try {
      var meta = readMeta_(sheet, owner);
      if (meta.state !== 'complete') { incomplete++; return; }
      snapshots.push(snapshotInfo_(sheet, meta));
    } catch (error) { invalid++; }
  });
  snapshots.sort(function (a, b) {
    return b.completedAt.localeCompare(a.completedAt) || b.snapshotId.localeCompare(a.snapshotId);
  });
  return { version: APP_VERSION_, owner: owner, snapshots: snapshots, incomplete: incomplete, invalid: invalid };
}

/** Gmailには一切書き込まず、独立したシートに取り込む。 */
function importFilters() {
  var owner = assertOwner_();
  var startedAt = new Date().toISOString();
  var filterResponse = Gmail.Users.Settings.Filters.list('me');
  var labelResponse = Gmail.Users.Labels.list('me');
  var filters = responseArray_(filterResponse, 'filter');
  var labels = responseArray_(labelResponse, 'labels');
  validateRecords_(filters, labels);
  var labelMap = labelMap_(labels);
  var rows = filters.map(function (filter) {
    var display = describeFilter_(filter, labelMap);
    return ['filter', 'ID: ' + filter.id, '条件: ' + shorten_(display.criteria),
      '処理: ' + shorten_(display.actions), encode_(filter)];
  }).concat(labels.map(function (label) {
    return ['label', 'ID: ' + label.id, '', 'ラベル名: ' + shorten_(label.name || label.id), encode_(label)];
  }));
  // 読みやすい列にも固定接頭辞を付け、数式として解釈される入力を避ける。
  var total = 0;
  rows.forEach(function (row) {
    row.forEach(function (cell) {
      if (cell.length > 45000) throw new Error('保存できる長さを超えたフィルタがあります。省略せずに取り込みを中止しました。');
      total += cell.length;
    });
  });
  if (total > 4000000) throw new Error('取り込みデータがこの版の上限（400万文字）を超えています。');
  var uuid = Utilities.getUuid();
  var meta = { schema: SNAPSHOT_SCHEMA_, snapshotId: uuid, owner: owner, state: 'pending',
    startedAt: startedAt, completedAt: '', filterCount: filters.length, labelCount: labels.length,
    digest: digest_(rows.map(function (row) { return row[4]; })) };
  var book = openBook_();
  var name = SNAPSHOT_PREFIX_ + startedAt.replace(/[-:.TZ]/g, '') + '_' + uuid;
  var sheet = book.insertSheet(name);
  var publishing = false;
  try {
    if (sheet.getMaxRows() < rows.length + 2) sheet.insertRowsAfter(sheet.getMaxRows(), rows.length + 2 - sheet.getMaxRows());
    sheet.getRange('A1').setValue(encode_(meta));
    sheet.getRange(2, 1, 1, 5).setValues([SNAPSHOT_HEADERS_]);
    if (rows.length) sheet.getRange(3, 1, rows.length, 5).setValues(rows);
    sheet.setFrozenRows(2);
    sheet.setColumnWidth(1, 90);
    sheet.setColumnWidth(2, 160);
    sheet.setColumnWidth(3, 320);
    sheet.setColumnWidth(4, 320);
    sheet.setColumnWidth(5, 200);
    SpreadsheetApp.flush();
    var data = readData_(sheet, meta);
    // 完了フラグを立てる前に、読み出した全セルが書き込んだ内容と同一か検証する。
    if (JSON.stringify(data.rows) !== JSON.stringify(rows)) throw new Error('保存したデータが一致しません。');
    meta.state = 'complete';
    meta.completedAt = new Date().toISOString();
    publishing = true;
    sheet.getRange('A1').setValue(encode_(meta));
    SpreadsheetApp.flush();
    if (encode_(readMeta_(sheet, owner)) !== encode_(meta)) throw new Error('完了情報の確認に失敗しました。');
    return snapshotResult_(sheet, meta, data);
  } catch (error) {
    // 前回のシートは変更しない。完了直後の通信失敗は成功・失敗を決めつけない。
    if (publishing) throw new Error('取り込み完了を確認できませんでした。「保存済み一覧を再読込」で履歴を確認してください。');
    throw new Error('取り込みを完了できませんでした。前回分は残っています。詳細: ' + error.message);
  }
}

function loadSnapshot(sheetId) {
  var owner = assertOwner_();
  if (!Number.isInteger(sheetId) || sheetId < 0) throw new Error('取り込み履歴の指定が不正です。');
  var sheet = openBook_().getSheets().filter(function (candidate) { return candidate.getSheetId() === sheetId; })[0];
  if (!sheet || sheet.getName().indexOf(SNAPSHOT_PREFIX_) !== 0) throw new Error('取り込み履歴が見つかりません。');
  var meta = readMeta_(sheet, owner);
  if (meta.state !== 'complete') throw new Error('この取り込みは完了していません。');
  return snapshotResult_(sheet, meta, readData_(sheet, meta));
}

function encode_(value) { return 'json:' + JSON.stringify(value); }
function decode_(value) {
  if (typeof value !== 'string' || value.indexOf('json:') !== 0) throw new Error('保存形式が不正です。');
  return JSON.parse(value.slice(5));
}
function digest_(rawRecords) {
  return Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, JSON.stringify(rawRecords), Utilities.Charset.UTF_8)
    .map(function (byte) { return ('0' + ((byte + 256) % 256).toString(16)).slice(-2); }).join('');
}
function isObject_(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function ownValue_(object, key) { return Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined; }
function responseArray_(response, key) {
  if (!isObject_(response)) throw new Error('Gmailからの応答形式が不正です。');
  if (!Object.prototype.hasOwnProperty.call(response, key)) return [];
  if (!Array.isArray(response[key])) throw new Error('Gmailからの一覧形式が不正です。');
  return response[key];
}
function validateRecords_(filters, labels) {
  if (filters.length > 1000 || labels.length > 10000) throw new Error('一覧件数がこの版の上限を超えています。');
  [filters, labels].forEach(function (records, index) {
    var seen = Object.create(null);
    records.forEach(function (record) {
      if (!isObject_(record) || typeof record.id !== 'string' || !record.id || seen[record.id]) {
        throw new Error('IDのない項目または重複した項目があります。');
      }
      seen[record.id] = true;
      if (index === 0 && (!isObject_(record.criteria) || !isObject_(record.action))) throw new Error('フィルタの条件・処理が不正です。');
      if (index === 1 && typeof record.name !== 'string') throw new Error('ラベル名が不正です。');
      if (index === 0) {
        ['addLabelIds', 'removeLabelIds'].forEach(function (key) {
          if (record.action[key] !== undefined && (!Array.isArray(record.action[key]) || record.action[key].some(function (id) { return typeof id !== 'string'; }))) {
            throw new Error('フィルタのラベル指定が不正です。');
          }
        });
      }
    });
  });
}
function readMeta_(sheet, owner) {
  var range = sheet.getRange('A1');
  if (range.getFormula()) throw new Error('保存情報に数式が含まれています。');
  var meta = decode_(range.getValue());
  if (!isObject_(meta) || meta.schema !== SNAPSHOT_SCHEMA_ || meta.owner !== owner ||
      typeof meta.snapshotId !== 'string' || !meta.snapshotId ||
      !['pending', 'complete'].includes(meta.state) ||
      !Number.isInteger(meta.filterCount) || meta.filterCount < 0 || meta.filterCount > 1000 ||
      !Number.isInteger(meta.labelCount) || meta.labelCount < 0 || meta.labelCount > 10000 ||
      typeof meta.digest !== 'string' || !/^[a-f0-9]{64}$/.test(meta.digest) ||
      !validTime_(meta.startedAt) || (meta.state === 'complete' && !validTime_(meta.completedAt))) {
    throw new Error('取り込み履歴の情報が不正です。');
  }
  return meta;
}
function validTime_(value) { return typeof value === 'string' && /^\d{4}-\d\d-\d\dT/.test(value) && Number.isFinite(Date.parse(value)); }
function readData_(sheet, meta) {
  var count = meta.filterCount + meta.labelCount;
  if (sheet.getLastRow() !== count + 2) throw new Error('保存件数が一致しません。');
  var range = sheet.getRange(2, 1, count + 1, 5);
  if (range.getFormulas().some(function (row) { return row.some(Boolean); })) throw new Error('保存データに数式が含まれています。');
  var values = range.getValues();
  if (JSON.stringify(values.shift()) !== JSON.stringify(SNAPSHOT_HEADERS_)) throw new Error('列の構成が変更されています。');
  var filters = [], labels = [];
  values.forEach(function (row, index) {
    if (row[0] !== (index < meta.filterCount ? 'filter' : 'label')) throw new Error('保存データの種別が不正です。');
    var record = decode_(row[4]);
    if (row[0] === 'filter') filters.push(record); else labels.push(record);
  });
  if (digest_(values.map(function (row) { return row[4]; })) !== meta.digest) throw new Error('保存データが変更されています。別の履歴を選ぶか、Gmailから取り込み直してください。');
  validateRecords_(filters, labels);
  return { rows: values, filters: filters, labels: labels };
}
function snapshotInfo_(sheet, meta) {
  return { sheetId: sheet.getSheetId(), sheetName: sheet.getName(), snapshotId: meta.snapshotId,
    startedAt: meta.startedAt, completedAt: meta.completedAt, count: meta.filterCount };
}
function snapshotResult_(sheet, meta, data) {
  var labelMap = labelMap_(data.labels);
  return { info: snapshotInfo_(sheet, meta), filters: data.filters.map(function (filter) {
    var display = describeFilter_(filter, labelMap);
    return { id: filter.id, criteria: display.criteria, actions: display.actions, raw: filter };
  }) };
}
function labelMap_(labels) {
  var map = Object.create(null);
  labels.forEach(function (label) { map[label.id] = label.name; });
  return map;
}
function shorten_(value) { value = String(value); return value.length > 3000 ? value.slice(0, 3000) + '…（全文は保存データ）' : value; }
function describeFilter_(filter, labels) {
  var names = { from: 'From', to: 'To', subject: '件名', query: '含む条件・検索式', negatedQuery: '含まない条件',
    hasAttachment: '添付ファイルあり', excludeChats: 'チャットを除外', size: 'サイズ（バイト）', sizeComparison: 'サイズ比較' };
  var criteria = Object.keys(filter.criteria).map(function (key) {
    var value = filter.criteria[key];
    if (key === 'sizeComparison') value = ownValue_({ larger: 'より大きい', smaller: 'より小さい', unspecified: '指定なし' }, value) || value;
    if (typeof value === 'boolean') value = value ? 'はい' : 'いいえ';
    if (typeof value === 'object') value = JSON.stringify(value);
    return (ownValue_(names, key) || key) + ': ' + value;
  }).join('\n') || '条件指定なし';
  var add = { INBOX: '受信トレイに入れる', UNREAD: '未読にする', STARRED: 'スターを付ける', IMPORTANT: '重要にする', TRASH: '削除（ゴミ箱へ）', SPAM: '迷惑メールにする',
    CATEGORY_PERSONAL: 'カテゴリ：メイン', CATEGORY_SOCIAL: 'カテゴリ：ソーシャル', CATEGORY_PROMOTIONS: 'カテゴリ：プロモーション', CATEGORY_UPDATES: 'カテゴリ：新着', CATEGORY_FORUMS: 'カテゴリ：フォーラム' };
  var remove = { INBOX: '受信トレイをスキップ', UNREAD: '既読にする', STARRED: 'スターを外す', IMPORTANT: '重要にしない', SPAM: '迷惑メールにしない', TRASH: 'ゴミ箱から戻す' };
  var actions = [];
  (filter.action.addLabelIds || []).forEach(function (id) { actions.push(ownValue_(add, id) || 'ラベルを付ける: ' + (labels[id] || id)); });
  (filter.action.removeLabelIds || []).forEach(function (id) { actions.push(ownValue_(remove, id) || 'ラベルを外す: ' + (labels[id] || id)); });
  if (filter.action.forward) actions.push('転送: ' + filter.action.forward);
  Object.keys(filter.action).filter(function (key) { return !['addLabelIds', 'removeLabelIds', 'forward'].includes(key); })
    .forEach(function (key) { actions.push(key + ': ' + JSON.stringify(filter.action[key])); });
  return { criteria: criteria, actions: actions.join('\n') || '処理指定なし' };
}

/** Deployment diagnostics only: report each file's own declaration, not its expected value. */
function getModuleVersions() {
  assertOwner_();
  function htmlVersion(name, symbol) {
    try {
      var source = HtmlService.createHtmlOutputFromFile(name).getContent();
      var match = source.match(new RegExp("const " + symbol + " = '([^']+)';"));
      return match ? match[1] : null;
    } catch (error) { return null; }
  }
  return {
    expected: { 'Code.gs': '1.1.4', 'Rules.gs': '1.0.1', 'Manager.gs': '1.1.2', 'Restore.gs': '1.0.0', 'Index.html': '4.13', 'Import.html': '1.1' },
    actual: {
      'Code.gs': typeof CODE_MODULE_VERSION_ === 'string' ? CODE_MODULE_VERSION_ : null,
      'Rules.gs': typeof RULES_MODULE_VERSION_ === 'string' ? RULES_MODULE_VERSION_ : null,
      'Manager.gs': typeof MANAGER_MODULE_VERSION_ === 'string' ? MANAGER_MODULE_VERSION_ : null,
      'Restore.gs': typeof RESTORE_MODULE_VERSION_ === 'string' ? RESTORE_MODULE_VERSION_ : null,
      'Index.html': htmlVersion('Index', 'INDEX_MODULE_VERSION_'),
      'Import.html': htmlVersion('Import', 'IMPORT_MODULE_VERSION_')
    }
  };
}
