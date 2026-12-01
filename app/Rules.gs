var RULES_MODULE_VERSION_ = '1.0.1';
/** Pure rule validation/compiler. No Google calls; shared by preview and execution. */
var RULE_QUERY_LIMIT_ = 1400;
function clone_(value) { return JSON.parse(JSON.stringify(value)); }
function canonical_(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical_).join(',') + ']';
  if (isObject_(value)) return '{' + Object.keys(value).sort().map(function (k) { return JSON.stringify(k) + ':' + canonical_(value[k]); }).join(',') + '}';
  return JSON.stringify(value);
}
function payload_(filter) {
  var body = clone_(filter); delete body.id;
  ['addLabelIds', 'removeLabelIds'].forEach(function (key) {
    if (body.action && body.action[key]) {
      body.action[key] = Array.from(new Set(body.action[key])).sort();
      if (!body.action[key].length) delete body.action[key];
    }
  });
  return body;
}
function signature_(filter) { return canonical_(payload_(filter)); }
/** Structural comparison only: do not guess Gmail search-expression equivalence. */
function duplicateGroups_(entries) {
  var groups = new Map();
  entries.forEach(function (entry) {
    var body = payload_(entry.body), key = canonical_(body.criteria);
    if (!groups.has(key)) groups.set(key, { criteria: clone_(body.criteria), count: 0, variants: new Map() });
    var group = groups.get(key), signature = signature_(body);
    if (!group.variants.has(signature)) group.variants.set(signature, { body: body, ids: [] });
    group.variants.get(signature).ids.push(entry.id); group.count++;
  });
  return Array.from(groups.values()).filter(function (group) { return group.count > 1; }).map(function (group) {
    return { criteria: group.criteria, count: group.count, exact: group.variants.size === 1, variants: Array.from(group.variants.values()) };
  });
}
function duplicatePreview_(state, plan) {
  var desired = compileRules_(state).map(function (entry) { return { id: entry.ruleIds.join(', '), body: entry.body }; });
  var collisions = plan.creates.map(function (entry) {
    var matches = state.baseline.filter(function (f) { return canonical_(f.criteria) === canonical_(entry.body.criteria); });
    return { ruleIds: entry.ruleIds, body: entry.body, existing: matches.map(function (f) {
      return { id: f.id, body: payload_(f), scheduledDelete: plan.deletes.some(function (d) { return d.id === f.id; }) };
    }) };
  }).filter(function (entry) { return entry.existing.length; });
  return { desired: duplicateGroups_(desired), collisions: collisions };
}
function remoteFingerprint_(filters) {
  return digest_(filters.map(function (f) { return [f.id, signature_(f)]; }).sort(function (a,b) { return a[0].localeCompare(b[0]); }));
}
function email_(value) {
  if (typeof value !== 'string') throw new Error('メールアドレスを入力してください。');
  var email = value.trim().toLowerCase();
  // Deliberately reject display names / query operators; preserve dots and plus suffixes.
  if (email.length > 254 || !/^[a-z0-9.!#$%&'*+\/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,}$/i.test(email)) {
    throw new Error('メールアドレスの形式を確認してください: ' + value.slice(0, 100));
  }
  return email;
}
function parseAddresses_(text) {
  if (typeof text !== 'string' || text.length > 100000) throw new Error('アドレス入力が長すぎます。');
  return Array.from(new Set(text.split(/[\s,;、，；]+/).filter(Boolean).map(email_)));
}
function importedRule_(filter) {
  return { id: Utilities.getUuid(), kind: 'filter', body: payload_(filter), sourceIds: [filter.id] };
}
function hasUnknownFields_(body) {
  if (!isObject_(body) || !isObject_(body.criteria) || !isObject_(body.action)) return true;
  return Object.keys(body).some(function (k) { return !['criteria','action'].includes(k); }) ||
    Object.keys(body.criteria).some(function (k) { return !['from','to','subject','query','negatedQuery','hasAttachment','excludeChats','size','sizeComparison'].includes(k); }) ||
    Object.keys(body.action).some(function (k) { return !['addLabelIds','removeLabelIds','forward'].includes(k); });
}
function validateBody_(body, labels, forwards) {
  if (!isObject_(body) || !isObject_(body.criteria) || !isObject_(body.action)) throw new Error('条件と処理が必要です。');
  var allowed = ['from','to','subject','query','negatedQuery','hasAttachment','excludeChats','size','sizeComparison'];
  if (Object.keys(body).some(function (k) { return !['criteria','action'].includes(k); }) ||
      Object.keys(body.criteria).some(function (k) { return !allowed.includes(k); }) ||
      Object.keys(body.action).some(function (k) { return !['addLabelIds','removeLabelIds','forward'].includes(k); })) {
    throw new Error('未対応の設定を含むルールはそのまま保持できますが、この版では変更できません。');
  }
  var c = body.criteria, a = body.action;
  ['from','to','subject','query','negatedQuery'].forEach(function (k) {
    if (c[k] !== undefined && (typeof c[k] !== 'string' || c[k].length > RULE_QUERY_LIMIT_)) throw new Error('条件は各' + RULE_QUERY_LIMIT_ + '文字以内にしてください。');
  });
  // Gmail does not read a line break in these fields as several values; the editor compiles From/To lines to {"a" "b"}.
  var lineBreakTitles = { from: 'From', to: 'To', subject: '件名' };
  Object.keys(lineBreakTitles).forEach(function (k) {
    if (typeof c[k] !== 'string' || !/[\r\n]/.test(c[k])) return;
    // Show which rule failed: bulk edits and apply validate many rules at once.
    var shown = c[k].slice(0, 100).replace(/\r?\n|\r/g, '⏎');
    throw new Error(lineBreakTitles[k] + 'に改行は使えません。編集画面で開き直して保存してください: ' + shown);
  });
  ['hasAttachment','excludeChats'].forEach(function (k) { if (c[k] !== undefined && typeof c[k] !== 'boolean') throw new Error('条件の形式が不正です。'); });
  if (!Object.keys(c).some(function (k) { return k !== 'sizeComparison' && c[k] !== false && (typeof c[k] !== 'string' || c[k].trim() !== ''); })) throw new Error('条件を1つ以上指定してください。');
  if (c.size !== undefined && (!Number.isSafeInteger(c.size) || c.size < 0 || !['larger','smaller'].includes(c.sizeComparison))) throw new Error('サイズと比較方法を指定してください。');
  if (c.sizeComparison !== undefined && c.size === undefined) throw new Error('サイズを入力してください。');
  var add = a.addLabelIds || [], remove = a.removeLabelIds || [];
  if (!Array.isArray(add) || !Array.isArray(remove)) throw new Error('処理の形式が不正です。');
  var userIds = labels.filter(function (l) { return l.type === 'user' || l.id.indexOf('Label_') === 0; }).map(function (l) { return l.id; });
  var system = ['INBOX','UNREAD','STARRED','IMPORTANT','TRASH','CATEGORY_PERSONAL','CATEGORY_SOCIAL','CATEGORY_PROMOTIONS','CATEGORY_UPDATES','CATEGORY_FORUMS'];
  if (add.some(function (id) { return !system.concat(userIds).includes(id); }) ||
      remove.some(function (id) { return !['INBOX','UNREAD','STARRED','IMPORTANT','SPAM','TRASH'].concat(userIds).includes(id); })) {
    throw new Error('利用できないラベルがあります。迷惑メールへ移動する処理はこの版では未対応です。');
  }
  if (add.some(function (id) { return remove.includes(id); })) throw new Error('同じラベルの追加と削除は同時に指定できません。');
  if (add.filter(function (id) { return userIds.includes(id); }).length > 1) throw new Error('付けるユーザーラベルは1つまでです。');
  if (add.filter(function (id) { return id.indexOf('CATEGORY_') === 0; }).length > 1) throw new Error('カテゴリは1つまでです。');
  if (a.forward !== undefined && !forwards.includes(a.forward)) throw new Error('転送先はGmailで確認済みのアドレスを選んでください。');
  if (!add.length && !remove.length && !a.forward) throw new Error('処理を1つ以上指定してください。');
}
function validateRules_(rules, state) {
  if (!Array.isArray(rules) || rules.length > 5000) throw new Error('ルールは5000件以内にしてください。');
  var seen = Object.create(null), addresses = Object.create(null);
  var old = Object.create(null);
  state.rules.forEach(function (r) { old[r.id] = r; });
  rules.forEach(function (r) {
    if (!isObject_(r) || typeof r.id !== 'string' || !/^[\w-]{1,100}$/.test(r.id) || seen[r.id]) throw new Error('ルールIDが不正または重複しています。');
    seen[r.id] = true;
    if (!['filter','allow'].includes(r.kind)) throw new Error('ルール種別が不正です。');
    if (r.kind === 'allow') {
      r.email = email_(r.email);
      if (addresses[r.email]) throw new Error('アドレスが重複しています: ' + r.email);
      addresses[r.email] = true;
    } else {
      // Original unsupported records survive unchanged; never reconstruct them by dropping fields.
      var original = old[r.id];
      if (!original || original.kind !== 'filter' || canonical_(original.body) !== canonical_(r.body)) {
        if (original && hasUnknownFields_(original.body)) throw new Error('未対応の設定を含む既存ルールは変更できません。削除するか、そのまま保持してください。');
        validateBody_(r.body, state.labels, state.forwards);

      }
    }
    // Old UI-only conversion hints do not affect the condition or management kind.
    delete r.policyFrom;
    delete r.unwanted;
    // Browser cannot assign ownership of remote IDs.
    r.sourceIds = old[r.id] ? clone_(old[r.id].sourceIds || []) : [];
  });
}
function compileRules_(state) {
  var result = [], addresses = state.rules.filter(function (r) { return r.kind === 'allow'; });
  state.rules.filter(function (r) { return r.kind === 'filter'; }).forEach(function (rule) {
    var body = clone_(rule.body);
    result.push({ ruleIds: [rule.id], sourceIds: rule.sourceIds || [], body: body });
  });
  var group = [], length = 0;
  function flush() {
    if (!group.length) return;
    result.push({ ruleIds: group.map(function (r) { return r.id; }), body: {
      criteria: { from: group.length === 1 ? '"' + group[0].email + '"' : '{' + group.map(function (r) { return '"' + r.email + '"'; }).join(' ') + '}' },
      action: { removeLabelIds: ['SPAM'] }
    } });
    group = []; length = 0;
  }
  addresses.slice().sort(function (a,b) { return a.email.localeCompare(b.email); }).forEach(function (r) {
    if (length + r.email.length + 5 > RULE_QUERY_LIMIT_) flush();
    group.push(r); length += r.email.length + 3;
  }); flush();
  // Ordinary filters always remain independent. Only explicit allowlist entries are grouped.

  return result;
}
function buildPlan_(state) {
  var desired = compileRules_(state), remaining = state.baseline.slice(), keep = [], creates = [];
  desired.forEach(function (entry) {
    var index = remaining.findIndex(function (f) { return (entry.sourceIds || []).includes(f.id) && signature_(f) === signature_(entry.body); });
    if (index < 0) index = remaining.findIndex(function (f) { return signature_(f) === signature_(entry.body); });
    if (index >= 0) { var f = remaining.splice(index, 1)[0]; keep.push({ id: f.id, ruleIds: entry.ruleIds, body: entry.body }); }
    else creates.push(entry);
  });
  if (desired.length > 1000) throw new Error('反映後のフィルタが1000件を超えます。');
  // All creates precede deletes: no silent gap in protection, but needs temporary capacity.
  if (state.baseline.length + creates.length > 1000) throw new Error('安全な更新用の空き枠が不足しています。不要なルールの削除だけを先に反映してください。');
  return { creates: creates, deletes: remaining, keep: keep, finalCount: desired.length,
    peakCount: state.baseline.length + creates.length };
}
