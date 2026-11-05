const {test}=require('node:test');
const assert=require('node:assert/strict');
const {fixture}=require('./fixture.cjs');
const plain=x=>JSON.parse(JSON.stringify(x));
const filter=(id,from=id+'@example.com')=>({id,criteria:{from},action:{addLabelIds:['Label_1']}});
const save=(f,s,rules)=>f.context.saveDraft({revision:s.revision,rules:plain(rules)});
const prepare=(f,s,backup)=>f.context.previewDraftRestore({revision:s.revision,source:'file',json:JSON.stringify(backup)});
function commit(f,s,backup,p,choices){return f.context.commitDraftRestore({revision:s.revision,source:backup?'file':'current',json:backup?JSON.stringify(backup):undefined,fingerprint:p.fingerprint,planDigest:p.digest,planChecks:p.checks,resolutions:choices||p.operations.map(o=>({id:o.id,action:'backup'}))});}
function writes(f){return f.calls.filter(x=>['filters.create','filters.remove'].includes(x));}

test('only unapplied add/update/delete deltas restore; unrelated Gmail and local drafts survive',()=>{
 const f=fixture({filters:[filter('a'),filter('b'),filter('c')]});let s=f.context.initializeWorkspace();const a=s.rules[0].id,b=s.rules[1].id;
 s.rules[0].body.criteria.subject='backup edit';s=save(f,s,[s.rules[0],s.rules[2],{id:'new',kind:'allow',email:'safe@example.com'}]);const backup=plain(s);
 f.remote.push(filter('external'));s=f.context.refreshWorkspace({revision:s.revision,discard:true});
 s.rules.find(r=>r.body?.criteria.from==='c@example.com').body.criteria.subject='current draft';s=save(f,s,s.rules);
 const before=plain(s),head=f.props.MANAGER_HEAD,log=f.sheets[0].cells.length,p=prepare(f,s,backup);
 assert.equal(p.operations.length,3);assert.ok(p.operations.every(o=>!o.conflict));assert.equal(f.props.MANAGER_HEAD,head);assert.equal(f.sheets[0].cells.length,log);
 s=commit(f,s,backup,p);assert.equal(s.rules.find(r=>r.id===a).body.criteria.subject,'backup edit');assert.ok(!s.rules.some(r=>r.id===b));
 assert.equal(s.rules.find(r=>r.body?.criteria.from==='c@example.com').body.criteria.subject,'current draft');assert.ok(s.rules.some(r=>r.body?.criteria.from==='external@example.com'));
 assert.ok(s.rules.some(r=>r.kind==='allow'&&r.email==='safe@example.com'));assert.deepEqual(plain(s.baseline),before.baseline);assert.deepEqual(plain(s.appliedRules),before.appliedRules);assert.deepEqual(writes(f),[]);
});
test('same-rule draft conflict offers current or whole backup version, never silently merges fields',()=>{
 for(const action of ['keep','backup']){
  const f=fixture({filters:[filter('a')]});let s=f.context.initializeWorkspace();s.rules[0].body.criteria.subject='backup';s=save(f,s,s.rules);const backup=plain(s);
  s=f.context.discardDraft({revision:s.revision});s.rules[0].body.action.removeLabelIds=['UNREAD'];s=save(f,s,s.rules);
  const p=prepare(f,s,backup);assert.equal(p.operations[0].conflict,true);
  s=commit(f,s,backup,p,[{id:p.operations[0].id,action}]);
  assert.equal(s.rules[0].body.criteria.subject,action==='backup'?'backup':undefined);
  assert.equal(s.rules[0].body.action.removeLabelIds?.[0],action==='keep'?'UNREAD':undefined);assert.deepEqual(writes(f),[]);
 }
});
test('external replacement ID requires explicit target; selected current ID is preserved',()=>{
 const f=fixture({filters:[filter('a')]});let s=f.context.initializeWorkspace();s.rules[0].body.criteria.subject='backup';s=save(f,s,s.rules);const backup=plain(s);
 f.remote[0]={...filter('replacement','a@example.com'),criteria:{from:'a@example.com',subject:'external'}};s=f.context.refreshWorkspace({revision:s.revision,discard:true});const id=s.rules[0].id;
 const p=prepare(f,s,backup);assert.equal(p.operations[0].current,null);assert.equal(p.operations[0].conflict,true);
 assert.throws(()=>commit(f,s,backup,p,[]),/すべて/);
 s=commit(f,s,backup,p,[{id:p.operations[0].id,action:'target',targetId:id}]);assert.equal(s.rules.length,1);assert.equal(s.rules[0].id,id);assert.equal(s.rules[0].body.criteria.subject,'backup');assert.deepEqual(plain(s.rules[0].sourceIds),['replacement']);assert.deepEqual(writes(f),[]);
});
test('unknown update target can be explicitly recreated; unknown delete cannot delete similar records',()=>{
 const f=fixture({filters:[filter('a'),filter('b')]});let s=f.context.initializeWorkspace();s.rules[0].body.criteria.subject='backup';s=save(f,s,[s.rules[0]]);const backup=plain(s);
 f.remote.splice(0,2,filter('other'));s=f.context.refreshWorkspace({revision:s.revision,discard:true});const p=prepare(f,s,backup);
 const update=p.operations.find(o=>o.type==='update'),del=p.operations.find(o=>o.type==='delete');
 assert.throws(()=>commit(f,s,backup,p),/削除対象/);
 s=commit(f,s,backup,p,[{id:update.id,action:'backup'},{id:del.id,action:'keep'}]);assert.equal(s.rules.length,2);assert.ok(s.rules.some(r=>r.body.criteria.from==='other@example.com'));
 assert.deepEqual(plain(s.rules.find(r=>r.body.criteria.subject==='backup').sourceIds),[]);
});
test('repeated ordinary addition import detects identical content instead of silently duplicating',()=>{
 const f=fixture();let s=f.context.initializeWorkspace();s=save(f,s,[{id:'added',kind:'filter',body:{criteria:{from:'a@example.com'},action:{addLabelIds:['STARRED']}}}]);const backup=plain(s);
 s=f.context.discardDraft({revision:s.revision});let p=prepare(f,s,backup);s=commit(f,s,backup,p);assert.notEqual(s.rules[0].id,'added');
 p=prepare(f,s,backup);assert.equal(p.operations[0].conflict,true);assert.equal(p.operations[0].duplicates.length,1);
 s=commit(f,s,backup,p,[{id:p.operations[0].id,action:'keep'}]);assert.equal(s.rules.length,1);
 p=prepare(f,s,backup);s=commit(f,s,backup,p,[{id:p.operations[0].id,action:'backup'}]);assert.equal(s.rules.length,2);assert.notEqual(s.rules[0].id,s.rules[1].id);
});
test('repeated allowlist addition is already present by normalized address',()=>{
 const f=fixture();let s=f.context.initializeWorkspace();s=save(f,s,[{id:'added',kind:'allow',email:'a+tag@example.com'}]);const backup=plain(s);
 s=f.context.discardDraft({revision:s.revision});s=commit(f,s,backup,prepare(f,s,backup));const p=prepare(f,s,backup);assert.equal(p.operations.length,0);assert.equal(p.already,1);
});
test('current-mode reconciliation preserves drafts without discard and adopts fresh Gmail as baseline',()=>{
 const f=fixture({filters:[filter('a'),filter('b')]});let s=f.context.initializeWorkspace();s.rules[0].body.criteria.subject='local';s=save(f,s,s.rules);
 f.remote[1]={...filter('new-b','b@example.com'),criteria:{from:'b@example.com',subject:'external'}};f.remote.push(filter('new-c'));
 const old=plain(s),p=f.context.previewDraftRestore({revision:s.revision,source:'current'});assert.equal(f.context.getWorkspace().revision,s.revision);assert.equal(p.operations.length,1);assert.equal(p.operations[0].conflict,false);
 s=commit(f,s,null,p);assert.equal(s.rules.find(r=>r.id===old.rules[0].id).body.criteria.subject,'local');assert.ok(s.rules.some(r=>r.body.criteria.subject==='external'));assert.equal(s.baseline.length,3);assert.equal(s.appliedRules.find(r=>r.id===old.rules[0].id).body.criteria.subject,undefined);assert.equal(s.dirty,true);assert.deepEqual(writes(f),[]);
});
test('missing target in current mode is deterministically selectable after external replacement',()=>{
 const f=fixture({filters:[filter('a')]});let s=f.context.initializeWorkspace();s.rules[0].body.criteria.subject='local';s=save(f,s,s.rules);f.remote[0]=filter('replacement','a@example.com');
 const p=f.context.previewDraftRestore({revision:s.revision,source:'current'});assert.equal(p.operations[0].current,null);
 s=commit(f,s,null,p,[{id:p.operations[0].id,action:'target',targetId:p.targets[0].id}]);assert.equal(s.rules[0].body.criteria.subject,'local');assert.deepEqual(plain(s.rules[0].sourceIds),['replacement']);
});
test('physical continuity can match different logical IDs; grouped ownership never guessed',()=>{
 const f=fixture({filters:[filter('a')]});let s=f.context.initializeWorkspace();s.rules[0].body.criteria.subject='backup';s=save(f,s,s.rules);const backup=plain(s);
 s=f.context.discardDraft({revision:s.revision});const state=f.context.readWorkspace_();state.rules[0].id='new-logical';state.appliedRules=plain(state.rules);f.context.writeWorkspace_(state);s=f.context.getWorkspace();
 let p=prepare(f,s,backup);assert.equal(p.operations[0].current.id,'new-logical');assert.equal(p.operations[0].conflict,false);
 backup.appliedRules.push({...plain(backup.appliedRules[0]),id:'shared'});backup.rules.push({...plain(backup.appliedRules[1])});p=prepare(f,s,backup);assert.equal(p.operations[0].current,null);assert.equal(p.operations[0].conflict,true);
});
test('stale revision, changed Gmail, changed backup, duplicate targets and invalid choices are refused',()=>{
 const f=fixture({filters:[filter('a'),filter('b')]});let s=f.context.initializeWorkspace();s.rules.forEach(r=>r.body.criteria.subject='backup');s=save(f,s,s.rules);const backup=plain(s);
 f.remote.splice(0,2,filter('replacement'));s=f.context.refreshWorkspace({revision:s.revision,discard:true});let p=prepare(f,s,backup);
 const choices=p.operations.map(o=>({id:o.id,action:'target',targetId:s.rules[0].id}));assert.throws(()=>commit(f,s,backup,p,choices),/同じ対象/);
 assert.throws(()=>commit(f,s,backup,p,[{id:p.operations[0].id,action:'keep'},{id:p.operations[0].id,action:'keep'}]),/重複/);
 const changed=plain(backup);changed.rules[0].body.criteria.subject='tampered';assert.throws(()=>commit(f,s,changed,p),/内容が変わり/);
 f.remote.push(filter('external'));assert.throws(()=>commit(f,s,backup,p),/Gmail側/);f.remote.pop();
 const stale=s;s=f.context.discardDraft({revision:s.revision});assert.throws(()=>commit(f,stale,backup,p),/更新/);assert.deepEqual(writes(f),[]);
});
test('old exports supported; malformed, mismatched owner, oversized and duplicate IDs rejected',()=>{
 const f=fixture({filters:[filter('a')]});let s=f.context.initializeWorkspace();const backup=plain(s);
 for(const version of ['manager-1','manager-2','manager-3','manager-4'])assert.equal(prepare(f,s,{...backup,version}).operations.length,0);
 for(const patch of [{schema:2},{owner:'other@example.com'},{version:'unknown'},{appliedRules:null},{rules:[backup.rules[0],backup.rules[0]]},{baseline:[]}])assert.throws(()=>prepare(f,s,{...backup,...patch}));
 assert.throws(()=>f.context.previewDraftRestore({revision:s.revision,source:'file',json:'{' }),/JSON/);
 assert.throws(()=>f.context.previewDraftRestore({revision:s.revision,source:'file',json:' '.repeat(8000001)}),/800万/);
 assert.deepEqual(writes(f),[]);
});
test('backup execution metadata is ignored and incomplete current runs prevent restoration',()=>{
 const f=fixture();let s=f.context.initializeWorkspace();s=save(f,s,[{id:'a',kind:'allow',email:'a@example.com'}]);const backup=plain(s);backup.run={status:'running',operations:[{type:'delete',id:'foreign'}]};backup.preview={token:'evil'};backup.MANAGER_HEAD='evil';
 s=f.context.discardDraft({revision:s.revision});const p=prepare(f,s,backup);assert.equal(p.partialRun,true);s=commit(f,s,backup,p);assert.equal(s.run,null);assert.equal(s.preview,null);assert.deepEqual(writes(f),[]);
 s=f.context.previewApply({revision:s.revision});s=f.context.startApply({revision:s.revision,token:s.preview.token});assert.throws(()=>prepare(f,s,backup),/未完了/);
});
test('invalid restored actions can be skipped; normal conditional never-spam is never moved',()=>{
 const f=fixture({filters:[filter('a')]});let s=f.context.initializeWorkspace();s.rules[0].body.criteria.subject='invoice';s.rules[0].body.action.removeLabelIds=['SPAM'];s=save(f,s,s.rules);const backup=plain(s);
 s=f.context.discardDraft({revision:s.revision});const missing=plain(backup);missing.rules[0].body.action.addLabelIds=['Label_missing'];let p=prepare(f,s,missing);assert.ok(p.operations[0].problem);assert.throws(()=>commit(f,s,missing,p),/ラベル/);s=commit(f,s,missing,p,[{id:p.operations[0].id,action:'keep'}]);
 p=prepare(f,s,backup);s=commit(f,s,backup,p);assert.equal(s.rules.length,1);assert.equal(s.rules[0].kind,'filter');assert.equal(s.rules[0].body.criteria.subject,'invoice');assert.ok(s.rules[0].body.action.removeLabelIds.includes('SPAM'));
});
test('unknown imported fields preserved; unsupported backup changes cannot be stripped',()=>{
 const original=filter('a');original.criteria.future={keep:true};const f=fixture({filters:[original]});let s=f.context.initializeWorkspace();const backup=plain(s);delete backup.rules[0].body.criteria.future;
 const p=prepare(f,s,backup);assert.ok(p.operations[0].problem);assert.throws(()=>commit(f,s,backup,p),/未対応/);s=commit(f,s,backup,p,[{id:p.operations[0].id,action:'keep'}]);assert.deepEqual(plain(s.rules[0].body.criteria.future),{keep:true});
});
test('owner checks and storage failure never mutate Gmail or overwrite the current head',()=>{
 for(const name of ['previewDraftRestore','commitDraftRestore']){const wrong=fixture({active:'other@example.com'});assert.throws(()=>wrong.context[name]({}));assert.deepEqual(wrong.calls,[]);}
 const f=fixture();let s=f.context.initializeWorkspace();s=save(f,s,[{id:'a',kind:'allow',email:'a@example.com'}]);const backup=plain(s);s=f.context.discardDraft({revision:s.revision});const p=prepare(f,s,backup),head=f.props.MANAGER_HEAD;
 f.state.fail='journalWrite';assert.throws(()=>commit(f,s,backup,p));f.state.fail=null;assert.equal(f.props.MANAGER_HEAD,head);assert.deepEqual(writes(f),[]);
});

test('restore accepts equivalent Gmail responses with different object and list ordering',()=>{
 for(const source of ['file','current']){
  const f=fixture({filters:[filter('a'),filter('b')],labels:[{id:'Label_1',name:'one',type:'user'},{id:'Label_2',name:'two',type:'user'}]});
  let s=f.context.initializeWorkspace();s.rules[0].body.criteria.subject='restore';s=save(f,s,s.rules);const backup=plain(s);
  if(source==='file')s=f.context.discardDraft({revision:s.revision});
  const p=source==='file'?prepare(f,s,backup):f.context.previewDraftRestore({revision:s.revision,source});
  f.remote.reverse();f.labels.reverse();
  for(let i=0;i<f.labels.length;i++){const l=f.labels[i];f.labels[i]={type:l.type,name:l.name,id:l.id};}
  const result=commit(f,s,source==='file'?backup:null,p);
  assert.equal(result.rules.find(r=>r.body.criteria.from==='a@example.com').body.criteria.subject,'restore');
  assert.deepEqual(writes(f),[]);
 }
});


test('restore mismatch diagnostics identify label and forwarding changes without exposing values',()=>{
 for(const change of ['labels','forwards']){
  const f=fixture();const s=f.context.initializeWorkspace();
  const p=f.context.previewDraftRestore({revision:s.revision,source:'current'});const head=f.props.MANAGER_HEAD;
  if(change==='labels')f.labels[0].labelListVisibility='labelHide';else f.state.fail='forwards';
  assert.throws(()=>commit(f,s,null,p),error=>{
   assert.match(error.message,change==='labels'?/相違項目: ラベル情報/:/相違項目: 転送先の取得結果/);
   assert.match(error.message,/restore-3/);assert.doesNotMatch(error.message,/@|買い物/);return true;
  });
  assert.equal(f.props.MANAGER_HEAD,head);assert.deepEqual(writes(f),[]);
 }
});
test('diagnostic hashes cannot bypass the combined restore integrity check',()=>{
 const f=fixture();const s=f.context.initializeWorkspace();const p=f.context.previewDraftRestore({revision:s.revision,source:'current'});
 p.digest='invalid';assert.throws(()=>commit(f,s,null,p),/相違項目を特定できません/);assert.deepEqual(writes(f),[]);
});
