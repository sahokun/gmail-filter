const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const code = fs.readFileSync('probe/Code.gs', 'utf8');

function fixture(options = {}) {
  let calls = [], rows = [], tokenSequence = 0;
  const properties = { OWNER_EMAIL: 'owner@example.com', SPREADSHEET_ID: 'book', ...options.properties };
  const sheet = {
    appendRow: row => {
      if (options.writeError) throw new Error('write failure');
      rows.push(row);
      if (options.interleaved) rows.push(['another request', 'time', 'other-token']);
    },
    getRange: range => {
      assert.equal(range, 'C:C');
      return { createTextFinder: token => ({
        matchEntireCell(v) { assert.equal(v, true); return this; },
        matchCase(v) { assert.equal(v, true); return this; },
        useRegularExpression(v) { assert.equal(v, false); return this; },
        findNext() {
          if (options.notFound) return null;
          const row = rows.find(row => row[2] === token);
          return row ? { getValue: () => options.mismatch ? 'wrong' : row[2] } : null;
        }
      }) };
    }
  };
  const book = { getId: () => 'book', getSheetByName: () => options.missingSheet ? null : sheet, insertSheet: () => {} };
  const context = vm.createContext({
    Session: {
      getActiveUser: () => ({ getEmail: () => options.active ?? 'owner@example.com' }),
      getEffectiveUser: () => ({ getEmail: () => options.effective ?? 'owner@example.com' })
    },
    PropertiesService: { getScriptProperties: () => ({
      getProperty: key => properties[key], setProperties: data => Object.assign(properties, data)
    }) },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => options.webContext ? null : book,
      openById: id => { calls.push('sheet'); assert.equal(id, 'book'); return book; }, flush: () => {}
    },
    Utilities: { getUuid: () => 'random-token-' + (++tokenSequence) },
    Gmail: { Users: { Settings: { Filters: { list: user => {
      calls.push('gmail'); assert.equal(user, 'me');
      if (options.gmailError) throw new Error('API failure');
      return options.gmailResponse || {};
    } } } } },
    HtmlService: { createHtmlOutputFromFile: () => { calls.push('html'); return { setTitle() { return this; }, addMetaTag() { return this; } }; } }
  });
  vm.runInContext(code, context);
  return { context, calls, properties, rows };
}

for (const [name, options] of Object.entries({
  unconfigured: { properties: { OWNER_EMAIL: '' } },
  unknownIdentity: { active: '' },
  otherVisitor: { active: 'other@example.com' },
  wrongExecutor: { effective: 'other@example.com' }
})) {
  test(`all entry points reject ${name} before service access`, () => {
    const f = fixture(options);
    for (const method of ['doGet', 'checkConnection', 'checkSheet', 'checkFilters']) assert.throws(() => f.context[method]());
    assert.deepEqual(f.calls, []);
  });
}
test('owner gets JSON-safe connection info and page', () => {
  const f = fixture();
  assert.equal(f.context.checkConnection().account, 'owner@example.com');
  assert.doesNotThrow(() => JSON.stringify(f.context.checkConnection()));
  f.context.doGet();
});
test('repeated checks retain distinct records without a lock service', () => {
  const f = fixture();
  for (let i = 0; i < 3; i++) assert.match(f.context.checkSheet().message, /成功/);
  assert.equal(f.rows.length, 3);
  assert.equal(new Set(f.rows.map(row => row[2])).size, 3);
});
test('finds its own record when another request appends before reading', () => {
  const f = fixture({ interleaved: true });
  assert.match(f.context.checkSheet().message, /成功/);
  assert.equal(f.rows.length, 2);
});
for (const options of [{ mismatch: true }, { notFound: true }, { missingSheet: true }, { writeError: true }]) {
  test(`sheet failure does not report success ${JSON.stringify(options)}`, () => {
    assert.throws(() => fixture(options).context.checkSheet());
  });
}
test('filter count handles empty and populated responses, returns no contents', () => {
  assert.equal(fixture().context.checkFilters().count, 0);
  const result = fixture({ gmailResponse: { filter: [{ criteria: 'private' }] } }).context.checkFilters();
  assert.equal(JSON.stringify(result), '{"count":1}');
});
test('Gmail failure does not become a false success', () => {
  assert.throws(() => fixture({ gmailError: true }).context.checkFilters(), /API failure/);
});
test('setup refuses account or spreadsheet rebinding', () => {
  assert.throws(() => fixture({ properties: { OWNER_EMAIL: 'other@example.com' } }).context.setup_());
  assert.throws(() => fixture({ properties: { SPREADSHEET_ID: 'other-book' } }).context.setup_());
});
test('editor setup entry initializes an unconfigured project', () => {
  const f = fixture({ properties: { OWNER_EMAIL: '', SPREADSHEET_ID: '' } });
  f.context.setup();
  assert.equal(f.properties.OWNER_EMAIL, 'owner@example.com');
  assert.equal(f.properties.SPREADSHEET_ID, 'book');
});
test('setup entry rejects web context before changing configuration', () => {
  const f = fixture({ webContext: true, properties: { OWNER_EMAIL: '', SPREADSHEET_ID: '' } });
  assert.throws(() => f.context.setup(), /スプレッドシートから/);
  assert.equal(f.properties.OWNER_EMAIL, '');
  assert.equal(f.properties.SPREADSHEET_ID, '');
});
test('manifest restricts deployment and contains no message access scope', () => {
  const manifest = JSON.parse(fs.readFileSync('probe/appsscript.json', 'utf8'));
  assert.deepEqual(manifest.webapp, { access: 'MYSELF', executeAs: 'USER_DEPLOYING' });
  assert.deepEqual(manifest.oauthScopes.filter(s => s.includes('gmail')), ['https://www.googleapis.com/auth/gmail.settings.basic']);
});
test('client JavaScript parses', () => {
  const html = fs.readFileSync('probe/Index.html', 'utf8');
  new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
});
