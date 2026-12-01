// Real Chromium and application functions; all Google services are in-memory fixtures.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {fixture}=require('./fixture.cjs');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright');
function prepared(){
 const f=fixture();let s=f.context.initializeWorkspace();
 s=f.context.saveDraft({revision:s.revision,rules:Array.from({length:5},(_,i)=>({id:'new-'+i,kind:'filter',body:{criteria:{from:'batch'+i+'@example.com'},action:{addLabelIds:['STARRED']}}}))});
 s=f.context.previewApply({revision:s.revision});f.context.startApply({revision:s.revision,token:s.preview.token});return f;
}
(async()=>{
 const browser=await chromium.launch({headless:true});
 const errors=[];
 async function open(f,handler,timeout=false){
  const p=await browser.newPage({viewport:{width:390,height:844},isMobile:true,hasTouch:true});p.setDefaultTimeout(10000);p.on('pageerror',e=>errors.push(e.message));
  await p.exposeFunction('backend',handler||((name,arg)=>JSON.parse(JSON.stringify(f.context[name](arg)))));
  await p.goto('about:blank');
  await p.evaluate(shortTimeout=>{
   function runner(ok,bad){return new Proxy({withSuccessHandler:fn=>runner(fn,bad),withFailureHandler:fn=>runner(ok,fn)},{get(target,key){return key in target?target[key]:arg=>window.backend(key,arg).then(ok,e=>bad({message:e.message}));}});}
   window.google={script:{run:runner()}};
   if(shortTimeout){const original=window.setTimeout;window.setTimeout=(fn,delay,...args)=>original(fn,delay===90000?250:delay,...args);}
  },timeout);
  await p.setContent(fs.readFileSync('app/Index.html','utf8'));
  await p.getByText('保存した状態を表示しました。編集内容は下書きに保存されます。',{exact:true}).waitFor();return p;
 }
 try{
  const f=prepared();let calls=0,release;const gate=new Promise(resolve=>release=resolve);
  const p=await open(f,async(name,arg)=>{if(name==='continueApply'&&++calls===2)await gate;return JSON.parse(JSON.stringify(f.context[name](arg)));});
  await p.evaluate(()=>{window.firstRow=document.querySelector('.row');});
  await p.locator('#continue').click();
  await p.locator('#run-status').filter({hasText:'3 / 5操作完了'}).waitFor();
  assert.equal(await p.evaluate(()=>window.firstRow===document.querySelector('.row')),true);
  assert.equal(f.remote.length,3);assert.match(await p.locator('#run-current').innerText(),/今回の開始対象/);
  assert.match(await p.locator('#apply-timing').textContent(),/操作 1〜3（3操作完了・通信内の合計）/);
  assert.match(await p.locator('#apply-timing').textContent(),/1操作あたりの通信平均/);
  assert.match(await p.locator('#apply-timing').textContent(),/Gmail確認 [\d.]+秒（1回）、実行前記録 [\d.]+秒/);
  await p.screenshot({path:'artifacts/batch-progress-mobile.png'});
  release();await p.getByText('反映しました（追加5件・削除0件）',{exact:true}).waitFor();
  assert.equal(calls,3);assert.equal(f.remote.length,5);assert.equal(await p.locator('#run-panel').isHidden(),true);
  assert.match(await p.locator('#apply-timing').textContent(),/操作 4〜5（2操作完了/);assert.match(await p.locator('#apply-timing').textContent(),/最終確認/);
  await p.locator('#menu').click();await p.getByText('直近5回の反映処理時間',{exact:true}).click();
  await p.screenshot({path:'artifacts/batch-timing-mobile.png'});await p.close();

  // Invalid compact replies must not partially update the local state.
  const checks=await open(prepared());
  const validation=await checks.evaluate(()=>{
   const original=copy(model.state),r=original.run;
   const valid={responseType:'apply-batch-v2',runId:r.id,baseRevision:original.revision,baseIndex:0,revision:original.revision+3,index:3,completedOperations:3,status:'running',inflight:null,error:''};
   const patches=[{completedOperations:0},{completedOperations:4},{completedOperations:1.5},{completedOperations:undefined},{baseIndex:1},{index:2},{index:99},{index:3.5},{runId:'other'},{baseRevision:-1},{revision:original.revision+2},{revision:original.revision+6},{responseType:'apply-batch-v1'},{status:'uncertain'},{inflight:{}},{error:'bad'},{responseType:'unknown'}];
   for(const patch of patches){model.state=copy(original);const before=JSON.stringify(model.state);let rejected=false;try{acceptApply({...valid,...patch});}catch(e){rejected=e.message.includes('自動続行を停止');}if(!rejected||JSON.stringify(model.state)!==before)return false;}
   for(const count of [1,2,3]){model.state=copy(original);acceptApply({...valid,completedOperations:count,index:count,revision:original.revision+count});if(model.state.run.index!==count)return false;}
   model.state=copy(original);acceptApply({...valid,responseType:'apply-progress-v1',index:1,revision:original.revision+1});if(model.state.run.index!==1)return false;
   return true;
  });assert.equal(validation,true);
  const recoveryTiming=await checks.evaluate(()=>{
   const timing={phase:'recovery',completedOperations:0,baseIndex:0,totalMs:100,readMs:0,gmailCheckMs:0,gmailCheckCount:null,saveMs:0,gmailMutationMs:0,responseMs:0};
   showApplyTiming({applyTiming:timing},100);return document.getElementById('apply-timing').textContent;
  });assert.match(recoveryTiming,/回数未計測/);await checks.close();

  // A malformed response stops the loop after one server batch; explicit reload recovers progress.
  const bad=prepared();let badCalls=0;
  const bp=await open(bad,(name,arg)=>{const r=JSON.parse(JSON.stringify(bad.context[name](arg)));if(name==='continueApply'&&++badCalls===1)r.completedOperations=4;return r;});
  await bp.locator('#continue').click();await bp.locator('#status').filter({hasText:'自動続行を停止'}).waitFor();assert.equal(badCalls,1);assert.equal(bad.remote.length,3);
  await bp.locator('#menu').click();await bp.locator('#reload').click();await bp.locator('#run-status').filter({hasText:'3 / 5操作完了'}).waitFor();
  await bp.locator('#continue').click();await bp.getByText('反映しました（追加5件・削除0件）',{exact:true}).waitFor();assert.equal(bad.remote.length,5);await bp.close();

  // Old servers ignore the new mode and still return full single-operation states.
  const old=prepared();let oldCalls=0;
  const op=await open(old,(name,arg)=>{if(name==='continueApply'){oldCalls++;arg={...arg,responseMode:undefined};}return JSON.parse(JSON.stringify(old.context[name](arg)));});
  await op.locator('#continue').click();await op.getByText('反映しました（追加5件・削除0件）',{exact:true}).waitFor();assert.equal(oldCalls,6);await op.close();

  // Timeout after server work: ignore the late reply and require explicit reload, never resend.
  const lost=prepared();let lostCalls=0,releaseLost;const lostGate=new Promise(resolve=>releaseLost=resolve);
  const lp=await open(lost,async(name,arg)=>{const r=JSON.parse(JSON.stringify(lost.context[name](arg)));if(name==='continueApply'&&++lostCalls===1)await lostGate;return r;},true);
  await lp.locator('#continue').click();await lp.locator('#status').filter({hasText:'応答を確認できません'}).waitFor();assert.equal(lostCalls,1);assert.equal(lost.remote.length,3);
  releaseLost();await lp.evaluate(()=>new Promise(resolve=>setTimeout(resolve,100)));
  assert.match(await lp.locator('#run-status').innerText(),/0 \/ 5操作完了/);assert.equal(lostCalls,1);
  await lp.locator('#menu').click();await lp.locator('#reload').click();await lp.locator('#run-status').filter({hasText:'3 / 5操作完了'}).waitFor();
  await lp.locator('#continue').click();await lp.getByText('反映しました（追加5件・削除0件）',{exact:true}).waitFor();assert.equal(lost.remote.length,5);assert.equal(lostCalls,3);await lp.close();
  assert.deepEqual(errors,[]);
  console.log('PASS: 3+2 operations and separate finalization, aggregate/average timing, DOM retention, malformed replies, legacy full/compact compatibility, late timeout reply ignored, reload/resume without duplicate mutations.');
 }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
