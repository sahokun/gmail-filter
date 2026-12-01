const { test } = require('node:test');
const assert = require('node:assert/strict');
const { fixture } = require('./fixture.cjs');
const simple = (id, from = 'a@example.com') => ({ id, criteria: { from }, action: { addLabelIds: ['Label_1'] } });
const plain = value => JSON.parse(JSON.stringify(value));
function save(f, state, rules, optimize = false) { return f.context.saveDraft({ revision: state.revision, rules: plain(rules), optimize }); }
function start(f, state) { state = f.context.previewApply({ revision: state.revision }); return f.context.startApply({ revision: state.revision, token: state.preview.token }); }
function step(f, state) { return f.context.continueApply({ revision: state.revision, runId: state.run.id }); }
function finish(f, state) { for (let i = 0; i < 30 && state.run.status !== 'complete'; i++) { state = step(f, state); assert.equal(state.run.status === 'running' || state.run.status === 'complete', true, state.run.error); } assert.equal(state.run.status, 'complete'); return state; }

test('initialization and draft saves never modify Gmail; apply preserves logical IDs', () => {
  const f = fixture({ filters: [simple('old')] });
  let s = f.context.initializeWorkspace(); const id = s.rules[0].id;
  s.rules[0].body.criteria.subject = '注文'; s = save(f,s,s.rules);
  assert.equal(f.remote[0].criteria.subject, undefined); assert.equal(s.dirty,true);
  s = start(f,s); s = finish(f,s);
  assert.equal(s.rules[0].id,id); assert.equal(s.dirty,false);
  assert.equal(f.remote.length,1); assert.equal(f.remote[0].criteria.subject,'注文'); assert.notEqual(f.remote[0].id,'old');
  assert.deepEqual(f.calls.filter(c => ['filters.create','filters.remove'].includes(c)), ['filters.create','filters.remove']);
});
test('revision checks, locks and owner checks precede changes', () => {
  const f = fixture(); const s = f.context.initializeWorkspace();
  assert.throws(() => save(f,{revision:0},[]),/更新/);
  f.state.locked = true; assert.throws(() => f.context.getWorkspace(),/実行中/);
  for (const name of ['getWorkspace','initializeWorkspace','saveDraft','discardDraft','refreshWorkspace','previewApply','startApply','continueApply','inspectApplyStatus','resolveRecovery','stopApplyAndReload']) {
    const other = fixture({active:'other@example.com'}); assert.throws(() => other.context[name]({})); assert.deepEqual(other.calls,[]);
  }
  assert.equal(s.revision,1);
});
test('unchanged unknown settings remain lossless and cannot silently be edited', () => {
  const original = simple('old'); original.criteria.future = { nested: true };
  const f = fixture({filters:[original]}); let s = f.context.initializeWorkspace();
  s = save(f,s,s.rules); s = f.context.previewApply({revision:s.revision});
  assert.equal(s.preview.creates.length,0); assert.equal(s.preview.deletes.length,0);
  s.rules[0].body.criteria.subject = 'edit'; assert.throws(() => save(f,s,s.rules),/未対応/);
});
test('allowlist chunks are nonempty, preserve plus/dots and are individually editable', () => {
  const f = fixture(); let s = f.context.initializeWorkspace();
  assert.deepEqual(plain(f.context.parseAddresses_('A.B+tag@example.com\na.b+tag@example.com')),['a.b+tag@example.com']);
  const rules = ['a.b+tag@example.com','b@example.com'].map((email,i)=>({id:'address-'+i,kind:'allow',email}));
  s = save(f,s,rules); s = start(f,s); s = finish(f,s);
  assert.equal(f.remote.length,1); assert.equal(s.rules.length,2);
  s = save(f,s,[s.rules[0]]); s = start(f,s); s = finish(f,s); assert.equal(f.remote.length,1);
  s = save(f,s,[]); s = start(f,s); s = finish(f,s); assert.equal(f.remote.length,0);
});
test('allowlist changes do not inject addresses into ordinary filters, including legacy flags', () => {
 const f=fixture();let s=f.context.initializeWorkspace();
 const rule={id:'rule',kind:'filter',unwanted:true,body:{criteria:{subject:'詐欺',negatedQuery:'invoice'},action:{addLabelIds:['TRASH']}}};
 s=save(f,s,[rule,{id:'allow',kind:'allow',email:'safe@example.com'}]);
 assert.equal(s.rules[0].unwanted,undefined);
 let compiled=f.context.compileRules_(s);assert.deepEqual(plain(compiled[0].body),rule.body);
 s.rules[0].unwanted=true;compiled=f.context.compileRules_(s);assert.deepEqual(plain(compiled[0].body),rule.body);
});

test('identical ordinary filters remain separate even with legacy optimization flag', () => {
 const f=fixture({filters:[simple('a'),simple('b')]});let s=f.context.initializeWorkspace();s.optimize=true;
 const plan=f.context.buildPlan_(s);assert.equal(plan.deletes.length,0);assert.equal(plan.keep.length,2);
 assert.ok(plan.keep.every(k=>k.ruleIds.length===1));
});

test('external changes block preview and preserve drafts; refresh keeps IDs of untouched rules', () => {
  const f = fixture({filters:[simple('a')]}); let s = f.context.initializeWorkspace(); const id=s.rules[0].id;
  f.remote.push(simple('b','b@example.com'));
  s.rules[0].body.criteria.subject='local'; s = save(f,s,s.rules);
  assert.throws(()=>f.context.previewApply({revision:s.revision}),/Gmail側/);
  assert.throws(()=>f.context.refreshWorkspace({revision:s.revision}),/下書き/);
  s=f.context.refreshWorkspace({revision:s.revision,discard:true}); assert.equal(s.rules[0].id,id); assert.equal(s.rules.length,2);
});
test('1000 cap accounts for temporary create-first overlap', () => {
  const f = fixture({filters:Array.from({length:1000},(_,i)=>simple('f'+i,'x'+i+'@example.com'))}); let s=f.context.initializeWorkspace();
  s.rules[0].body.criteria.subject='change'; s=save(f,s,s.rules);
  assert.throws(()=>f.context.previewApply({revision:s.revision}),/空き枠/);
  s=f.context.discardDraft({revision:s.revision}); s=save(f,s,s.rules.slice(1)); s=start(f,s); s=finish(f,s); assert.equal(f.remote.length,999);
});
test('write-ahead publication failures prevent Gmail mutation', () => {
  for (const fail of ['journalWrite','journalCommit','journalReadback','flush','pointer','pointerAck']) {
    const f=fixture(); let s=f.context.initializeWorkspace(); s=save(f,s,[{id:'allow',kind:'allow',email:'x@example.com'}]); s=start(f,s);
    f.state.fail=fail; assert.throws(()=>step(f,s)); assert.equal(f.remote.length,0);
    f.state.fail=null; const loaded=f.context.getWorkspace(); assert.ok(loaded.revision>=s.revision);
  }
});
test('create response loss never retries automatically; explicit adoption resumes', () => {
  const f=fixture(); let s=f.context.initializeWorkspace(); s=save(f,s,[{id:'allow',kind:'allow',email:'x@example.com'}]); s=start(f,s);
  f.state.fail='createAck'; s=step(f,s); assert.equal(s.run.status,'uncertain'); assert.equal(f.remote.length,1);
  f.state.fail=null; s=step(f,s); s=step(f,s); assert.equal(f.calls.filter(c=>c==='filters.create').length,1);
  assert.equal(s.run.candidates.length,1);
  s=f.context.resolveRecovery({revision:s.revision,runId:s.run.id,resolution:'adopt',candidateId:f.remote[0].id}); s=finish(f,s); assert.equal(f.remote.length,1);
});
test('result publication failure leaves durable intent, without a second create', () => {
  const f=fixture(); let s=f.context.initializeWorkspace(); s=save(f,s,[{id:'allow',kind:'allow',email:'x@example.com'}]); s=start(f,s);
  f.state.afterCreate=()=>{f.state.fail='journalWrite';}; assert.throws(()=>step(f,s));
  f.state.fail=null; f.state.afterCreate=null; s=f.context.getWorkspace(); assert.ok(s.run.inflight);
  s=step(f,s); assert.equal(s.run.status,'uncertain'); assert.equal(f.remote.length,1);
});
test('delete response loss reconciles absence without retry', () => {
  const f=fixture({filters:[simple('a')]}); let s=f.context.initializeWorkspace(); s=save(f,s,[]); s=start(f,s);
  f.state.fail='removeAck'; s=step(f,s); f.state.fail=null; s=step(f,s); s=finish(f,s);
  assert.equal(f.calls.filter(c=>c==='filters.remove').length,1); assert.equal(f.remote.length,0);
});
test('external modifications during partial execution stop remaining writes', () => {
  const f=fixture({filters:[simple('a')]}); let s=f.context.initializeWorkspace(); s.rules[0].body.criteria.subject='changed'; s=save(f,s,s.rules); s=start(f,s); s=step(f,s);
  f.remote.push(simple('external')); s=step(f,s); assert.equal(s.run.status,'conflict'); assert.equal(f.remote.some(f=>f.id==='a'),true);
});
test('confirmed absence requires explicit resolution and zero external differences', () => {
  const f=fixture(); let s=f.context.initializeWorkspace(); s=save(f,s,[{id:'allow',kind:'allow',email:'x@example.com'}]); s=start(f,s);
  f.state.fail='create'; s=step(f,s); f.state.fail=null; s=step(f,s); assert.equal(f.calls.filter(c=>c==='filters.create').length,1);
  s=f.context.resolveRecovery({revision:s.revision,runId:s.run.id,resolution:'absent'}); s=finish(f,s); assert.equal(f.remote.length,1);
});
test('rejects unsupported spam moves and unverified forwarding without losing existing actions', () => {
  const f=fixture(); let s=f.context.initializeWorkspace();
  for(const action of [{addLabelIds:['SPAM']},{forward:'unknown@example.com'}]) assert.throws(()=>save(f,s,[{id:'a',kind:'filter',unwanted:false,body:{criteria:{from:'a@example.com'},action}}]));
  s=save(f,s,[{id:'a',kind:'filter',unwanted:false,body:{criteria:{from:'a@example.com'},action:{forward:'verified@example.com'}}}]); assert.equal(s.rules.length,1);
});

test('conditional never-spam stays on its original filter with the same logical ID', () => {
 const f=fixture({filters:[{id:'original',criteria:{from:'a@example.com',subject:'注文'},action:{addLabelIds:['Label_1']}}]});
 let s=f.context.initializeWorkspace();const ruleId=s.rules[0].id;
 s.rules[0].body.action.removeLabelIds=['SPAM'];s=save(f,s,s.rules);
 assert.equal(s.rules.length,1);assert.equal(s.rules[0].id,ruleId);assert.equal(s.rules[0].kind,'filter');
 s=start(f,s);s=finish(f,s);assert.equal(f.remote.length,1);
 assert.equal(f.remote[0].criteria.subject,'注文');assert.ok(f.remote[0].action.removeLabelIds.includes('SPAM'));
});

test('explicit discard reload clears drafts even when Gmail has not changed', () => {
 const f=fixture(); let s=f.context.initializeWorkspace(); s=save(f,s,[{id:'new',kind:'allow',email:'a@example.com'}]);
 s=f.context.refreshWorkspace({revision:s.revision,discard:true}); assert.equal(s.rules.length,0); assert.equal(s.dirty,false); assert.equal(s.optimize,false);
});
test('status inspection never advances a Gmail mutation', () => {
 const f=fixture(); let s=f.context.initializeWorkspace(); s=save(f,s,[{id:'new',kind:'allow',email:'a@example.com'}]); s=start(f,s);
 s=f.context.inspectApplyStatus({revision:s.revision,runId:s.run.id}); assert.equal(f.remote.length,0); assert.equal(s.run.index,0);
});
test('unknown imported fields cannot be stripped to bypass editing protection', () => {
 const original=simple('old'); original.criteria.future=true;
 const f=fixture({filters:[original]}); let s=f.context.initializeWorkspace(); delete s.rules[0].body.criteria.future;
 assert.throws(()=>save(f,s,s.rules),/未対応/);
});
test('chunked persistence handles escaping and forbids formulas or corruption', () => {
 const f=fixture({filters:[{...simple('old'),extra:'"\\'.repeat(15000)}]}); let s=f.context.initializeWorkspace();
 assert.equal(JSON.stringify(f.context.getWorkspace().baseline),JSON.stringify(s.baseline));
 assert.ok(f.sheets.flatMap(s=>s.cells.flat()).every(cell=>typeof cell!=='string'||cell.length<50000));
 const pointer=JSON.parse(f.props.MANAGER_HEAD); f.sheets[0].formulas.set((pointer.row+1)+',1','=1');
 assert.throws(()=>f.context.getWorkspace(),/数式/);
});
test('allowlist chunk boundary includes quoting and braces', () => {
 const f=fixture(); let s=f.context.initializeWorkspace(); s.rules=Array.from({length:400},(_,i)=>({id:'a'+i,kind:'allow',email:'sender'+i+'@example.com'}));
 for(const physical of f.context.compileRules_(s))assert.ok(physical.body.criteria.from.length<=1400);
});
test('unchanged binding IDs remain stable among identical duplicate filters', () => {
 const f=fixture({filters:[simple('first'),simple('second')]});let s=f.context.initializeWorkspace();const second=s.rules[1].id;
 s=save(f,s,s.rules.slice(1));s=start(f,s);s=finish(f,s);
 assert.equal(s.rules[0].id,second);assert.equal(f.remote[0].id,'second');
});

test('ordinary sender rules remain independent while explicit allowlist entries group', () => {
 const f=fixture({filters:[simple('a','a@example.com'),simple('b','b@example.com')]});let s=f.context.initializeWorkspace();const ids=s.rules.map(r=>r.id);
 s=save(f,s,[...s.rules,{id:'allow-a',kind:'allow',email:'a@example.com'},{id:'allow-b',kind:'allow',email:'b@example.com'}]);
 let p=f.context.buildPlan_(s);assert.equal(p.keep.length,2);assert.equal(p.creates.length,1);assert.equal(p.creates[0].ruleIds.length,2);
 s=start(f,s);s=finish(f,s);assert.equal(f.remote.length,3);assert.deepEqual(plain(s.rules.slice(0,2).map(r=>r.id)),plain(ids));
 s=save(f,s,s.rules.filter(r=>r.id!==ids[0]));s=start(f,s);s=finish(f,s);assert.equal(f.remote.length,2);assert.ok(f.remote.some(r=>r.id==='b'));assert.equal(s.rules.filter(r=>r.kind==='allow').length,2);
});

test('old UI conversion and optimization requests are rejected without changes', () => {
 const f=fixture({filters:[simple('a')]});const s=f.context.initializeWorkspace();
 assert.throws(()=>f.context.saveDraft({revision:s.revision,rules:plain(s.rules),convertIds:[s.rules[0].id]}),/旧版/);
 assert.throws(()=>save(f,s,s.rules,true),/旧版/);
 assert.equal(f.context.getWorkspace().revision,s.revision);assert.equal(f.remote.length,1);
});


test('draft changes and discard freeze during unresolved run; stale replay never repeats a create', () => {
 const f=fixture();let s=f.context.initializeWorkspace();s=save(f,s,[{id:'a',kind:'allow',email:'a@example.com'}]);s=start(f,s);
 assert.throws(()=>save(f,s,[]),/未完了/);assert.throws(()=>f.context.discardDraft({revision:s.revision}),/未完了/);
 const stale=s;s=step(f,s);assert.throws(()=>step(f,stale),/更新/);assert.equal(f.remote.length,1);
});
test('multiple identical candidates and foreign changes cannot be adopted automatically or retried', () => {
 const f=fixture();let s=f.context.initializeWorkspace();s=save(f,s,[{id:'a',kind:'allow',email:'a@example.com'}]);s=start(f,s);
 f.state.fail='createAck';s=step(f,s);f.state.fail=null;f.remote.push({...plain(f.remote[0]),id:'external-identical'});s=step(f,s);
 assert.equal(s.run.candidates.length,2);
 assert.throws(()=>f.context.resolveRecovery({revision:s.revision,runId:s.run.id,resolution:'adopt',candidateId:f.remote[0].id}),/一致/);
 assert.throws(()=>f.context.resolveRecovery({revision:s.revision,runId:s.run.id,resolution:'absent'}),/差分/);
 assert.equal(f.calls.filter(c=>c==='filters.create').length,1);
});
test('delete not executed can be reconciled and resumed, without deleting external records', () => {
 const f=fixture({filters:[simple('a')]});let s=f.context.initializeWorkspace();s=save(f,s,[]);s=start(f,s);
 f.state.fail='remove';s=step(f,s);f.state.fail=null;s=f.context.inspectApplyStatus({revision:s.revision,runId:s.run.id});
 assert.equal(s.run.inflight,null);assert.equal(f.remote.length,1);s=finish(f,s);assert.equal(f.remote.length,0);
});
test('final publication failure is recoverable without repeating completed mutations', () => {
 const f=fixture();let s=f.context.initializeWorkspace();s=save(f,s,[{id:'a',kind:'allow',email:'a@example.com'}]);s=start(f,s);s=step(f,s);
 f.state.fail='journalWrite';assert.throws(()=>step(f,s));f.state.fail=null;s=f.context.getWorkspace();s=finish(f,s);
 assert.equal(f.calls.filter(c=>c==='filters.create').length,1);assert.equal(s.dirty,false);
});
test('preview uses current label and forwarding availability', () => {
 const f=fixture();let s=f.context.initializeWorkspace();s=save(f,s,[{id:'a',kind:'filter',unwanted:false,body:{criteria:{from:'a@example.com'},action:{addLabelIds:['Label_1']}}}]);
 f.labels.length=0;assert.throws(()=>f.context.previewApply({revision:s.revision}),/ラベル/);
 s=f.context.discardDraft({revision:s.revision});s=save(f,s,[{id:'a',kind:'filter',unwanted:false,body:{criteria:{from:'a@example.com'},action:{forward:'verified@example.com'}}}]);
 f.state.fail='forwards';assert.throws(()=>f.context.previewApply({revision:s.revision}),/転送先/);assert.equal(f.remote.length,0);
});
test('ordinary save rejects empty conditions and unknown remote ownership assignments', () => {
 const f=fixture();let s=f.context.initializeWorkspace();
 assert.throws(()=>save(f,s,[{id:'a',kind:'filter',unwanted:false,body:{criteria:{query:'   '},action:{addLabelIds:['STARRED']}}}]),/条件/);
 s=save(f,s,[{id:'a',kind:'allow',email:'a@example.com',sourceIds:['foreign']}]);assert.deepEqual(plain(s.rules[0].sourceIds),[]);
});
test('external refresh preserves each unchanged ordinary filter independently', () => {
 const f=fixture({filters:[simple('a'),simple('b')]});let s=f.context.initializeWorkspace();const ids=s.rules.map(r=>r.id);
 f.remote.push(simple('external','new@example.com'));s=f.context.refreshWorkspace({revision:s.revision});
 const plan=f.context.buildPlan_(s);assert.equal(plan.creates.length,0);assert.equal(plan.deletes.length,0);assert.equal(plan.keep.length,3);
 assert.deepEqual(plain(s.rules.slice(0,2).map(r=>r.id)),plain(ids));
});

test('query-based and multi-sender never-spam filters keep their complete matching conditions', () => {
 const f=fixture();let s=f.context.initializeWorkspace();const criteria={query:'(from:a@example.com OR from:b@example.com) subject:invoice'};
 s=save(f,s,[{id:'a',kind:'filter',unwanted:false,body:{criteria,action:{removeLabelIds:['SPAM']}}}]);
 s=start(f,s);s=finish(f,s);assert.equal(s.rules.length,1);assert.equal(s.rules[0].id,'a');assert.equal(s.rules[0].kind,'filter');
 assert.deepEqual(plain(f.remote[0].criteria),criteria);
});

test('old preview cannot execute after upgrade; it requires a new confirmation', () => {
 const f=fixture();let s=f.context.initializeWorkspace();s=save(f,s,[{id:'new',kind:'allow',email:'a@example.com'}]);s=f.context.previewApply({revision:s.revision});
 const stored=f.context.readWorkspace_();delete stored.preview.version;f.context.writeWorkspace_(stored);s=f.context.getWorkspace();
 assert.throws(()=>f.context.startApply({revision:s.revision,token:s.preview.token}),/作り直し/);assert.equal(f.remote.length,0);
});
test('legacy grouped ordinary filters split only after a fresh approved plan', () => {
 const f=fixture({filters:[{id:'group',criteria:{from:'{a@example.com b@example.com}'},action:{addLabelIds:['Label_1']}}]});f.context.initializeWorkspace();
 const stored=f.context.readWorkspace_();stored.rules=['a','b'].map(id=>({id,kind:'filter',unwanted:false,sourceIds:['group'],body:{criteria:{from:id+'@example.com'},action:{addLabelIds:['Label_1']}}}));stored.appliedRules=plain(stored.rules);stored.optimize=true;stored.appliedOptimize=true;f.context.writeWorkspace_(stored);
 let s=f.context.getWorkspace();assert.equal(f.remote.length,1);s=f.context.previewApply({revision:s.revision});assert.equal(f.remote.length,1);assert.equal(s.preview.creates.length,2);assert.equal(s.preview.deletes.length,1);
 s=f.context.startApply({revision:s.revision,token:s.preview.token});s=finish(f,s);assert.equal(f.remote.length,2);assert.deepEqual(plain(s.rules.map(r=>r.id)),['a','b']);assert.equal(s.appliedOptimize,false);
});

test('legacy injected exclusions are removed only after preview/apply, preserving original exclusions', () => {
 const original={subject:'詐欺',negatedQuery:'invoice'};
 const injected={subject:'詐欺',negatedQuery:'{(invoice) from:"safe@example.com"}'};
 const f=fixture({filters:[{id:'legacy',criteria:injected,action:{addLabelIds:['TRASH']}}]});f.context.initializeWorkspace();
 let stored=f.context.readWorkspace_();stored.rules[0].unwanted=true;stored.rules[0].body.criteria=original;stored.appliedRules=plain(stored.rules);f.context.writeWorkspace_(stored);
 let s=f.context.getWorkspace();assert.equal(s.legacyExclusionCount,1);assert.deepEqual(f.remote[0].criteria,injected);
 s=f.context.previewApply({revision:s.revision});assert.deepEqual(plain(s.preview.creates[0].body.criteria),original);assert.deepEqual(f.remote[0].criteria,injected);
 s=f.context.startApply({revision:s.revision,token:s.preview.token});s=finish(f,s);
 assert.deepEqual(plain(f.remote[0].criteria),original);assert.equal(s.legacyExclusionCount,0);
});
test('reimported or manually entered exclusions are never guessed and stripped', () => {
 const criteria={subject:'詐欺',negatedQuery:'{from:"safe@example.com" invoice}'};
 const f=fixture({filters:[{id:'manual',criteria,action:{addLabelIds:['TRASH']}}]});const s=f.context.initializeWorkspace();
 const plan=f.context.buildPlan_(s);assert.equal(plan.creates.length,0);assert.equal(plan.deletes.length,0);assert.deepEqual(plain(plan.keep[0].body.criteria),criteria);
});
test('large allowlists do not restrict saving or rewrite unrelated filters', () => {
 const f=fixture({filters:[{id:'ordinary',criteria:{subject:'詐欺'},action:{addLabelIds:['TRASH']}}]});let s=f.context.initializeWorkspace();
 s=save(f,s,[...s.rules,...Array.from({length:400},(_,i)=>({id:'allow-'+i,kind:'allow',email:'sender'+i+'@example.com'}))]);
 const plan=f.context.buildPlan_(s);assert.equal(plan.deletes.length,0);assert.equal(plan.keep.length,1);assert.ok(plan.creates.length>1);
 assert.ok(plan.creates.every(e=>!e.body.criteria.negatedQuery));
});

test('draft save batches journal body and completion while preserving readback and reload',()=>{
 const f=fixture({filters:[simple('a')]});let s=f.context.initializeWorkspace();
 const offset=f.calls.length;s.rules[0].body.criteria.subject='saved';s=save(f,s,s.rules);
 const calls=f.calls.slice(offset);
 assert.equal(calls.filter(c=>c==='sheet.setValues').length,1);
 assert.equal(calls.filter(c=>c==='sheet.setValue').length,0);
 assert.equal(calls.filter(c=>c==='sheet.flush').length,1);
 assert.equal(calls.filter(c=>c==='sheet.getValues').length,2); // old state + full new readback
 assert.equal(calls.filter(c=>c==='sheet.getValue').length,0);
 assert.equal(f.context.getWorkspace().rules[0].body.criteria.subject,'saved');
 assert.equal(f.remote[0].criteria.subject,undefined);
});
test('incomplete, unflushed or mismatching batches never replace the previous draft',()=>{
 for(const failure of ['journalWrite','journalCommit','flush','journalReadback','pointer']){
  const f=fixture({filters:[simple('a')]});let s=f.context.initializeWorkspace();const head=f.props.MANAGER_HEAD;
  s.rules[0].body.criteria.subject='must not publish';f.state.fail=failure;
  assert.throws(()=>save(f,s,s.rules));assert.equal(f.props.MANAGER_HEAD,head);
  f.state.fail=null;assert.equal(f.context.getWorkspace().rules[0].body.criteria.subject,undefined);
  assert.equal(f.remote[0].criteria.subject,undefined);
 }
});

function duplicateRun(){
 const f=fixture({filters:[{id:'old',criteria:{from:'points@example.com',query:'お知らせ'},action:{addLabelIds:['Label_1'],removeLabelIds:['INBOX','UNREAD','SPAM','IMPORTANT']}},...Array.from({length:6},(_,i)=>simple('other'+i,'other'+i+'@example.com'))]});
 f.state.rejectDuplicateCriteria=true;let s=f.context.initializeWorkspace();s.rules[0].body.action={removeLabelIds:['SPAM']};s=save(f,s,[s.rules[0]]);s=start(f,s);s=step(f,s);return {f,s};
}
function approveReplacement(f,s,extra={}){return f.context.resolveRecovery({revision:s.revision,runId:s.run.id,resolution:'replace-existing',candidateId:'old',confirmGap:true,...extra});}
test('duplicate rejection can explicitly reorder exactly one bound predecessor without losing the draft',()=>{
 const {f,s}=duplicateRun();assert.equal(s.run.operations.length,8);assert.equal(s.run.index,0);assert.equal(s.duplicateReplacement.id,'old');
 const calls=f.calls.filter(c=>['filters.create','filters.remove'].includes(c)).length;
 let r=approveReplacement(f,s);assert.equal(f.calls.filter(c=>['filters.create','filters.remove'].includes(c)).length,calls);
 assert.equal(r.run.operations.length,8);assert.equal(r.run.operations[0].id,'old');assert.equal(r.run.operations[1].type,'create');
 assert.deepEqual(plain(r.run.operations.slice(2)),plain(s.run.operations.slice(2)));assert.deepEqual(plain(r.rules),plain(s.rules));
 r=finish(f,r);assert.equal(f.remote.length,1);assert.deepEqual(f.remote[0].action,{removeLabelIds:['SPAM']});
});
test('duplicate recovery supports legacy errors and inspection preserves evidence',()=>{
 const {f,s}=duplicateRun();let state=f.context.readWorkspace_();delete state.run.duplicateError;f.context.writeWorkspace_(state);
 let r=f.context.getWorkspace();assert.equal(r.duplicateReplacement.id,'old');r=f.context.inspectApplyStatus({revision:r.revision,runId:r.run.id});assert.equal(r.duplicateReplacement.id,'old');
 assert.ok(r.run.duplicateError.signature);r=approveReplacement(f,r);assert.equal(f.context.getWorkspace().run.operations[0].id,'old');
});
test('duplicate recovery refuses missing consent, wrong identity, stale state and external changes',()=>{
 const {f,s}=duplicateRun();const head=f.props.MANAGER_HEAD;
 for(const extra of [{confirmGap:false},{candidateId:'other0'},{revision:s.revision-1},{runId:'wrong'}])assert.throws(()=>approveReplacement(f,s,extra));
 f.remote[0].action.removeLabelIds=[];assert.throws(()=>approveReplacement(f,s),/Gmail側/);assert.equal(f.props.MANAGER_HEAD,head);
});
test('duplicate recovery never guesses ambiguous, kept, conflicting owners or merely similar predecessors',()=>{
 for(const type of ['ambiguous','kept','conflicting','similar','generic']){
  const {f}=duplicateRun();const state=f.context.readWorkspace_();
  if(type==='ambiguous')state.run.expected.push({...plain(state.run.expected[0]),id:'copy'});
  if(type==='kept')state.run.bindings.push({id:'old',ruleIds:['other']});
  if(type==='conflicting')state.rules.push({...plain(state.rules[0]),id:'different-owner'});
  if(type==='similar')state.run.operations[0].body.criteria.query+=' ';
  if(type==='generic'){state.run.duplicateError=null;state.run.error='network error';}
  f.context.writeWorkspace_(state);const s=f.context.getWorkspace();assert.equal(s.duplicateReplacement,null);assert.throws(()=>approveReplacement(f,s));
 }
});
test('replacement approval publication failures never issue Gmail mutations',()=>{
 for(const failure of ['journalWrite','journalCommit','journalReadback','pointer','pointerAck']){
  const {f,s}=duplicateRun();const calls=f.calls.filter(c=>['filters.create','filters.remove'].includes(c)).length;
  f.state.fail=failure;assert.throws(()=>approveReplacement(f,s));assert.equal(f.calls.filter(c=>['filters.create','filters.remove'].includes(c)).length,calls);
 }
});
test('delete acknowledgement loss and replacement create failure preserve gap recovery without rollback',()=>{
 const {f,s}=duplicateRun();let r=approveReplacement(f,s);f.state.fail='removeAck';r=step(f,r);assert.equal(r.run.index,0);assert.equal(f.remote.some(x=>x.id==='old'),false);
 f.state.fail=null;r=step(f,r);assert.equal(r.run.index,1);const deletes=f.calls.filter(c=>c==='filters.remove').length;
 f.state.fail='create';r=step(f,r);assert.equal(r.run.status,'uncertain');assert.equal(r.run.index,1);assert.equal(r.run.replacements[0].before.action.addLabelIds[0],'Label_1');
 f.state.fail=null;r=f.context.resolveRecovery({revision:r.revision,runId:r.run.id,resolution:'absent'});
 f.state.fail='createAck';r=step(f,r);assert.equal(r.run.index,1);f.state.fail=null;r=f.context.inspectApplyStatus({revision:r.revision,runId:r.run.id});
 r=f.context.resolveRecovery({revision:r.revision,runId:r.run.id,resolution:'adopt',candidateId:r.run.candidates[0].id});assert.equal(f.calls.filter(c=>c==='filters.remove').length,deletes);
 r=finish(f,r);assert.equal(f.remote.length,1);
});


test('restored unbound replacement requires explicit mapping consent and remains limited to scheduled deletion',()=>{
 const {f}=duplicateRun();let state=f.context.readWorkspace_();state.rules[0].sourceIds=[];f.context.writeWorkspace_(state);
 let s=f.context.getWorkspace();assert.equal(s.duplicateReplacement.requiresMapping,true);const before=JSON.stringify(f.remote);
 assert.throws(()=>approveReplacement(f,s),/元IDの対応/);assert.equal(JSON.stringify(f.remote),before);
 s=approveReplacement(f,s,{confirmMapping:true});assert.equal(JSON.stringify(f.remote),before);assert.equal(s.run.replacements[0].mappingConfirmed,true);
 s=finish(f,s);assert.equal(f.remote.length,1);assert.deepEqual(f.remote[0].action,{removeLabelIds:['SPAM']});
});
test('unavailable duplicate recovery explains structural mismatch and refuses unplanned deletion',()=>{
 for(const reason of ['criteria','deletion','destination']){
  const {f}=duplicateRun();const state=f.context.readWorkspace_();state.rules[0].sourceIds=[];
  if(reason==='criteria')state.run.expected[0].criteria.query+=' ';
  else if(reason==='deletion')state.run.operations=state.run.operations.filter(op=>op.id!=='old');
  else state.run.operations[0].ruleIds=['missing-rule'];
  f.context.writeWorkspace_(state);const s=f.context.getWorkspace();assert.equal(s.duplicateReplacement,null);
  assert.match(s.duplicateRecoveryReason,reason==='criteria'?/完全一致/:reason==='deletion'?/削除予定/:/作成先/);
  assert.throws(()=>approveReplacement(f,s,{confirmMapping:true}));
 }
});

test('imported duplicate candidates distinguish full equality from same criteria with different actions',()=>{
 const f=fixture({filters:[simple('a'),simple('b'),{...simple('c','other@example.com'),action:{removeLabelIds:['SPAM']}},{...simple('d','other@example.com'),action:{removeLabelIds:['UNREAD','SPAM']}},simple('unrelated','another@example.com')]});
 const s=f.context.initializeWorkspace(),head=f.props.MANAGER_HEAD;
 assert.equal(s.duplicateGroups.length,2);assert.equal(s.duplicateGroups[0].exact,true);assert.equal(s.duplicateGroups[1].exact,false);
 assert.deepEqual(plain(s.duplicateGroups[0].variants[0].ids),['a','b']);assert.equal(s.rules.length,5);
 f.context.getWorkspace();assert.equal(f.props.MANAGER_HEAD,head);assert.equal(f.calls.filter(c=>['filters.create','filters.remove'].includes(c)).length,0);
});
test('duplicate comparison ignores action label ordering but preserves distinct search expressions and unknown fields',()=>{
 const f=fixture();const groups=f.context.duplicateGroups_([
  {id:'a',body:{criteria:{from:'a',query:'x'},action:{removeLabelIds:['SPAM','UNREAD']}}},
  {id:'b',body:{criteria:{query:'x',from:'a'},action:{removeLabelIds:['UNREAD','SPAM']}}},
  {id:'c',body:{criteria:{from:'a',query:'(x)'},action:{removeLabelIds:['SPAM','UNREAD']}}},
  {id:'d',body:{criteria:{from:'a',query:'x'},action:{removeLabelIds:['SPAM','UNREAD'],future:true}}}
 ]);
 assert.equal(groups.length,1);assert.equal(groups[0].count,3);assert.equal(groups[0].exact,false);assert.equal(groups[0].variants[0].ids.length,2);
});
test('preview warns about newly duplicated draft and create-first collision even when old filter is scheduled for deletion',()=>{
 const f=fixture({filters:[simple('old'),{...simple('already'),action:{removeLabelIds:['SPAM']}}]});let s=f.context.initializeWorkspace();
 s.rules[0].body.action={removeLabelIds:['SPAM']};s=save(f,s,s.rules);s=f.context.previewApply({revision:s.revision});
 assert.equal(s.preview.duplicateCheck.desired[0].exact,true);assert.equal(s.preview.duplicateCheck.collisions.length,1);
 assert.equal(s.preview.duplicateCheck.collisions[0].existing.length,2);
 assert.equal(s.preview.duplicateCheck.collisions[0].existing.find(f=>f.id==='old').scheduledDelete,true);
 assert.equal(s.preview.duplicateCheck.collisions[0].existing.find(f=>f.id==='already').scheduledDelete,false);
 assert.equal(f.remote.length,2);assert.equal(f.calls.filter(c=>['filters.create','filters.remove'].includes(c)).length,0);
});
test('manual Gmail cleanup followed by refresh clears imported duplicate candidates',()=>{
 const f=fixture({filters:[simple('a'),simple('b')]});let s=f.context.initializeWorkspace();assert.equal(s.duplicateGroups.length,1);
 f.remote.pop();const p=f.context.previewDraftRestore({revision:s.revision,source:'current'});
 s=f.context.commitDraftRestore({revision:s.revision,source:'current',fingerprint:p.fingerprint,planDigest:p.digest,resolutions:[]});
 assert.equal(s.duplicateGroups.length,0);assert.equal(s.rules.length,1);
});
test('line breaks in From, To and subject fields are rejected before saving', () => {
  for (const key of ['from','to','subject']) {
    const f = fixture(); let s = f.context.initializeWorkspace();
    const rule = { id: 'line-break', kind: 'filter', body: { criteria: { [key]: 'a@example.com\nb@example.com' }, action: { addLabelIds: ['Label_1'] } } };
    const title = { from: 'From', to: 'To', subject: '件名' }[key];
    assert.throws(() => save(f,s,[...s.rules, rule]),new RegExp(title + 'に改行は使えません。.*: a@example\\.com⏎b@example\\.com$'));
  }
});
