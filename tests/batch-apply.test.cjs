const {test}=require('node:test');
const assert=require('node:assert/strict');
const {fixture}=require('./fixture.cjs');
const plain=x=>JSON.parse(JSON.stringify(x));
function prepared(kind='create',count=5){
 const body=i=>({criteria:{from:'batch'+i+'@example.com'},action:{addLabelIds:['STARRED']}});
 const f=fixture({filters:kind==='delete'?Array.from({length:count},(_,i)=>({id:'old-'+i,...body(i)})):[]});
 let s=f.context.initializeWorkspace();
 s=f.context.saveDraft({revision:s.revision,rules:kind==='delete'?[]:Array.from({length:count},(_,i)=>({id:'new-'+i,kind:'filter',body:body(i)}))});
 s=f.context.previewApply({revision:s.revision});s=f.context.startApply({revision:s.revision,token:s.preview.token});
 return {f,s};
}
function step(f,s,mode='batch-v2'){return f.context.continueApply({revision:s.revision,runId:s.run?.id||s.runId,responseMode:mode});}
const mutations=f=>f.calls.filter(x=>['filters.create','filters.remove'].includes(x));
const marker=['props.set:MANAGER_INFLIGHT','props.get:MANAGER_INFLIGHT'];
const barrier=['sheet.setValues','sheet.flush','sheet.getValues','props.set:MANAGER_HEAD','props.get:MANAGER_HEAD'];
for(const kind of ['create','delete'])test('batch '+kind+' compares Gmail once, then writes a verified marker before and a full barrier after each of at most three operations',()=>{
 const {f,s}=prepared(kind);const offset=f.calls.length;
 const r=step(f,s);assert.equal(r.responseType,'apply-batch-v2');assert.equal(r.baseIndex,0);assert.equal(r.completedOperations,3);assert.equal(r.index,3);assert.equal(r.revision,s.revision+3);
 assert.equal(r.applyTiming.gmailCheckCount,1);assert.equal(r.applyTiming.completedOperations,3);assert.equal(r.applyTiming.baseIndex,0);
 const calls=f.calls.slice(offset);for(const call of ['book','book.getSheets'])assert.equal(calls.filter(x=>x===call).length,1);
 const tracked=['props.get:MANAGER_HEAD','props.set:MANAGER_HEAD','props.get:MANAGER_INFLIGHT','props.set:MANAGER_INFLIGHT','sheet.setValues','sheet.getValues','sheet.flush','filters.list','filters.create','filters.remove'];
 assert.deepEqual(calls.filter(x=>tracked.includes(x)),['props.get:MANAGER_HEAD','sheet.getValues','props.get:MANAGER_INFLIGHT','filters.list',...Array.from({length:3},()=>[...marker,kind==='create'?'filters.create':'filters.remove',...barrier]).flat()]);
 assert.equal(f.context.getWorkspace().run.index,3);
 assert.throws(()=>step(f,s),/更新/);
 assert.throws(()=>step(f,{revision:r.revision,runId:'wrong'}),/見つかりません/);
 const tail=step(f,r);assert.equal(tail.completedOperations,2);assert.equal(tail.status,'running');assert.equal(tail.applyTiming.gmailCheckCount,1);
 const before=mutations(f).length,done=step(f,tail);
 assert.equal(done.run.status,'complete');assert.equal(done.responseType,undefined);assert.equal(done.applyTiming.gmailCheckCount,1);assert.equal(done.applyTiming.phase,'final');assert.equal(done.applyTiming.completedOperations,0);assert.equal(mutations(f).length,before);
});
test('legacy full, progress-v1, batch-v1 and unknown modes still perform exactly one operation',()=>{
 for(const mode of [undefined,'progress-v1','batch-v1','unknown']){
  const {f,s}=prepared();const r=step(f,s,mode===undefined?null:mode);
  assert.equal(mutations(f).length,1);assert.equal(r.run?.index||r.index,1);assert.equal(r.revision,s.revision+1);
  assert.equal(r.responseType,mode==='progress-v1'?'apply-progress-v1':undefined);
 }
});
test('batch persisted state matches three single-operation calls',()=>{
 const a=prepared(),b=prepared();step(a.f,a.s);let state=b.s;for(let i=0;i<3;i++)state=step(b.f,state,'progress-v1');
 const clean=s=>{const x=plain(s);delete x.updatedAt;delete x.preview.createdAt;return x;};
 assert.deepEqual(clean(a.f.context.readWorkspace_()),clean(b.f.context.readWorkspace_()));
});
test('soft budget prevents additional starts but always persists the first result',()=>{
 for(const slowRead of [false,true]){
  const {f,s}=prepared();let now=0;f.context.Date=class extends Date { static now(){return now;} };
  if(slowRead){const read=f.context.readWorkspace_;f.context.readWorkspace_=io=>{now=20000;return read(io);};}
  f.state.afterCreate=()=>{now=30000;};const offset=f.calls.length,r=step(f,s);
  assert.equal(r.completedOperations,1);assert.equal(r.applyTiming.totalMs,30000);
  assert.equal(f.calls.slice(offset).filter(x=>x==='filters.list').length,1);
  assert.equal(f.context.readWorkspace_().run.inflight,null);assert.equal(f.context.readWorkspace_().run.index,1);
 }
});
test('soft budget is checked before each later marker, so an operation admitted under 15 seconds completes',()=>{
 const {f,s}=prepared();let now=0,creates=0;f.context.Date=class extends Date { static now(){return now;} };
 f.state.afterCreate=()=>{now=++creates===1?14000:16000;};
 const r=step(f,s);assert.equal(r.completedOperations,2);assert.equal(mutations(f).length,2);assert.equal(r.revision,s.revision+2);
 assert.equal(r.applyTiming.gmailCheckCount,1);
 const saved=f.context.readWorkspace_();assert.equal(saved.run.index,2);assert.equal(saved.run.inflight,null);
});
test('external addition during a batch is detected by the next call before any further mutation',()=>{
 const {f,s}=prepared();let added=false;f.state.afterCreate=()=>{if(!added){added=true;f.remote.push({id:'external',criteria:{from:'external@example.com'},action:{addLabelIds:['STARRED']}});}};
 const r=step(f,s);assert.equal(r.completedOperations,3);assert.equal(mutations(f).length,3);
 const next=step(f,r);assert.equal(next.responseType,undefined);assert.equal(next.run.status,'conflict');assert.equal(next.run.index,3);assert.equal(next.applyTiming.completedOperations,0);assert.equal(next.applyTiming.phase,'stopped');assert.equal(mutations(f).length,3);
});
test('external replacement of a filter scheduled for deletion in the same batch stops at the failed removal as uncertain',()=>{
 const {f,s}=prepared('delete');const remove=f.context.Gmail.Users.Settings.Filters.remove;let removes=0;
 f.context.Gmail.Users.Settings.Filters.remove=(id,filterId)=>{remove(id,filterId);if(++removes===1){const i=f.remote.findIndex(x=>x.id==='old-1');f.remote.splice(i,1,{...f.remote[i],id:'replaced-1'});}};
 const r=step(f,s);assert.equal(r.run.status,'uncertain');assert.equal(r.run.index,1);assert.equal(r.applyTiming.completedOperations,1);assert.equal(r.applyTiming.phase,'stopped');
 assert.equal(mutations(f).length,2);assert.ok(f.remote.some(x=>x.id==='replaced-1'));
});
test('second intent-marker failures preserve the first result and prevent the second mutation',()=>{
 for(const failure of ['marker','markerAck','markerLost']){
  const {f,s}=prepared();f.state.afterCreate=()=>{f.state.fail=failure;};
  assert.throws(()=>step(f,s));assert.equal(mutations(f).length,1);f.state.fail=null;f.state.afterCreate=null;
  const loaded=f.context.readWorkspace_();assert.equal(loaded.run.index,1);assert.equal(f.remote.length,1);
  if(failure!=='markerAck'){assert.equal(loaded.run.inflight,null);continue;}
  // A stored marker whose acknowledgement failed is treated as an issued operation of unknown result.
  assert.equal(loaded.run.inflight.index,1);
  const recovered=step(f,f.context.getWorkspace());assert.equal(recovered.run.status,'uncertain');assert.equal(mutations(f).length,1);
 }
});
test('second result-save failure leaves durable second intent and does not start a third operation',()=>{
 const {f,s}=prepared(),write=f.context.writeWorkspace_;
 f.context.writeWorkspace_=(state,io)=>{if(state.run?.index===2&&!state.run.inflight)f.state.fail='journalWrite';return write(state,io);};
 assert.throws(()=>step(f,s));assert.equal(mutations(f).length,2);f.state.fail=null;f.context.writeWorkspace_=write;
 const loaded=f.context.getWorkspace();assert.equal(loaded.run.index,1);assert.ok(loaded.run.inflight);
 const recovered=step(f,loaded);assert.equal(recovered.run.status,'uncertain');assert.equal(recovered.applyTiming.phase,'recovery');assert.equal(mutations(f).length,2);
});
for(const kind of ['create','delete'])test('second '+kind+' acknowledgement loss stops; recovery never executes the third',()=>{
 const {f,s}=prepared(kind),api=f.context.Gmail.Users.Settings.Filters,method=kind==='create'?'create':'remove',original=api[method];let count=0;
 api[method]=(...args)=>{if(++count===2)f.state.fail=kind==='create'?'createAck':'removeAck';return original(...args);};
 const uncertain=step(f,s);assert.equal(uncertain.responseType,undefined);assert.equal(uncertain.run.status,'uncertain');assert.equal(uncertain.run.index,1);assert.equal(uncertain.applyTiming.completedOperations,1);assert.equal(mutations(f).length,2);
 f.state.fail=null;const r=step(f,uncertain);assert.equal(r.responseType,undefined);assert.equal(r.applyTiming.phase,'recovery');assert.equal(r.applyTiming.gmailCheckCount,null);assert.equal(mutations(f).length,2);
 assert.equal(r.run.index,kind==='delete'?2:1);
});
test('failed Gmail read at the start of a batch stops without issuing any mutation',()=>{
 const {f,s}=prepared();f.state.fail='filters';assert.throws(()=>step(f,s));assert.equal(mutations(f).length,0);f.state.fail=null;assert.equal(f.context.getWorkspace().run.index,0);
});
test('final comparison remains separate and detects changes after the last operation',()=>{
 const {f,s}=prepared('create',2);const r=step(f,s);assert.equal(r.index,2);assert.equal(r.status,'running');
 f.remote[0].criteria.subject='external';const final=step(f,r);assert.equal(final.run.status,'conflict');assert.equal(mutations(f).length,2);
 const empty=prepared('create',0),done=step(empty.f,empty.s);assert.equal(done.run.status,'complete');assert.equal(done.applyTiming.gmailCheckCount,1);assert.equal(done.applyTiming.phase,'final');assert.equal(mutations(empty.f).length,0);
});
test('one script lock spans the batch and releases after exceptions',()=>{
 const {f,s}=prepared();let held=false;f.context.LockService.getScriptLock=()=>({tryLock:()=>{if(held)return false;held=true;return true;},releaseLock:()=>{held=false;}});
 f.state.afterCreate=()=>assert.throws(()=>f.context.getWorkspace(),/実行中/);
 const r=step(f,s);assert.equal(r.completedOperations,3);assert.equal(held,false);
 f.state.fail='filters';assert.throws(()=>step(f,r));assert.equal(held,false);
});
test('second result-save failure at every barrier stage either keeps the marker recoverable or publishes the result',()=>{
 for(const failure of ['journalWrite','journalCommit','journalReadback','flush','pointer','pointerAck']){
  const {f,s}=prepared(),write=f.context.writeWorkspace_;
  f.context.writeWorkspace_=(state,io)=>{if(state.run?.index===2&&!state.run.inflight)f.state.fail=failure;return write(state,io);};
  assert.throws(()=>step(f,s));assert.equal(mutations(f).length,2);f.state.fail=null;f.context.writeWorkspace_=write;
  const loaded=f.context.getWorkspace();
  if(failure==='pointerAck'){assert.equal(loaded.run.index,2);assert.equal(loaded.run.inflight,null);continue;}
  assert.equal(loaded.run.index,1);assert.equal(loaded.run.inflight.index,1);
  const recovered=step(f,loaded);assert.equal(recovered.applyTiming.phase,'recovery');assert.equal(recovered.run.status,'uncertain');assert.equal(mutations(f).length,2);
 }
});
