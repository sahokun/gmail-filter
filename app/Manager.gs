var MANAGER_MODULE_VERSION_ = '1.2.0';
var MANAGER_SCHEMA_ = 1;
var MANAGER_SHEET_ = '_管理履歴';
var MANAGER_POINTER_ = 'MANAGER_HEAD';
var MANAGER_INFLIGHT_ = 'MANAGER_INFLIGHT';
var APPLY_BATCH_LIMIT_ = 3;
var APPLY_START_BUDGET_MS_ = 15000;

function managerLock_(fn) {
  assertOwner_();
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(1500)) throw new Error('別の保存・反映が実行中です。少し待って再読込してください。');
  try { return fn(); } finally { lock.releaseLock(); }
}
// Handles are reused only within one locked invocation; never cache data or append positions.
function workspaceBook_(io) {
  if (!io) return openBook_();
  return io.book || (io.book = openBook_());
}
function workspaceSheets_(book, io) {
  if (!io) return book.getSheets();
  return io.sheets || (io.sheets = book.getSheets());
}
function readWorkspace_(io) {
  var props = PropertiesService.getScriptProperties();
  var pointer = props.getProperty(MANAGER_POINTER_);
  if (!pointer) return null;
  var p = JSON.parse(pointer), book = workspaceBook_(io);
  var sheet = workspaceSheets_(book, io).filter(function (s) { return s.getSheetId() === p.sheetId; })[0];
  if (!sheet || !Number.isInteger(p.row) || p.row < 1 || !Number.isInteger(p.count) || p.count < 1 || p.count > 1400) throw new Error('管理履歴の参照が不正です。');
  var range = sheet.getRange(p.row, 1, p.count + 2, 1);
  if (range.getFormulas().some(function (r) { return r.some(Boolean); })) throw new Error('管理履歴に数式が含まれています。');
  var rows = range.getValues(), meta = decode_(rows[0][0]), commit = decode_(rows[rows.length - 1][0]);
  var chunks = rows.slice(1, -1).map(function (r) { return decode_(r[0]); });
  if (meta.revision !== p.revision || commit.revision !== p.revision || commit.digest !== meta.digest || digest_(chunks) !== meta.digest) throw new Error('管理履歴が破損しています。Gmailへの反映を停止しました。');
  var state = JSON.parse(chunks.join(''));
  if (state.schema !== MANAGER_SCHEMA_ || state.owner !== assertOwner_() || state.revision !== p.revision) throw new Error('管理履歴の所有者または形式が不正です。');
  return mergeInflightMarker_(state, props.getProperty(MANAGER_INFLIGHT_));
}
/**
 * 実行前の記録（MANAGER_INFLIGHT）を、保存済みの状態に重ねる。
 * 記録はGmail操作の直前に書き、結果の保存でrevisionが進むと古くなる。削除はしない。
 * @param {Object} state 読み戻して検証済みの管理状態。
 * @param {?string} raw Script Propertiesの記録。
 * @return {Object} 実行中の操作を反映した管理状態。
 * @throws {Error} 同じrevision・runに対する記録が保存済みの位置と一致しないとき。
 */
function mergeInflightMarker_(state, raw) {
  if (!raw) return state;
  var marker;
  try { marker = JSON.parse(raw); } catch (error) { throw new Error('実行前の記録を読み取れません。Gmailへの反映を停止しました。'); }
  if (!isObject_(marker)) throw new Error('実行前の記録を読み取れません。Gmailへの反映を停止しました。');
  var run = state.run;
  if (marker.revision !== state.revision || !run || marker.runId !== run.id) return state;
  // A current marker is written only while the saved run has no in-flight operation at this position.
  if (marker.index !== run.index || run.inflight || typeof marker.startedAt !== 'string') throw new Error('実行前の記録と管理履歴が一致しません。Gmailへの反映を停止しました。');
  run.inflight = { index: marker.index, startedAt: marker.startedAt }; run.status = 'running';
  return state;
}
/**
 * Gmail操作の直前に、実行中の操作を示す小さな記録を書き、読み戻して確認する。
 * 管理履歴の全体保存は操作後の結果保存だけで行う。
 * @param {Object} state run.inflightを設定済みの管理状態（revisionは保存済みの値）。
 * @throws {Error} 記録を保存・確認できないとき。このときGmail操作を発行してはならない。
 */
function writeInflightMarker_(state) {
  var run = state.run;
  var marker = JSON.stringify({ runId: run.id, revision: state.revision, index: run.inflight.index, startedAt: run.inflight.startedAt });
  var props = PropertiesService.getScriptProperties();
  props.setProperty(MANAGER_INFLIGHT_, marker);
  if (props.getProperty(MANAGER_INFLIGHT_) !== marker) throw new Error('実行前の記録を確認できません。Gmailは変更していません。再読込してください。');
}
function writeWorkspace_(state, io) {
  state.revision++;
  state.updatedAt = new Date().toISOString();
  var json = JSON.stringify(state);
  if (json.length > 8000000) throw new Error('管理データが保存上限を超えました。');
  var chunks = [];
  for (var i = 0; i < json.length; i += 6000) chunks.push(json.slice(i, i + 6000));
  var digest = digest_(chunks), book = workspaceBook_(io);
  var sheet = workspaceSheets_(book, io).filter(function (s) { return s.getName() === MANAGER_SHEET_; })[0];
  if (!sheet) { sheet = book.insertSheet(MANAGER_SHEET_); if (io) io.sheets = null; }
  var row = sheet.getLastRow() + 1;
  var meta = { revision: state.revision, count: chunks.length, digest: digest, date: state.updatedAt };
  // One batch retains the existing record layout. MANAGER_HEAD remains the publication boundary.
  var values = [[encode_(meta)]].concat(chunks.map(function (c) { return [encode_(c)]; }),
    [[encode_({ revision: state.revision, digest: digest })]]);
  var last = row + values.length - 1;
  var maxRows = sheet.getMaxRows();
  if (maxRows < last) sheet.insertRowsAfter(maxRows, last - maxRows);
  var range = sheet.getRange(row, 1, values.length, 1);
  range.setValues(values);
  SpreadsheetApp.flush();
  if (canonical_(range.getValues()) !== canonical_(values)) throw new Error('管理データの保存確認に失敗しました。');
  // The pointer is published only after full readback. No Gmail call may follow a failed publication.
  var pointer = JSON.stringify({ sheetId: sheet.getSheetId(), row: row, count: chunks.length, revision: state.revision });
  var props = PropertiesService.getScriptProperties();
  props.setProperty(MANAGER_POINTER_, pointer);
  if (props.getProperty(MANAGER_POINTER_) !== pointer) throw new Error('保存状態を確認できません。再読込してください。');
}
function liveFilters_() {
  var filters = responseArray_(Gmail.Users.Settings.Filters.list('me'), 'filter');
  validateRecords_(filters, []); return filters;
}
function liveSettings_() {
  var filters = liveFilters_(), labels = responseArray_(Gmail.Users.Labels.list('me'), 'labels');
  validateRecords_(filters, labels);
  var forwards = [], forwardError = '';
  try {
    forwards = responseArray_(Gmail.Users.Settings.ForwardingAddresses.list('me'), 'forwardingAddresses')
      .filter(function (f) { return f.verificationStatus === 'accepted'; }).map(function (f) { return f.forwardingEmail; });
  } catch (error) { forwardError = '転送先一覧を取得できません。新しい転送設定は利用できません。'; }
  return { filters: filters, labels: labels, forwards: forwards, forwardError: forwardError };
}
function requireRevision_(request, state) {
  if (!state) throw new Error('先に管理を開始してください。');
  if (!isObject_(request) || request.revision !== state.revision) throw new Error('別の画面または前の操作で更新されています。再読込してから操作してください。');
}
function editable_(state) {
  if (state.run && state.run.status !== 'complete') throw new Error('反映が未完了です。再開または現在の状態を確認してください。');
}
function workspaceView_(state) {
  if (!state) return { initialized: false, version: 'manager-4', owner: assertOwner_() };
  var view = clone_(state); view.initialized = true; view.version = 'manager-4'; view.storageVersion = 'batch-1'; view.recoveryVersion = 'replace-2';
  view.duplicateGroups = duplicateGroups_(state.baseline.map(function (f) { return { id: f.id, body: f }; }));
  view.legacyExclusionCount = state.rules.filter(function (r) { return r.unwanted === true; }).length;
  view.dirty = canonical_(state.rules) !== canonical_(state.appliedRules) || state.optimize !== state.appliedOptimize;
  if (state.run) {
    var duplicateInfo = duplicateReplacement_(state, true);
    view.duplicateReplacement = duplicateInfo && duplicateInfo.candidate || null;
    view.duplicateRecoveryReason = duplicateInfo && duplicateInfo.reason || '';
    view.progress = { done: state.run.index, total: state.run.operations.length, status: state.run.status, error: state.run.error || '', inflight: state.run.inflight };
  }
  return view;
}
function getWorkspace() { return managerLock_(function () { return workspaceView_(readWorkspace_()); }); }
function initializeWorkspace() {
  return managerLock_(function () {
    var current = readWorkspace_();
    if (current) return workspaceView_(current);
    var live = liveSettings_();
    var state = { schema: MANAGER_SCHEMA_, owner: assertOwner_(), revision: 0, baseline: live.filters,
      labels: live.labels, forwards: live.forwards, forwardError: live.forwardError,
      rules: live.filters.map(importedRule_), optimize: false, appliedOptimize: false, preview: null, run: null };
    state.appliedRules = clone_(state.rules);
    writeWorkspace_(state); return workspaceView_(state);
  });
}
function saveDraft(request) {
  return managerLock_(function () {
    var state = readWorkspace_(); requireRevision_(request, state); editable_(state);
    var rules = clone_(request.rules);
    if ((request.convertIds && request.convertIds.length) || request.optimize === true) throw new Error('旧版の画面からの操作です。ページを開き直してください。フィルタは個別管理します。');
    validateRules_(rules, state);
    state.rules = rules; state.optimize = false; state.preview = null;
    // Compiler limits must fail at save, before a run is started.
    compileRules_(state);
    writeWorkspace_(state); return workspaceView_(state);
  });
}
function discardDraft(request) {
  return managerLock_(function () {
    var state = readWorkspace_(); requireRevision_(request, state); editable_(state);
    state.rules = clone_(state.appliedRules); state.optimize = state.appliedOptimize; state.preview = null;
    writeWorkspace_(state); return workspaceView_(state);
  });
}
function refreshWorkspace(request) {
  return managerLock_(function () {
    var state = readWorkspace_(); requireRevision_(request, state); editable_(state);
    if (request.discard === true) {
      state.rules = clone_(state.appliedRules); state.optimize = state.appliedOptimize;
    }
    var live = liveSettings_();
    var unchanged = remoteFingerprint_(live.filters) === remoteFingerprint_(state.baseline);
    if (!unchanged) {
      if (request.discard !== true && canonical_(state.rules) !== canonical_(state.appliedRules)) throw new Error('Gmail側の変更と下書きがあります。下書きは保持しています。「Gmail変更を確認」で下書きを残して取り込み、競合するルールだけ選んでください。');
      var remote = Object.create(null); live.filters.forEach(function (f) { remote[f.id] = f; });
      var old = Object.create(null); state.baseline.forEach(function (f) { old[f.id] = f; });
      // Preserve stable IDs and allowlist grouping for every unchanged physical binding.
      var retained = state.appliedRules.filter(function (r) {
        return r.sourceIds.length && r.sourceIds.every(function (id) { return remote[id] && old[id] && signature_(remote[id]) === signature_(old[id]); });
      });
      var retainedIds = new Set(); retained.forEach(function (r) { r.sourceIds.forEach(function (id) { retainedIds.add(id); }); });
      state.rules = clone_(retained).concat(live.filters.filter(function (f) { return !retainedIds.has(f.id); }).map(importedRule_));
      state.appliedRules = clone_(state.rules); state.baseline = live.filters;
      // Preserve grouping of untouched logical rules after an unrelated external edit.
      state.optimize = state.appliedOptimize;
    }
    state.labels = live.labels; state.forwards = live.forwards; state.forwardError = live.forwardError; state.preview = null;
    writeWorkspace_(state); return workspaceView_(state);
  });
}
function previewApply(request) {
  return managerLock_(function () {
    var state = readWorkspace_(); requireRevision_(request, state); editable_(state);
    var live = liveSettings_();
    if (remoteFingerprint_(live.filters) !== remoteFingerprint_(state.baseline)) throw new Error('Gmail側の設定が変わっています。下書きは保持しています。「Gmail変更を確認」から確認してください。');
    // Validate all changed payloads against fresh labels and forwarding verification, not stale UI data.
    state.labels = live.labels; state.forwards = live.forwards; state.forwardError = live.forwardError;
    state.optimize = false;
    var plan = buildPlan_(state);
    plan.creates.forEach(function (entry) { validateBody_(entry.body, live.labels, live.forwards); });
    plan.duplicateCheck = duplicatePreview_(state, plan);
    plan.version = 'manager-4'; plan.token = Utilities.getUuid(); plan.createdAt = new Date().toISOString();
    state.preview = plan; writeWorkspace_(state); return workspaceView_(state);
  });
}
function startApply(request) {
  return managerLock_(function () {
    var state = readWorkspace_(); requireRevision_(request, state); editable_(state);
    if (!state.preview || state.preview.version !== 'manager-4' || request.token !== state.preview.token) throw new Error('変更プレビューを作り直してください。');
    if (remoteFingerprint_(liveFilters_()) !== remoteFingerprint_(state.baseline)) throw new Error('プレビュー後にGmail側の設定が変わりました。反映していません。');
    var plan = state.preview;
    state.run = { id: Utilities.getUuid(), status: 'running', index: 0, inflight: null, error: '',
      expected: clone_(state.baseline), bindings: clone_(plan.keep),
      operations: plan.creates.map(function (e) { return { type: 'create', body: e.body, ruleIds: e.ruleIds }; })
        .concat(plan.deletes.map(function (f) { return { type: 'delete', id: f.id, body: payload_(f) }; })) };
    writeWorkspace_(state); return workspaceView_(state);
  });
}
function finishRun_(state) {
  var run = state.run;
  state.baseline = clone_(run.expected);
  state.rules.forEach(function (r) { delete r.unwanted; r.sourceIds = run.bindings.filter(function (b) { return b.ruleIds.includes(r.id); }).map(function (b) { return b.id; }); });
  state.appliedRules = clone_(state.rules); state.appliedOptimize = state.optimize;
  state.preview = null; run.status = 'complete'; run.error = ''; run.inflight = null;
}
function acceptOperation_(state, op, created) {
  var run = state.run;
  if (op.type === 'create') {
    run.expected.push(created); run.bindings.push({ id: created.id, body: payload_(created), ruleIds: op.ruleIds });
  } else run.expected = run.expected.filter(function (f) { return f.id !== op.id; });
  run.index++; run.inflight = null; run.error = ''; run.status = 'running';
}
/** Reconcile only the observed create/list omission for a confirmed ordinary-rule creation. */
function runExpectedMatches_(state, live) {
  var run = state.run;
  if (remoteFingerprint_(live) === remoteFingerprint_(run.expected)) return true;
  var proposed = clone_(run.expected), updates = [];
  proposed.forEach(function (expected, index) {
    var actuals = live.filter(function (f) { return f.id === expected.id; });
    if (actuals.length !== 1 || signature_(actuals[0]) === signature_(expected)) return;
    var action = expected.action || {}, add = action.addLabelIds || [], remove = action.removeLabelIds || [];
    if (!add.includes('TRASH') || add.includes('INBOX') || remove.includes('TRASH') || !remove.includes('INBOX')) return;
    var bindings = run.bindings.filter(function (b) { return b.id === expected.id; });
    if (bindings.length !== 1 || bindings[0].ruleIds.length !== 1) return;
    var binding = bindings[0], id = binding.ruleIds[0];
    if (run.bindings.filter(function (b) { return b.ruleIds.includes(id); }).length !== 1) return;
    var rules = state.rules.filter(function (r) { return r.id === id && r.kind === 'filter'; });
    var completed = run.operations.slice(0, run.index).filter(function (op) {
      return op.type === 'create' && op.ruleIds.length === 1 && op.ruleIds[0] === id && signature_(op.body) === signature_(expected);
    });
    if (completed.length !== 1 || rules.length !== 1 || signature_(rules[0].body) !== signature_(expected) || signature_(binding.body) !== signature_(expected)) return;
    var normalized = clone_(expected);
    normalized.action.removeLabelIds = remove.filter(function (label) { return label !== 'INBOX'; });
    if (signature_(normalized) !== signature_(actuals[0])) return;
    proposed[index] = clone_(actuals[0]);
    updates.push({ binding: binding, rule: rules[0], body: payload_(actuals[0]) });
  });
  // Do not adopt even a recognized difference if ANY other difference remains.
  if (!updates.length || remoteFingerprint_(live) !== remoteFingerprint_(proposed)) return false;
  run.expected = proposed;
  updates.forEach(function (update) { update.binding.body = clone_(update.body); update.rule.body = clone_(update.body); });
  return true;
}
/** May reconcile acknowledged absence, but never issues a Gmail mutation. */
function inspectApplyStatus(request) {
  return managerLock_(function () {
    var state = readWorkspace_(); requireRevision_(request, state);
    var run = state.run;
    if (!run || run.id !== request.runId) throw new Error('反映処理が見つかりません。');
    if (run.status === 'complete') return workspaceView_(state);
    if (run.inflight) return inspectRecovery_(state);
    if (!runExpectedMatches_(state, liveFilters_())) {
      run.status = 'conflict'; run.error = 'Gmail側に予定外の変更があります。後続の変更は停止しています。';
    } else {
      run.status = 'running'; run.error = '現在の状態が予定と一致しています。「反映を続ける」で再開できます。';
    }
    writeWorkspace_(state); return workspaceView_(state);
  });
}
function continueApply(request) {
  var started = Date.now(), batch = request && request.responseMode === 'batch-v2';
  var timing = { readMs: 0, gmailCheckMs: 0, gmailCheckCount: 0, markerMs: 0, saveMs: 0, gmailMutationMs: 0, responseMs: 0,
    baseIndex: null, completedOperations: 0, phase: 'operations' };
  function measured(key, fn) { var at = Date.now(); try { return fn(); } finally { timing[key] += Date.now() - at; } }
  var result = managerLock_(function () {
    var io = {};
    function save() { return measured('saveMs', function () { writeWorkspace_(state, io); }); }
    function fullView() { return measured('responseMs', function () { return workspaceView_(state); }); }
    var state = measured('readMs', function () { return readWorkspace_(io); }); requireRevision_(request, state);
    var run = state.run;
    if (!run || run.id !== request.runId) throw new Error('反映処理が見つかりません。');
    timing.baseIndex = run.index;
    if (run.status === 'complete') { timing.phase = 'complete'; return fullView(); }
    // Recovery may reconcile a previous operation, but never starts a new mutation in this RPC.
    if (run.inflight) { timing.phase = 'recovery'; timing.gmailCheckCount = null; return inspectRecovery_(state); }
    var limit = batch ? APPLY_BATCH_LIMIT_ : 1, reconciled = false;
    for (var completed = 0; completed < limit; completed++) {
      // Soft start budget only. Never abandon intent/result persistence for an issued operation.
      if (completed > 0 && Date.now() - started >= APPLY_START_BUDGET_MS_) break;
      // One comparison per RPC. A later operation on an externally replaced ID fails at Gmail and stops as
      // uncertain; other external edits are caught by the next RPC's comparison, before its first mutation.
      if (completed === 0) {
        timing.gmailCheckCount++;
        var live = measured('gmailCheckMs', liveFilters_), expectedBefore = canonical_(run.expected);
        if (!runExpectedMatches_(state, live)) {
          run.status = 'conflict'; run.error = '反映中にGmail側の変更を検出しました。後続の変更は停止しています。';
          timing.phase = 'stopped'; save(); return fullView();
        }
        // The marker carries no state, so a reconciled representation must be saved before any mutation.
        // The extra revision makes a compact reply unverifiable by the UI, so this rare path replies in full.
        if (canonical_(run.expected) !== expectedBefore) { reconciled = true; save(); }
        // Only an RPC that starts with all operations done can finalize the run.
        if (run.index === run.operations.length) {
          timing.phase = 'final'; finishRun_(state); save(); return fullView();
        }
      }
      var op = run.operations[run.index];
      // The verified intent marker MUST exist before issuing the API call; the full save follows the result.
      run.inflight = { index: run.index, startedAt: new Date().toISOString() }; run.status = 'running';
      measured('markerMs', function () { writeInflightMarker_(state); });
      var created;
      try {
        if (op.type === 'create') {
          created = measured('gmailMutationMs', function () { return Gmail.Users.Settings.Filters.create(op.body, 'me'); });
          if (!created || typeof created.id !== 'string' || signature_(created) !== signature_(op.body)) throw new Error('Gmailからの作成結果を確認できません。');
          if (run.expected.some(function (f) { return f.id === created.id; })) throw new Error('作成結果のIDが重複しています。');
        } else measured('gmailMutationMs', function () { Gmail.Users.Settings.Filters.remove('me', op.id); });
      } catch (error) {
        if (op.type === 'create' && /Filter already exists/i.test(error.message || '')) run.duplicateError = { index: run.index, signature: signature_(op.body), message: error.message };
        run.status = 'uncertain'; run.error = '結果の確認が必要です。自動再試行はしていません。詳細: ' + error.message;
        timing.phase = 'stopped'; save(); return fullView();
      }
      acceptOperation_(state, op, created);
      save();
      timing.completedOperations++;
      if (run.index === run.operations.length) break;
    }
    if (!reconciled && (batch || request.responseMode === 'progress-v1')) {
      var progress = {
        responseType: batch ? 'apply-batch-v2' : 'apply-progress-v1', baseRevision: request.revision,
        revision: state.revision, updatedAt: state.updatedAt,
        runId: run.id, index: run.index, status: run.status, inflight: run.inflight, error: run.error
      };
      if (batch) { progress.baseIndex = timing.baseIndex; progress.completedOperations = timing.completedOperations; }
      return progress;
    }
    return fullView();
  });
  timing.totalMs = Date.now() - started;
  result.applyTiming = timing; // Transient diagnostics, not another history write.
  return result;
}
function inspectRecovery_(state) {
  var run = state.run, op = run.operations[run.index], live = liveFilters_();
  if (op.type === 'create' && /Filter already exists/i.test(run.error || '')) run.duplicateError = { index: run.index, signature: signature_(op.body), message: run.error };
  if (op.type === 'delete') {
    var expectedAfter = run.expected.filter(function (f) { return f.id !== op.id; });
    if (remoteFingerprint_(live) === remoteFingerprint_(expectedAfter)) {
      acceptOperation_(state, op); writeWorkspace_(state); return workspaceView_(state);
    }
    if (remoteFingerprint_(live) === remoteFingerprint_(run.expected)) {
      run.inflight = null; run.status = 'running'; run.error = '削除対象が残っていることを確認しました。「反映を続ける」で再試行できます。';
      writeWorkspace_(state); return workspaceView_(state);
    }
  }
  var ids = new Set(run.expected.map(function (f) { return f.id; }));
  run.candidates = live.filter(function (f) { return !ids.has(f.id) && signature_(f) === signature_(op.body); });
  run.status = 'uncertain'; run.error = '作成・削除の結果が確定していません。Gmail側と候補IDを確認してください。候補を自動で採用・削除しません。';
  writeWorkspace_(state); return workspaceView_(state);
}
/** Only a unique, already-planned deletion can be explicitly moved before creation. */
function duplicateReplacement_(state, diagnostic) {
  function unavailable(reason) { return diagnostic ? { reason: reason } : null; }
  var run = state.run;
  if (!run || !run.inflight || run.inflight.index !== run.index) return null;
  var op = run.operations[run.index];
  if (!op || op.type !== 'create' || !(run.duplicateError && run.duplicateError.index === run.index && run.duplicateError.signature === signature_(op.body) || /Filter already exists/i.test(run.error || ''))) return null;
  if (!Array.isArray(op.ruleIds) || !op.ruleIds.length || op.ruleIds.some(function (id) { return !state.rules.some(function (r) { return r.id === id; }); })) return unavailable('作成先の下書きルールを確認できません。');
  var matches = run.expected.filter(function (f) { return canonical_(f.criteria) === canonical_(op.body.criteria); });
  if (matches.length !== 1) return unavailable('条件が完全一致する既存フィルタは' + matches.length + '件です。1件に特定できないため先行削除を提示していません。');
  var existing = matches[0];
  if (signature_(existing) === signature_(op.body)) return unavailable('条件と処理が同じ既存フィルタです。重複追加の可能性があるため先行削除を提示していません。');
  if (run.bindings.some(function (b) { return b.id === existing.id; })) return unavailable('同条件のフィルタは維持予定です。先行削除できません。');
  var owners = state.rules.filter(function (r) { return (r.sourceIds || []).includes(existing.id); });
  if (owners.length > 1 || owners.length === 1 && !(op.ruleIds || []).includes(owners[0].id)) return unavailable('同条件のフィルタは別の下書きルールに対応しています。先行削除できません。');
  var deletes = run.operations.map(function (entry, index) { return { entry: entry, index: index }; }).filter(function (item) {
    return item.index > run.index && item.entry.type === 'delete' && item.entry.id === existing.id && signature_(item.entry.body) === signature_(existing);
  });
  if (deletes.length !== 1) return unavailable('同条件の旧設定が削除予定に1件だけ存在することを確認できません。');
  var candidate = { id: existing.id, deleteIndex: deletes[0].index, before: payload_(existing), after: clone_(op.body), requiresMapping: owners.length === 0, ruleIds: clone_(op.ruleIds) };
  return diagnostic ? { candidate: candidate } : candidate;
}
function resolveRecovery(request) {
  return managerLock_(function () {
    var state = readWorkspace_(); requireRevision_(request, state);
    var run = state.run;
    if (!run || !run.inflight || request.runId !== run.id) throw new Error('確認待ちの処理がありません。');
    var op = run.operations[run.index], live = liveFilters_();
    if (op.type !== 'create') return inspectRecovery_(state);
    if (request.resolution === 'replace-existing') {
      var replacement = duplicateReplacement_(state);
      if (request.confirmGap !== true || !replacement || request.candidateId !== replacement.id) throw new Error('先に削除する対象を一意に確認できません。条件・処理と中断時の影響を確認してください。');
      if (replacement.requiresMapping && request.confirmMapping !== true) throw new Error('元IDの対応がありません。表示した旧設定と新設定の対応を明示的に確認してください。');
      if (remoteFingerprint_(live) !== remoteFingerprint_(run.expected)) throw new Error('Gmail側が変わっています。削除順を変更せず停止しました。');
      // Reorder only the previously approved deletion; this RPC never writes to Gmail.
      var deletion = run.operations.splice(replacement.deleteIndex, 1)[0];
      run.operations.splice(run.index, 0, deletion);
      run.replacements = run.replacements || [];
      run.replacements.push({ approvedAt: new Date().toISOString(), deleteIndex: run.index, createIndex: run.index + 1, id: replacement.id, mappingConfirmed: replacement.requiresMapping, ruleIds: replacement.ruleIds, before: replacement.before, after: replacement.after });
      run.inflight = null; run.status = 'running'; run.candidates = []; run.duplicateError = null;
      run.error = '対象の旧設定を削除してから新設定を作る順序を保存しました。「反映を続ける」で実行します。';
    } else if (request.resolution === 'absent') {
      if (remoteFingerprint_(live) !== remoteFingerprint_(run.expected)) throw new Error('Gmail側に差分があります。未作成として再試行できません。');
      run.inflight = null; run.status = 'running'; run.error = '未作成の確認を記録しました。反映を続けると再試行します。';
    } else if (request.resolution === 'adopt') {
      var candidate = live.filter(function (f) { return f.id === request.candidateId; })[0];
      if (!candidate || run.expected.some(function (f) { return f.id === candidate.id; }) || signature_(candidate) !== signature_(op.body) ||
          remoteFingerprint_(live.filter(function (f) { return f.id !== candidate.id; })) !== remoteFingerprint_(run.expected)) throw new Error('候補とGmail側の状態が一致しません。');
      acceptOperation_(state, op, candidate);
    } else throw new Error('確認方法が不正です。');
    writeWorkspace_(state); return workspaceView_(state);
  });
}
/** Explicitly abandon remaining operations, retaining the full previous state in the journal. */
function stopApplyAndReload(request) {
  return managerLock_(function () {
    var state = readWorkspace_(); requireRevision_(request, state);
    if (!state.run || state.run.status === 'complete') throw new Error('停止する処理がありません。');
    var live = liveSettings_();
    // No Gmail mutations: user explicitly accepts current remote state, including partial results.
    var oldById = Object.create(null), liveById = Object.create(null);
    state.baseline.forEach(function (f) { oldById[f.id] = f; });
    live.filters.forEach(function (f) { liveById[f.id] = f; });
    var retained = state.appliedRules.filter(function (r) {
      return r.sourceIds.length && r.sourceIds.every(function (id) { return oldById[id] && liveById[id] && signature_(oldById[id]) === signature_(liveById[id]); });
    });
    var retainedIds = new Set(); retained.forEach(function (r) { r.sourceIds.forEach(function (id) { retainedIds.add(id); }); });
    state.baseline = live.filters;
    state.rules = clone_(retained).concat(live.filters.filter(function (f) { return !retainedIds.has(f.id); }).map(importedRule_));
    state.appliedRules = clone_(state.rules);
    state.labels = live.labels; state.forwards = live.forwards; state.forwardError = live.forwardError;
    state.optimize = false; state.appliedOptimize = false; state.run = null; state.preview = null;
    writeWorkspace_(state); return workspaceView_(state);
  });
}
