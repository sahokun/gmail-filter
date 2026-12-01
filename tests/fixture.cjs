const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const crypto = require('node:crypto');
const code = ['Code.gs','Rules.gs','Manager.gs','Restore.gs'].map(name => fs.readFileSync('app/' + name, 'utf8')).join('\n');
const sample = { id: 'filter-1', criteria: { from: 'a@example.com', subject: '=IMPORTXML("x")', query: '{to:a to:b}', extra: { 保持: true } },
  action: { addLabelIds: ['Label_1'], removeLabelIds: ['INBOX', 'SPAM'], extraAction: ['future'] }, extraTop: 'unknown' };

function fixture(options = {}) {
  const calls = [], sheets = [], writes = [];
  const props = { OWNER_EMAIL: 'owner@example.com', SPREADSHEET_ID: 'book', ...options.properties };
  let sequence = 0, sheetSequence = 0, state = { fail: null, interleave: null };
  const remote = structuredClone(options.filters || []);
  const labels = options.labels || [{ id: 'Label_1', name: '買い物', type: 'user' }];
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
            calls.push("sheet.setValue");
            if (state.fail === 'journalCommit' && name === '_管理履歴') throw new Error('journal commit failed');
            const isComplete = typeof value === 'string' && value.includes('"state":"complete"');
            fail(isComplete ? 'publish' : 'metadata');
            cells[row - 1] ||= [];
            cells[row - 1][col - 1] = value;
            if (isComplete) fail('publishAck');
          },
          setValues(values) {
            calls.push("sheet.setValues");
            fail(row === 2 ? 'header' : 'data');
            if (state.fail === 'journalWrite' && name === '_管理履歴') throw new Error('journal write failed');
            for (let r = 0; r < height; r++) {
              if (name === '_管理履歴' && r === height - 1 && state.fail === 'journalCommit') throw new Error('journal commit failed');
              cells[row - 1 + r] ||= [];
              for (let c = 0; c < width; c++) {
                cells[row - 1 + r][col - 1 + c] = values[r][c];
                writes.push(values[r][c]);
              }
            }
            if (row === 3 && state.interleave) { const callback = state.interleave; state.interleave = null; callback(); }
          },
          getValue: () => { calls.push('sheet.getValue'); fail('readMeta'); return read()[0][0]; },
          getValues: () => { calls.push('sheet.getValues'); fail('readData'); const result = read();
            if (name === '_管理履歴' && state.fail === 'journalReadback' && result[0]?.[0]?.includes('json:')) {
              const head=props.MANAGER_HEAD&&JSON.parse(props.MANAGER_HEAD);
              if (!head || row > head.row) result[result.length-1][0]='corrupt';
            }
            return result; },
          getFormula: () => formulas.get(`${row},${col}`) || '',
          getFormulas: () => Array.from({ length: height }, (_, r) => Array.from({ length: width }, (_, c) => formulas.get(`${row+r},${col+c}`) || ''))
        };
      }
    };
    sheets.push(sheet);
    return sheet;
  }
  const book = { getId: () => 'book', insertSheet: newSheet, getSheets: () => { calls.push('book.getSheets'); return sheets; } };
  const context = vm.createContext({
    Session: {
      getActiveUser: () => ({ getEmail: () => options.active ?? 'owner@example.com' }),
      getEffectiveUser: () => ({ getEmail: () => options.effective ?? 'owner@example.com' })
    },
    // MANAGER_HEAD failures: pointer/pointerAck. MANAGER_INFLIGHT failures: marker (before store), markerAck (stored, then throws), markerLost (silently not stored).
    PropertiesService: { getScriptProperties: () => ({ getProperty: key => { if(key==='MANAGER_HEAD'||key==='MANAGER_INFLIGHT')calls.push('props.get:'+key); return props[key]; }, setProperties: value => Object.assign(props, value),
      setProperty: (key,value) => { calls.push('props.set:'+key); const stage=key==='MANAGER_INFLIGHT'?'marker':'pointer'; fail(stage); if(state.fail!=='markerLost'||key!=='MANAGER_INFLIGHT')props[key] = value; fail(stage+'Ack'); } }) },
    SpreadsheetApp: {
      getActiveSpreadsheet: () => options.webContext ? null : book,
      openById: id => { calls.push('book'); assert.equal(id, 'book'); return book; },
      flush: () => { calls.push('sheet.flush'); fail('flush'); }
    },
    Utilities: {
      getUuid: () => `uuid-${++sequence}`,
      DigestAlgorithm: { SHA_256: 'sha256' }, Charset: { UTF_8: 'utf8' },
      computeDigest: (algorithm, value, charset) => Array.from(crypto.createHash(algorithm).update(value, charset).digest())
    },
    LockService: { getScriptLock: () => ({ tryLock: () => !state.locked, releaseLock: () => {} }) },
    Gmail: { Users: {
      Settings: { Filters: {
        list: id => { calls.push('filters.list'); fail('filters'); return { filter: structuredClone(remote) }; },
        create: (body, id) => { calls.push('filters.create'); fail('create'); if (state.rejectDuplicateCriteria && remote.some(f => context.canonical_(f.criteria) === context.canonical_(body.criteria))) throw new Error('Filter already exists'); const f = { ...structuredClone(body), id: 'created-' + (++sequence) }; remote.push(f); if (state.afterCreate) state.afterCreate(); fail('createAck'); return structuredClone(f); },
        remove: (id, filterId) => { calls.push('filters.remove'); fail('remove'); const index = remote.findIndex(f => f.id === filterId); if (index < 0) throw new Error('not found'); remote.splice(index,1); fail('removeAck'); }
      }, ForwardingAddresses: { list: () => { fail('forwards'); return { forwardingAddresses: [{ forwardingEmail: 'verified@example.com', verificationStatus: 'accepted' }] }; } } },
      Labels: { list: () => { calls.push('labels.list'); fail('labels'); return { labels: structuredClone(labels) }; } }
    } },
    HtmlService: { createHtmlOutputFromFile: name => { calls.push('html'); return { getContent() { return options.html?.[name] ?? fs.readFileSync('app/'+name+'.html','utf8'); }, setTitle() { return this; }, addMetaTag() { return this; } }; } }
  });
  vm.runInContext(code, context);
  return { context, sheets, calls, writes, state, props, remote, labels };
}

module.exports = { fixture };
