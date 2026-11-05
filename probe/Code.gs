/** エディタの関数一覧から実行する入口。Web実行は紐づくシートを取得できないため拒否する。 */
function setup() {
  setup_();
}

/** 初期設定本体。末尾 _ は google.script.run から呼べない。 */
function setup_() {
  var owner = Session.getEffectiveUser().getEmail();
  var book = SpreadsheetApp.getActiveSpreadsheet();
  if (!owner || !book) throw new Error('対象アカウントのスプレッドシートから実行してください。');
  var properties = PropertiesService.getScriptProperties();
  var previous = properties.getProperty('OWNER_EMAIL');
  if (previous && previous !== owner) throw new Error('初期設定したアカウントと異なります。');
  var previousBook = properties.getProperty('SPREADSHEET_ID');
  if (previousBook && previousBook !== book.getId()) throw new Error('初期設定したスプレッドシートと異なります。');
  properties.setProperties({ OWNER_EMAIL: owner, SPREADSHEET_ID: book.getId() });
  if (!book.getSheetByName('_接続検証')) book.insertSheet('_接続検証');
}

function assertOwner_() {
  var properties = PropertiesService.getScriptProperties();
  var owner = properties.getProperty('OWNER_EMAIL');
  var active = Session.getActiveUser().getEmail();
  var effective = Session.getEffectiveUser().getEmail();
  // 実行者が所有者というだけでは、画面を開いた本人の証明にならない。
  if (!owner) throw new Error('初期設定がありません。setup を実行してください。');
  if (!active || !effective) throw new Error('本人確認ができません。Googleからアカウント情報を取得できませんでした。');
  if (active !== owner || effective !== owner) {
    throw new Error('本人確認ができません。初期設定したGoogleアカウントで開いてください。');
  }
  return owner;
}

function doGet() {
  assertOwner_();
  return HtmlService.createHtmlOutputFromFile('Index')
    .setTitle('Gmailフィルタ 接続検証')
    .addMetaTag('viewport', 'width=device-width, initial-scale=1');
}

function checkConnection() {
  var owner = assertOwner_();
  return { account: owner, version: 'probe-2', time: new Date().toISOString() };
}

function checkSheet() {
  assertOwner_();
  var id = PropertiesService.getScriptProperties().getProperty('SPREADSHEET_ID');
  var sheet = SpreadsheetApp.openById(id).getSheetByName('_接続検証');
  if (!sheet) throw new Error('検証用シートがありません。setup を再実行してください。');
  // 検証ごとに追記し、固有IDで自分の書き込みを探す。共有セルのロックは不要。
  var token = Utilities.getUuid();
  sheet.appendRow(['接続検証 probe-2', new Date().toISOString(), token]);
  SpreadsheetApp.flush();
  var found = sheet.getRange('C:C').createTextFinder(token)
    .matchEntireCell(true).matchCase(true).useRegularExpression(false).findNext();
  if (!found || found.getValue() !== token) throw new Error('保存した値を確認できませんでした。');
  return { message: 'スプレッドシートへの保存・読み出し成功（probe-2）' };
}

function checkFilters() {
  assertOwner_();
  // この検証版では作成・削除・メール取得を一切呼ばない。
  var response = Gmail.Users.Settings.Filters.list('me');
  return { count: (response.filter || []).length };
}
