/**
 * Temporary, read-only diagnostic for the SAME Apps Script project as Manager.gs.
 * Paste into a new script file, save, select diagnoseApplyConflict, and run in the editor.
 * No setup or web-app deployment is needed. Remove this temporary file afterwards.
 * Logs only mismatching filters; output can contain addresses and search conditions.
 */
function diagnoseApplyConflict() {
  var report = managerLock_(function () {
    var state = readWorkspace_();
    if (!state || !state.run || state.run.status !== 'conflict' || state.run.inflight) {
      throw new Error('実行結果が確定し、状態不一致で停止中の反映だけを診断できます。');
    }
    var expected = state.run.expected;
    validateRecords_(expected, []);
    var live = liveFilters_();
    var expectedById = new Map(expected.map(function (f) { return [f.id, f]; }));
    var liveById = new Map(live.map(function (f) { return [f.id, f]; }));
    var differences = [];
    expected.forEach(function (f) {
      var actual = liveById.get(f.id);
      if (!actual || signature_(f) !== signature_(actual)) {
        differences.push({ kind: actual ? 'changed' : 'missing', id: f.id,
          expected: payload_(f), actual: actual ? payload_(actual) : null });
      }
    });
    live.forEach(function (f) {
      if (!expectedById.has(f.id)) differences.push({ kind: 'unexpected', id: f.id, expected: null, actual: payload_(f) });
    });
    return {
      diagnosticVersion: '1', observedAt: new Date().toISOString(), revision: state.revision,
      runId: state.run.id, status: state.run.status,
      modules: getModuleVersions().actual,
      index: state.run.index, expectedCount: expected.length, actualCount: live.length,
      matches: remoteFingerprint_(expected) === remoteFingerprint_(live),
      differenceCount: differences.length, omittedCount: Math.max(0, differences.length - 20),
      differences: differences.slice(0, 20)
    };
  });
  // Split output to avoid truncation of one large log entry. Never save or apply anything.
  var json = JSON.stringify(report), size = 2000, count = Math.ceil(json.length / size);
  for (var i = 0; i < count; i++) console.log('APPLY-DIAG ' + (i + 1) + '/' + count + ' ' + json.slice(i * size, (i + 1) * size));
  return report;
}
