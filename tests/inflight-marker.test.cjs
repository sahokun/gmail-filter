const {test}=require('node:test');
const assert=require('node:assert/strict');
const {fixture}=require('./fixture.cjs');
function prepared(){
 const f=fixture();let s=f.context.initializeWorkspace();
 s=f.context.saveDraft({revision:s.revision,rules:[0,1].map(i=>({id:'new-'+i,kind:'filter',body:{criteria:{from:'marker'+i+'@example.com'},action:{addLabelIds:['STARRED']}}}))});
 s=f.context.previewApply({revision:s.revision});s=f.context.startApply({revision:s.revision,token:s.preview.token});
 return {f,s};
}
const mark=(f,value)=>{f.props.MANAGER_INFLIGHT=typeof value==='string'?value:JSON.stringify(value);};
const creates=f=>f.calls.filter(x=>x==='filters.create').length;
test('a marker matching the saved revision, run and index restores the in-flight operation for recovery',()=>{
 const {f,s}=prepared();mark(f,{runId:s.run.id,revision:s.revision,index:0,startedAt:'2026-12-01T00:00:00.000Z'});
 const loaded=f.context.getWorkspace();assert.equal(loaded.revision,s.revision);assert.equal(loaded.run.inflight.index,0);assert.equal(loaded.run.inflight.startedAt,'2026-12-01T00:00:00.000Z');
 const recovered=f.context.continueApply({revision:loaded.revision,runId:s.run.id,responseMode:'batch-v2'});
 assert.equal(recovered.run.status,'uncertain');assert.equal(recovered.applyTiming.phase,'recovery');assert.equal(creates(f),0);
 const absent=f.context.resolveRecovery({revision:recovered.revision,runId:s.run.id,resolution:'absent'});
 assert.equal(absent.run.inflight,null);
 const resumed=f.context.continueApply({revision:absent.revision,runId:s.run.id,responseMode:'batch-v2'});
 assert.equal(resumed.completedOperations,2);assert.equal(creates(f),2);
});
test('a marker from an older revision or another run is ignored as stale',()=>{
 for(const patch of [{revision:-1},{runId:'other-run'}]){
  const {f,s}=prepared();mark(f,{runId:s.run.id,revision:s.revision,index:0,startedAt:'x',...patch});
  const loaded=f.context.getWorkspace();assert.equal(loaded.run.inflight,null);
  const r=f.context.continueApply({revision:loaded.revision,runId:s.run.id,responseMode:'batch-v2'});assert.equal(r.completedOperations,2);
 }
});
test('a marker left by a completed operation is stale after the result save and is not deleted',()=>{
 const {f,s}=prepared();const r=f.context.continueApply({revision:s.revision,runId:s.run.id,responseMode:'batch-v2'});
 assert.equal(r.completedOperations,2);assert.ok(f.props.MANAGER_INFLIGHT);
 assert.equal(JSON.parse(f.props.MANAGER_INFLIGHT).revision,r.revision-1);assert.equal(f.context.getWorkspace().run.inflight,null);
});
test('a marker that matches the revision and run but not the saved position fails instead of being guessed',()=>{
 for(const value of [{index:1},{index:0,sheetInflight:true},'not json',{index:'0'}]){
  const {f,s}=prepared();
  if(value.sheetInflight){const state=f.context.readWorkspace_();state.run.inflight={index:0,startedAt:'sheet'};f.context.writeWorkspace_(state);}
  const revision=JSON.parse(f.props.MANAGER_HEAD).revision;
  mark(f,typeof value==='string'?value:{runId:s.run.id,revision,index:value.index,startedAt:'x'});
  assert.throws(()=>f.context.getWorkspace(),/実行前の記録/);assert.equal(creates(f),0);
 }
});
test('the first operation is not issued when its marker cannot be stored and verified',()=>{
 for(const failure of ['marker','markerAck','markerLost']){
  const {f,s}=prepared();f.state.fail=failure;
  assert.throws(()=>f.context.continueApply({revision:s.revision,runId:s.run.id,responseMode:'batch-v2'}));
  assert.equal(creates(f),0);f.state.fail=null;assert.equal(f.context.readWorkspace_().run.index,0);
 }
});
