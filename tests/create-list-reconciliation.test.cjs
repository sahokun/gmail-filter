const {test}=require('node:test');
const assert=require('node:assert/strict');
const {fixture}=require('./fixture.cjs');
const plain=x=>JSON.parse(JSON.stringify(x));
function setup(beforeCreate=false){
 const f=fixture({filters:[{id:'old',criteria:{from:'old@example.com'},action:{addLabelIds:['STARRED']}}]});
 let s=f.context.initializeWorkspace();
 s=f.context.saveDraft({revision:s.revision,rules:[{id:'new',kind:'filter',body:{criteria:{from:'new@example.com'},action:{addLabelIds:['TRASH'],removeLabelIds:['INBOX','SPAM','UNREAD']}}}]});
 s=f.context.previewApply({revision:s.revision});s=f.context.startApply({revision:s.revision,token:s.preview.token});
 if(beforeCreate)return {f,s};
 s=f.context.continueApply({revision:s.revision,runId:s.run.id}); // Successful create response still contains INBOX.
 f.remote.find(x=>x.id!=='old').action.removeLabelIds=['SPAM','UNREAD'];
 return {f,s};
}
function req(s){return {revision:s.revision,runId:s.run.id};}
test('persisted conflict resumes confirmed create without replay and remains stable after finalization and refresh',()=>{
 const {f}=setup();let s=f.context.readWorkspace_();s.run.status='conflict';s.run.error='old mismatch';f.context.writeWorkspace_(s);
 s=f.context.getWorkspace();const offset=f.calls.length;
 s=f.context.inspectApplyStatus(req(s));assert.equal(s.run.status,'running');
 assert.equal(f.calls.slice(offset).some(x=>['filters.create','filters.remove'].includes(x)),false);
 assert.deepEqual(Array.from(s.rules[0].body.action.removeLabelIds),['SPAM','UNREAD']);
 s=f.context.continueApply(req(s));assert.equal(s.run.index,2);
 s=f.context.continueApply(req(s));assert.equal(s.run.status,'complete');
 assert.equal(f.calls.filter(x=>x==='filters.create').length,1);
 assert.equal(f.calls.filter(x=>x==='filters.remove').length,1);
 s=f.context.refreshWorkspace({revision:s.revision});
 const plan=f.context.buildPlan_(s);assert.equal(plan.creates.length,0);assert.equal(plan.deletes.length,0);
 assert.equal(f.context.remoteFingerprint_(s.baseline),f.context.remoteFingerprint_(f.remote));
 const restored=f.context.previewDraftRestore({revision:s.revision,source:'file',json:JSON.stringify(s)});assert.equal(restored.operations.length,0);
});
test('same-batch create response versus list omission is reconciled at the next call comparison',()=>{
 const {f,s}=setup(true),list=f.context.Gmail.Users.Settings.Filters.list;
 f.context.Gmail.Users.Settings.Filters.list=id=>{for(const record of f.remote)if(record.id!=='old')record.action.removeLabelIds=['SPAM','UNREAD'];return list(id);};
 const r=f.context.continueApply({...req(s),responseMode:'batch-v2'});
 assert.equal(r.responseType,'apply-batch-v2');assert.equal(r.index,2);assert.equal(r.status,'running');
 const done=f.context.continueApply({revision:r.revision,runId:r.runId,responseMode:'batch-v2'});
 assert.equal(done.run.status,'complete');assert.deepEqual(Array.from(done.rules[0].body.action.removeLabelIds),['SPAM','UNREAD']);
 assert.equal(f.calls.filter(x=>x==='filters.create').length,1);
});
test('unrelated changes and unsupported mappings remain conflicts without partially adopting a candidate',()=>{
 for(const modify of [
  (f,s)=>{f.remote[0].criteria.subject='external';},
  (f,s)=>{f.remote[1].criteria.subject='external';},
  (f,s)=>{f.remote[1].action.removeLabelIds=['UNREAD'];},
  (f,s)=>{f.remote.pop();},
  (f,s)=>{s.run.operations[0].type='delete';},
  (f,s)=>{s.run.bindings[0].ruleIds.push('another');},
  (f,s)=>{s.rules[0].kind='allow';},
  (f,s)=>{s.run.expected[1].action.addLabelIds.push('INBOX');},
  (f,s)=>{s.run.expected[1].action.removeLabelIds.push('TRASH');}
 ]){
  const {f}=setup();const s=f.context.readWorkspace_();modify(f,s);
  const before=JSON.stringify(s);assert.equal(f.context.runExpectedMatches_(s,f.remote),false);assert.equal(JSON.stringify(s),before);
 }
});
test('pre-existing filters and reverse INBOX difference are not normalized globally',()=>{
 const {f}=setup();let s=f.context.readWorkspace_();
 assert.notEqual(f.context.remoteFingerprint_(s.run.expected),f.context.remoteFingerprint_(f.remote));
 s.run.index=0;assert.equal(f.context.runExpectedMatches_(s,f.remote),false);
 const expected=s.run.expected;s.run.expected=plain(f.remote);s.run.index=1;
 assert.equal(f.context.runExpectedMatches_(s,expected),false);
});
test('a batch whose first comparison reconciles saves before the marker and replies with the full state',()=>{
 const {f,s}=setup(),offset=f.calls.length;
 const r=f.context.continueApply({...req(s),responseMode:'batch-v2'});
 assert.equal(r.responseType,undefined);assert.equal(r.run.index,2);assert.equal(r.revision,s.revision+2);
 assert.deepEqual(Array.from(r.rules[0].body.action.removeLabelIds),['SPAM','UNREAD']);
 const calls=f.calls.slice(offset).filter(x=>['sheet.flush','props.set:MANAGER_INFLIGHT','filters.remove'].includes(x));
 assert.deepEqual(calls,['sheet.flush','props.set:MANAGER_INFLIGHT','filters.remove','sheet.flush']);
});
test('result save failure and deletion acknowledgement loss preserve recovery boundaries',()=>{
 for(const fail of ['reconciliationSave','resultSave','removeAck']){
  const {f,s}=setup(),write=f.context.writeWorkspace_;
  if(fail==='reconciliationSave')f.state.fail='journalWrite';
  if(fail==='resultSave')f.context.writeWorkspace_=(state,io)=>{if(state.run?.index===2&&!state.run.inflight)f.state.fail='journalWrite';return write(state,io);};
  if(fail==='removeAck')f.state.fail='removeAck';
  if(fail==='removeAck')assert.equal(f.context.continueApply(req(s)).run.status,'uncertain');
  else assert.throws(()=>f.context.continueApply(req(s)));
  f.state.fail=null;f.context.writeWorkspace_=write;let loaded=f.context.getWorkspace();
  if(fail==='reconciliationSave'){assert.equal(f.calls.filter(x=>x==='filters.remove').length,0);assert.equal(loaded.run.inflight,null);}
  else {
   // The reconciled representation is saved before the marker, so recovery can confirm the deletion.
   assert.equal(loaded.run.inflight.index,1);
   loaded=f.context.inspectApplyStatus(req(loaded));assert.equal(loaded.run.index,2);assert.equal(loaded.run.status,'running');
  }
  assert.equal(f.calls.filter(x=>x==='filters.create').length,1);
 }
});
