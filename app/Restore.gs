var RESTORE_MODULE_VERSION_ = '1.0.0';
/** Three-way draft restoration. None of these functions mutates Gmail. */
var RESTORE_VERSION_ = 'restore-3';

function restoreRule_(rule) {
  var result = { id: rule.id, kind: rule.kind };
  if (rule.kind === 'allow') result.email = email_(rule.email);
  else result.body = clone_(rule.body);
  result.sourceIds = clone_(rule.sourceIds || []);
  return result;
}
function restoreValue_(rule) {
  if (!rule) return 'absent';
  return rule.kind === 'allow' ? canonical_({ kind: 'allow', email: email_(rule.email) }) : canonical_({ kind: 'filter', body: payload_(rule.body) });
}
function restoreRuleMap_(rules) {
  var map = Object.create(null);
  rules.forEach(function (r) { map[r.id] = r; });
  return map;
}
function validateRestoreList_(rules, name, baselineIds, applied) {
  if (!Array.isArray(rules) || rules.length > 5000) throw new Error(name + 'の一覧が不正です。');
  var seen = new Set(), addresses = new Set();
  rules.forEach(function (r) {
    if (!isObject_(r) || typeof r.id !== 'string' || !/^[\w-]{1,100}$/.test(r.id) || seen.has(r.id) || !['filter','allow'].includes(r.kind)) throw new Error(name + 'のルールID・種別が不正または重複しています。');
    seen.add(r.id);
    if (r.kind === 'allow') {
      var email = email_(r.email);
      if (addresses.has(email)) throw new Error(name + 'のアドレスが重複しています。');
      addresses.add(email);
    } else if (!isObject_(r.body) || !isObject_(r.body.criteria) || !isObject_(r.body.action)) throw new Error(name + 'の条件・処理が不正です。');
    if (!Array.isArray(r.sourceIds) || r.sourceIds.some(function (id) { return typeof id !== 'string' || !id || (applied && !baselineIds.has(id)); }) || new Set(r.sourceIds).size !== r.sourceIds.length) throw new Error(name + 'のGmail ID参照が不正です。');
  });
}
function parseRestoreBackup_(json, owner) {
  if (typeof json !== 'string' || json.length > 8000000) throw new Error('バックアップは800万文字以内のJSONを選んでください。');
  var backup;
  try { backup = JSON.parse(json); } catch (error) { throw new Error('バックアップJSONを読み取れません。アプリから保存したファイルを選んでください。'); }
  if (!isObject_(backup) || backup.schema !== 1 || !['manager-1','manager-2','manager-3','manager-4'].includes(backup.version)) throw new Error('対応していないバックアップ形式・バージョンです。');
  if (backup.owner !== owner) throw new Error('このアカウントのバックアップではありません。');
  if (!Array.isArray(backup.baseline)) throw new Error('比較元のGmail設定がありません。');
  validateRecords_(backup.baseline, []);
  var baselineIds = new Set(backup.baseline.map(function (f) { return f.id; }));
  validateRestoreList_(backup.appliedRules, '編集前', baselineIds, true);
  validateRestoreList_(backup.rules, '下書き', baselineIds, false);
  // Extract only the inputs needed for a diff. Execution journals, plans and pointers are not imported.
  return { owner: owner, baseline: clone_(backup.baseline), appliedRules: backup.appliedRules.map(restoreRule_),
    rules: backup.rules.map(restoreRule_), partialRun: !!(backup.run && backup.run.status !== 'complete') };
}
function refreshedRestoreTarget_(state, live) {
  var target = clone_(state), remote = Object.create(null), old = Object.create(null);
  live.filters.forEach(function (f) { remote[f.id] = f; });
  state.baseline.forEach(function (f) { old[f.id] = f; });
  var retained = state.appliedRules.filter(function (r) {
    return r.sourceIds.length && r.sourceIds.every(function (id) { return remote[id] && old[id] && signature_(remote[id]) === signature_(old[id]); });
  });
  var retainedIds = new Set();
  retained.forEach(function (r) { r.sourceIds.forEach(function (id) { retainedIds.add(id); }); });
  // Deterministic IDs are needed because commit recomputes the read-only preview.
  var imported = live.filters.filter(function (f) { return !retainedIds.has(f.id); }).map(function (f) {
    return { id: 'sync-' + digest_([state.owner, f.id]), kind: 'filter', body: payload_(f), sourceIds: [f.id] };
  });
  target.rules = clone_(retained).concat(imported);
  target.appliedRules = clone_(target.rules);
  target.baseline = clone_(live.filters);
  target.labels = live.labels; target.forwards = live.forwards; target.forwardError = live.forwardError;
  target.preview = null;
  return target;
}
function restoreMatch_(base, desired, backup, target) {
  var rule = base || desired;
  var sameId = target.rules.find(function (r) { return r.id === rule.id && r.kind === rule.kind; });
  if (sameId) return sameId;
  if (rule.kind === 'allow') {
    // Address identity is explicit for the dedicated list, never inferred from normal filter text.
    return target.rules.find(function (r) { return r.kind === 'allow' && email_(r.email) === email_(rule.email); }) || null;
  }
  if (!base || base.sourceIds.length !== 1) return null;
  var sourceId = base.sourceIds[0];
  if (backup.appliedRules.filter(function (r) { return r.sourceIds.includes(sourceId); }).length !== 1) return null;
  var original = backup.baseline.find(function (f) { return f.id === sourceId; });
  var current = target.baseline.find(function (f) { return f.id === sourceId; });
  if (!original || !current || signature_(original) !== signature_(current)) return null;
  var candidates = target.rules.filter(function (r) { return r.kind === base.kind && r.sourceIds.length === 1 && r.sourceIds[0] === sourceId; });
  return candidates.length === 1 ? candidates[0] : null;
}
function restoreProblem_(desired, current, target) {
  if (!desired) return '';
  try {
    var rule = restoreRule_(desired);
    rule.id = current ? current.id : 'restore-validation';
    validateRules_([rule], { rules: current ? [current] : [], labels: target.labels, forwards: target.forwards });
    return '';
  } catch (error) { return error.message; }
}
function buildRestorePlan_(backup, target) {
  var base = restoreRuleMap_(backup.appliedRules), desired = restoreRuleMap_(backup.rules);
  var ids = Array.from(new Set(Object.keys(base).concat(Object.keys(desired)))).sort();
  var operations = [], already = 0;
  ids.forEach(function (id) {
    var before = base[id] || null, after = desired[id] || null;
    if (restoreValue_(before) === restoreValue_(after)) return;
    if (before && after && before.kind !== after.kind) throw new Error('同じIDでルール種別を変更したバックアップは復元できません。');
    var current = restoreMatch_(before, after, backup, target);
    if (current && restoreValue_(current) === restoreValue_(after)) { already++; return; }
    var type = !before ? 'add' : !after ? 'delete' : 'update';
    var duplicates = !before && !current ? target.rules.filter(function (r) { return restoreValue_(r) === restoreValue_(after); }).map(function (r) { return r.id; }) : [];
    var reason = '';
    if (before && !current) reason = '元のルールに対応する現在のルールを特定できません。Gmail側で置き換え・削除された可能性があります。';
    else if (current && restoreValue_(current) !== restoreValue_(before)) reason = '現在の内容も変更されています。どちらを採用するか選んでください。';
    else if (duplicates.length) reason = '同じ内容のルールが現在の一覧にあります。既に復元済みか、別ルールとして追加するか確認してください。';
    var problem = restoreProblem_(after, current, target);
    operations.push({ id: id, type: type, before: before, desired: after, current: current,
      conflict: !!reason || !!problem, reason: reason, problem: problem, duplicates: duplicates });
  });
  return { operations: operations, already: already, partialRun: backup.partialRun || false };
}
function prepareRestore_(request, state) {
  if (!['file','current'].includes(request.source)) throw new Error('復元元の指定が不正です。');
  var backup = request.source === 'file' ? parseRestoreBackup_(request.json, state.owner) : {
    owner: state.owner, baseline: state.baseline, appliedRules: state.appliedRules.map(restoreRule_), rules: state.rules.map(restoreRule_), partialRun: false
  };
  var live = liveSettings_();
  // Gmail response ordering is not a settings change. Normalize before comparison.
  live.filters = live.filters.map(function (f) { var body = payload_(f); body.id = f.id; return body; })
    .sort(function (a, b) { return a.id.localeCompare(b.id); });
  live.labels.sort(function (a, b) { return a.id.localeCompare(b.id); });
  live.forwards.sort();
  if (request.source === 'file' && remoteFingerprint_(live.filters) !== remoteFingerprint_(state.baseline)) throw new Error('Gmail側に新しい変更があります。先に「Gmail変更を確認」で下書きを残して取り込んでから、バックアップを読み直してください。');
  var target = request.source === 'current' ? refreshedRestoreTarget_(state, live) : clone_(state);
  target.labels = live.labels; target.forwards = live.forwards; target.forwardError = live.forwardError;
  var plan = buildRestorePlan_(backup, target);
  plan.source = request.source; plan.version = RESTORE_VERSION_;
  plan.fingerprint = remoteFingerprint_(live.filters);
  // Component hashes explain a stale preview without returning account data in errors.
  var inputs = { context: [RESTORE_VERSION_, request.source, state.revision], gmail: plan.fingerprint,
    rules: target.rules, applied: target.appliedRules, labels: target.labels, forwards: target.forwards,
    operations: plan.operations, summary: [plan.already, plan.partialRun] };
  plan.checks = {};
  Object.keys(inputs).forEach(function (key) { plan.checks[key] = digest_(canonical_(inputs[key])); });
  plan.digest = digest_(canonical_(plan.checks));
  return { plan: plan, target: target };
}
function previewDraftRestore(request) {
  return managerLock_(function () {
    var state = readWorkspace_(); requireRevision_(request, state); editable_(state);
    var prepared = prepareRestore_(request, state);
    var plan = prepared.plan;
    // Target selection is explicit; equal payloads are not treated as proof of identity.
    plan.targets = prepared.target.rules;
    return plan;
  });
}
function commitDraftRestore(request) {
  return managerLock_(function () {
    var state = readWorkspace_(); requireRevision_(request, state); editable_(state);
    var prepared = prepareRestore_(request, state), plan = prepared.plan, target = prepared.target;
    if (request.fingerprint !== plan.fingerprint || request.planDigest !== plan.digest) {
      var names = { context: '復元処理の版・比較元', gmail: 'Gmailのフィルタ', rules: '現在の下書き', applied: '反映済みの記録', labels: 'ラベル情報', forwards: '転送先の取得結果', operations: '復元内容・検証結果', summary: '比較結果の件数' };
      var changed = isObject_(request.planChecks) ? Object.keys(names).filter(function (key) { return request.planChecks[key] !== plan.checks[key]; }).map(function (key) { return names[key]; }) : [];
      if (request.fingerprint !== plan.fingerprint && !changed.includes(names.gmail)) changed.unshift(names.gmail);
      throw new Error('復元確認後に内容が変わりました。' + (changed.length ? '相違項目: ' + changed.join('、') + '。' : '相違項目を特定できません。') +
        '下書きは保存していません。「内容を読み込んで比較」で再確認してください。［' + RESTORE_VERSION_ + '］');
    }
    var choices = request.resolutions;
    if (!Array.isArray(choices) || choices.length !== plan.operations.length) throw new Error('すべての復元項目で扱いを選んでください。');
    var byId = Object.create(null);
    choices.forEach(function (choice) {
      if (!isObject_(choice) || typeof choice.id !== 'string' || byId[choice.id] || !['keep','backup','target'].includes(choice.action)) throw new Error('復元の選択が不正または重複しています。');
      byId[choice.id] = choice;
    });
    var rules = clone_(target.rules), used = new Set();
    plan.operations.forEach(function (op) {
      var choice = byId[op.id];
      if (!choice) throw new Error('復元項目が選択されていません。');
      if (choice.action === 'keep') return;
      var current = op.current;
      if (choice.action === 'target') {
        if (current || !op.before) throw new Error('この復元項目では対象の付け替えはできません。');
        current = target.rules.find(function (r) { return r.id === choice.targetId && r.kind === op.before.kind; });
        if (!current) throw new Error('選択した現在のルールがありません。');
      }
      if (!op.desired && !current) throw new Error('削除対象を選ぶか、この変更を復元しないでください。');
      if (current && used.has(current.id)) throw new Error('複数の変更に同じ対象を選んでいます。1ルールにつき1つの変更にしてください。');
      if (current) used.add(current.id);
      if (!op.desired) { rules = rules.filter(function (r) { return r.id !== current.id; }); return; }
      var rule = restoreRule_(op.desired);
      // Never grant ownership from backup bindings. Fresh IDs also avoid collisions across old exports.
      rule.id = current ? current.id : Utilities.getUuid();
      rule.sourceIds = current ? clone_(current.sourceIds) : [];
      if (!current && rules.some(function (r) { return r.id === rule.id; })) throw new Error('新しいルールIDが重複しました。もう一度確認してください。');
      if (current) rules[rules.findIndex(function (r) { return r.id === current.id; })] = rule;
      else rules.push(rule);
    });
    // Revalidate against current labels/forwarding and current bindings, not backup metadata.
    validateRules_(rules, target);
    target.rules = rules; target.optimize = false; target.preview = null;
    compileRules_(target);
    // Historical completed runs are not a restoration input or an execution continuation.
    target.run = null;
    writeWorkspace_(target);
    return workspaceView_(target);
  });
}
