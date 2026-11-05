const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const code = fs.readFileSync('app/Code.gs', 'utf8');
const sample = { id: 'filter-1', criteria: { from: 'a@example.com', subject: '=IMPORTXML("x")', query: '{to:a to:b}', extra: { 保持: true } },
  action: { addLabelIds: ['Label_1'], removeLabelIds: ['INBOX', 'SPAM'], extraAction: ['future'] }, extraTop: 'unknown' };

function fixture(options = {}) {
  const calls = [], sheets = [], writes = [];
  const props = { OWNER_EMAIL: 'owner@example.com', SPREADSHEET_ID: 'book', ...options.properties };
  let sequence = 0, sheetSequence = 0, state = { fail: null, interleave: null };
  function fail(stage) { if (state.fail === stage) throw new Error('injected ' + stage); }
  function newSheet(name) {
    fail('insert');
    const cells = [], formulas = new Map();
    const sheetId = ++sheetSequence;
    const sheet = {
      cells, formulas, getName: () => name, getSheetId: () => sheetId,
      getMaxRows: () => 1000, insertRowsAfter: () => {},
      setFrozenRows: () => {}, setColumnWidth: () => {},
      getLastRow: () => cells.length,
      getRange(row, col, height = 1, width = 1) {
        if (row === 'A1') { row = 1; col = 1; }
        const read = () => Array.from({ length: height }, (_, r) => Array.from({ length: width }, (_, c) => cells[row - 1 + r]?.[col - 1 + c] ?? ''));
        return {
          setValue(value) {
            const isComplete = typeof value === 'string' && value.includes('"state":"complete"');
            fail(isComplete ? 'publish' : 'metadata');
            cells[row - 1] ||= [];
            cells[row - 1][col - 1] = value;
            if (isComplete) fail('publishAck');
          },
          setValues(values) {
            fail(row === 2 ? 'header' : 'data');
            for (let r = 0; r < height; r++) {
              cells[row - 1 + r] ||= [];
              for (let c = 0; c < width; c++) {
                cells[row - 1 + r][col - 1 + c] = values[r][c];
                writes.push(values[r][c]);
              }
            }
            if (row === 3 && state.interleave) { const callback = state.interleave; state.interleave = null; callback(); }
          },
          getValue: () => { fail('readMeta'); return read()[0][0]; },
          getValues: () => { fail('readData'); return read(); },
          getFormula: () => formulas.get(`${row},${col}`) || '',
          getFormulas: () => Array.from({ length: height }, (_, r) => Array.from({ length: width }, (_, c) => formulas.get(`${row+r},${col+c}`) || ''))
        };
      }
    };
    sheets.push(sheet);
    return sheet;
  }
  const book = { getId: () => 'book', insertSheet: newSheet, getSheets: () => sheets };
  const context = vm.createContext({
    Session: {
      getActiveUser: () => ({ getEmail: () => options.active ?? 'owner@example.com' }),
      getEffectiveUser: () => ({ getEmail: () => options.effective ?? 'owner@example.com' })
    },
    PropertiesService: { getScriptProperties: () => ({ getProperty: key => props[key], setProperties: value => Object.assign(props, value) }) },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => options.webContext ? null : book,
      openById: id => { calls.push('book'); assert.equal(id, 'book'); return book; },
      flush: () => fail('flush')
    },
    Utilities: {
      getUuid: () => `uuid-${++sequence}`,
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest: (algorithm, value, charset) => Array.from(crypto.createHash(algorithm).update(value, charset).digest())
    },
    Gmail: { Users: {
      Settings: { Filters: { list: id => { calls.push('filters.list'); assert.equal(id, 'me'); fail('filters'); return options.filterResponse ?? { filter: [structuredClone(sample)] }; } } },
      Labels: { list: id => { calls.push('labels.list'); assert.equal(id, 'me'); fail('labels'); return options.labelResponse ?? { labels: [{ id: 'Label_1', name: '買い物' }] }; } }
    } },
    HtmlService: { createHtmlOutputFromFile: () => { calls.push('html'); return { setTitle() { return this; }, addMetaTag() { return this; } }; } }
  });
  vm.runInContext(code, context);
  return { context, sheets, calls, writes, state, props };
}

for (const [name, options] of Object.entries({
  unconfigured: { properties: { OWNER_EMAIL: '' } }, unknown: { active: '' },
  other: { active: 'other@example.com' }, wrongExecutor: { effective: 'other@example.com' }
})) test(`denies ${name} before data access`, () => {
  const f = fixture(options);
  for (const call of [() => f.context.doGet(), () => f.context.getAppState(), () => f.context.importFilters(), () => f.context.loadSnapshot(1)]) assert.throws(call);
  assert.deepEqual(f.calls, []);
});

test('imports, preserves unknown fields, resolves labels, and reopens without Gmail access', () => {
  const f = fixture();
  const result = f.context.importFilters();
  assert.equal(result.info.count, 1);
  assert.equal(JSON.stringify(result.filters[0].raw), JSON.stringify(sample));
  assert.match(result.filters[0].actions, /買い物/);
  assert.match(result.filters[0].actions, /迷惑メールにしない/);
  f.calls.length = 0;
  assert.equal(f.context.getAppState().snapshots.length, 1);
  assert.equal(JSON.stringify(f.context.loadSnapshot(result.info.sheetId).filters), JSON.stringify(result.filters));
  assert.deepEqual(f.calls, ['book', 'book']);
});
test('zero filters and zero labels is a valid snapshot', () => {
  const f = fixture({ filterResponse: {}, labelResponse: {} });
  const result = f.context.importFilters();
  assert.equal(result.info.count, 0);
  assert.equal(f.context.loadSnapshot(result.info.sheetId).filters.length, 0);
});
test('repeat and interleaved imports have independent complete snapshots', () => {
  const f = fixture();
  let other;
  f.state.interleave = () => { other = f.context.importFilters(); };
  const result = f.context.importFilters();
  assert.notEqual(result.info.sheetId, other.info.sheetId);
  assert.equal(f.context.getAppState().snapshots.length, 2);
  for (const info of [result.info, other.info]) assert.equal(f.context.loadSnapshot(info.sheetId).info.count, 1);
});
test('formula-like and HTML-like strings remain inert and lossless', () => {
  for (const value of ['=1+1', '+abc', '-abc', '@test', "'apostrophe", '\n=1', '<img src=x onerror=alert(1)>', '日本語 😀']) {
    const filter = { id: value, criteria: { from: value }, action: { addLabelIds: ['Label_1'] } };
    const f = fixture({ filterResponse: { filter: [filter] }, labelResponse: { labels: [{ id: 'Label_1', name: value }] } });
    const result = f.context.importFilters();
    assert.equal(JSON.stringify(result.filters[0].raw), JSON.stringify(filter));
    assert.equal(f.writes.some(cell => /^[\s]*[=+@'\-]/.test(cell)), false);
    assert.ok(result.filters[0].actions.includes(value));
  }
});
test('unresolved label IDs and unknown nested data remain visible', () => {
  const f = fixture({ labelResponse: {} });
  const result = f.context.importFilters();
  assert.match(result.filters[0].actions, /Label_1/);
  assert.match(result.filters[0].criteria, /保持/);
});
for (const response of [{ filter: null }, { filter: {} }, { filter: [sample, sample] }, { filter: [{ id: 'x' }] }]) {
  test(`reject malformed API filter response ${JSON.stringify(response).slice(0,60)}`, () => {
    const f = fixture({ filterResponse: response }); assert.throws(() => f.context.importFilters()); assert.equal(f.sheets.length, 0);
  });
}
test('oversized raw record fails before creating a sheet', () => {
  const filter = structuredClone(sample); filter.extraTop = 'x'.repeat(45000);
  const f = fixture({ filterResponse: { filter: [filter] } });
  assert.throws(() => f.context.importFilters(), /長さ/); assert.equal(f.sheets.length, 0);
});
for (const stage of ['filters', 'labels', 'insert', 'metadata', 'header', 'data', 'flush', 'readData', 'publish']) {
  test(`failure at ${stage} preserves previous completed snapshot`, () => {
    const f = fixture(); const old = f.context.importFilters();
    f.state.fail = stage; assert.throws(() => f.context.importFilters()); f.state.fail = null;
    assert.equal(f.context.getAppState().snapshots.length, 1);
    assert.equal(f.context.loadSnapshot(old.info.sheetId).info.count, 1);
  });
}
test('publication acknowledgment failure instructs refresh; completed record remains discoverable', () => {
  const f = fixture(); f.state.fail = 'publishAck';
  assert.throws(() => f.context.importFilters(), /再読込/); f.state.fail = null;
  assert.equal(f.context.getAppState().snapshots.length, 1);
});
test('altered authoritative JSON is rejected by digest', () => {
  const f = fixture(); const result = f.context.importFilters();
  f.sheets[0].cells[2][4] = 'json:' + JSON.stringify({ ...sample, id: 'changed' });
  assert.throws(() => f.context.loadSnapshot(result.info.sheetId), /変更/);
});
test('missing and additional rows are rejected', () => {
  for (const extra of [true, false]) {
    const f = fixture(); const result = f.context.importFilters();
    if (extra) f.sheets[0].cells.push(['x']); else f.sheets[0].cells.pop();
    assert.throws(() => f.context.loadSnapshot(result.info.sheetId), /件数/);
  }
});
test('formulas in metadata or data are rejected', () => {
  for (const cell of ['1,1', '3,3']) {
    const f = fixture(); const result = f.context.importFilters();
    f.sheets[0].formulas.set(cell, '=1');
    assert.throws(() => f.context.loadSnapshot(result.info.sheetId), /数式/);
  }
});
test('invalid or wrong-owner metadata is not offered as completed', () => {
  for (const patch of [{ owner: 'other@example.com' }, { schema: 99 }, { filterCount: -1 }, { state: 'pending' }]) {
    const f = fixture(); const result = f.context.importFilters();
    const meta = JSON.parse(f.sheets[0].cells[0][0].slice(5));
    f.sheets[0].cells[0][0] = 'json:' + JSON.stringify({ ...meta, ...patch });
    assert.equal(f.context.getAppState().snapshots.length, 0);
    assert.throws(() => f.context.loadSnapshot(result.info.sheetId));
  }
});
test('sheet selector accepts only integer sheet IDs within configured book', () => {
  const f = fixture(); f.context.importFilters();
  for (const id of ['1', -1, 1.2, null, 999]) assert.throws(() => f.context.loadSnapshot(id));
});
test('setup preserves compatibility, refuses rebinding and web initialization', () => {
  const f = fixture(); f.context.setup(); assert.equal(f.props.SPREADSHEET_ID, 'book');
  assert.throws(() => fixture({ webContext: true }).context.setup());
  assert.throws(() => fixture({ properties: { OWNER_EMAIL: 'other@example.com' } }).context.setup());
  assert.throws(() => fixture({ properties: { SPREADSHEET_ID: 'other-book' } }).context.setup());
});
test('only list methods and no message-access scopes are used', () => {
  const methods = code.match(/Gmail\.Users\.[\w.]+\(/g);
  assert.deepEqual(methods, ['Gmail.Users.Settings.Filters.list(', 'Gmail.Users.Labels.list(']);
  const manifest = JSON.parse(fs.readFileSync('app/appsscript.json', 'utf8'));
  assert.deepEqual(manifest.webapp, { access: 'MYSELF', executeAs: 'USER_DEPLOYING' });
  assert.deepEqual(manifest.oauthScopes.filter(s => s.includes('gmail')), ['https://www.googleapis.com/auth/gmail.settings.basic', 'https://www.googleapis.com/auth/gmail.labels']);
});
test('client script parses and uses no innerHTML', () => {
  const html = fs.readFileSync('app/Index.html', 'utf8');
  new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
  assert.equal(html.includes('innerHTML'), false);
});
