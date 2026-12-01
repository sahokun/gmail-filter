const {test}=require('node:test');
const assert=require('node:assert/strict');
const {fixture}=require('./fixture.cjs');
const plain=x=>JSON.parse(JSON.stringify(x));
const expected={'Code.gs':'1.1.5','Rules.gs':'1.0.1','Manager.gs':'1.2.0','Restore.gs':'1.0.0','Index.html':'4.14','Import.html':'1.1'};
function prepared(count=1){
 const f=fixture({filters:Array.from({length:count},(_,i)=>({id:'old-'+i,criteria:{from:'user'+i+'@example.com'},action:{addLabelIds:['STARRED']}}))});
 let s=f.context.initializeWorkspace();s.rules[0].body.criteria.subject='changed';
 s=f.context.saveDraft({revision:s.revision,rules:plain(s.rules)});
 s=f.context.previewApply({revision:s.revision});s=f.context.startApply({revision:s.revision,token:s.preview.token});
 return {f,s};
}
function step(f,s,compact=true){return f.context.continueApply({revision:s.revision,runId:s.run?.id||s.runId,...(compact?{responseMode:'progress-v1'}:{})});}
test('module versions come from deployed declarations, without initializing or changing Gmail',()=>{
 const f=fixture();const before=JSON.stringify(f.props);const info=f.context.getModuleVersions();
 assert.deepEqual(plain(info.actual),expected);assert.deepEqual(plain(info.expected),expected);
 assert.equal(JSON.stringify(f.props),before);assert.equal(f.sheets.length,0);assert.deepEqual(f.calls,['html','html']);
 f.context.RULES_MODULE_VERSION_=undefined;f.context.MANAGER_MODULE_VERSION_='old';
 const mixed=f.context.getModuleVersions();assert.equal(mixed.actual['Rules.gs'],null);assert.equal(mixed.actual['Manager.gs'],'old');
 const old=fixture({html:{Index:'<script>old UI</script>',Import:"const IMPORT_MODULE_VERSION_ = '0.1';"}}).context.getModuleVersions();
 assert.equal(old.actual['Index.html'],null);assert.equal(old.actual['Import.html'],'0.1');
 assert.throws(()=>fixture({active:'other@example.com'}).context.getModuleVersions());
});
test('each compact create/delete reuses handles, verifies an intent marker before and a full barrier after the mutation',()=>{
 const {f,s}=prepared();let current=s;
 for(const mutation of ['filters.create','filters.remove']){
  const offset=f.calls.length;current=step(f,current);const calls=f.calls.slice(offset);
  assert.equal(current.responseType,'apply-progress-v1');
  assert.equal(calls.filter(x=>x==='book').length,1);
  assert.equal(calls.filter(x=>x==='book.getSheets').length,1);
  assert.equal(calls.filter(x=>x==='filters.list').length,1);
  const ordered=calls.filter(x=>['sheet.setValues','sheet.flush','sheet.getValues','props.set:MANAGER_HEAD','props.get:MANAGER_HEAD','props.set:MANAGER_INFLIGHT','props.get:MANAGER_INFLIGHT','filters.create','filters.remove'].includes(x));
  const barrier=['sheet.setValues','sheet.flush','sheet.getValues','props.set:MANAGER_HEAD','props.get:MANAGER_HEAD'];
  assert.deepEqual(ordered,['props.get:MANAGER_HEAD','sheet.getValues','props.get:MANAGER_INFLIGHT','props.set:MANAGER_INFLIGHT','props.get:MANAGER_INFLIGHT',mutation,...barrier]);
 }
 const offset=f.calls.length;const done=step(f,current);
 assert.equal(done.responseType,undefined);assert.equal(done.run.status,'complete');assert.equal(done.rules.length,1);
 assert.equal(f.calls.slice(offset).filter(x=>x==='filters.list').length,1);
 assert.equal(f.context.getWorkspace().run.status,'complete');
});
test('compact reply is bounded and keeps equivalent durable state to legacy full reply',()=>{
 const a=prepared(500),b=prepared(500);
 const full=step(a.f,a.s,false),compact=step(b.f,b.s);
 assert.equal(compact.baseRevision,b.s.revision);assert.equal(compact.index,1);
 for(const key of ['rules','baseline','preview','run','duplicateGroups'])assert.equal(compact[key],undefined);
 const bytes=Buffer.byteLength(JSON.stringify(compact)),fullBytes=Buffer.byteLength(JSON.stringify(full));
 assert.ok(bytes<1000);assert.ok(fullBytes>bytes*100);
 const small=prepared();assert.ok(Math.abs(Buffer.byteLength(JSON.stringify(step(small.f,small.s)))-bytes)<100);
 const clean=s=>{const p=plain(s);delete p.updatedAt;delete p.preview.createdAt;return p;};
 assert.deepEqual(clean(a.f.context.readWorkspace_()),clean(b.f.context.readWorkspace_()));
 console.log('500-rule response bytes: full='+fullBytes+', compact='+bytes+'; book opens/sheet enumerations: 3 -> 1 each.');
});
test('compact request does not bypass save failures, response loss, or external changes',()=>{
 for(const fail of ['marker','markerAck','markerLost']){
  const {f,s}=prepared();f.state.fail=fail;assert.throws(()=>step(f,s));assert.equal(f.calls.includes('filters.create'),false);
 }
 const lost=prepared();lost.f.state.fail='createAck';let uncertain=step(lost.f,lost.s);
 assert.equal(uncertain.responseType,undefined);assert.equal(uncertain.run.status,'uncertain');lost.f.state.fail=null;
 uncertain=step(lost.f,uncertain);assert.equal(uncertain.responseType,undefined);assert.equal(lost.f.calls.filter(x=>x==='filters.create').length,1);
 const result=prepared();result.f.state.afterCreate=()=>{result.f.state.fail='journalWrite';};
 assert.throws(()=>step(result.f,result.s));result.f.state.fail=null;let reloaded=result.f.context.getWorkspace();
 assert.ok(reloaded.run.inflight);step(result.f,reloaded);assert.equal(result.f.calls.filter(x=>x==='filters.create').length,1);
 const conflict=prepared();conflict.f.remote[0].criteria.subject='external';const stopped=step(conflict.f,conflict.s);
 assert.equal(stopped.responseType,undefined);assert.equal(stopped.run.status,'conflict');assert.equal(conflict.f.calls.includes('filters.create'),false);
});
test('new invocation rereads persisted state and rejects stale revisions/run IDs',()=>{
 const {f,s}=prepared();const reply=step(f,s);assert.throws(()=>step(f,s),/更新/);
 assert.throws(()=>step(f,{revision:reply.revision,runId:'wrong'}),/見つかりません/);
 const next=step(f,reply);assert.equal(next.index,2);assert.equal(f.remote.length,1);
});
