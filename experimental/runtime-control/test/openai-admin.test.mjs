import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Readable} from 'node:stream';
import {createWorkspaceHandler} from '../src/admission-handler.mjs';
import {readAdminReply} from '../src/admission-runtime.mjs';
import {adminStatus,planChange,withRollback} from '../../../scripts/picard-openai-credit-refresh.mjs';
import {CONSOLE_HTML,createConsoleHandler} from '../src/oracle-service.mjs';
import {admissionConsoleHtml} from '../src/admission-ui.mjs';

const now=Date.now();
const current={projectId:'proj_fixture',organizationId:'org-fixture',model:'gpt-6-luna',creditBalanceMicros:100000000,
 verifiedAt:now-1000,creditExpiresAt:now+2*86400000,budgetMicros:5000000,keySha256:'b'.repeat(64)};
const health={providerReady:true,serviceReady:true,resultRecoveryReady:true,busy:false,unresolvedInvoking:0,ledgerStateCounts:{completed:2}};
const markerNames=[1,2].map(i=>'groq-once-00000000-0000-4000-8000-00000000000'+i+'.consumed');
const fixture={current,markerNames,health,keyUpdatedAt:now-2000,now};
const status=adminStatus(fixture);
const limit={action:'limit',confirm:true,budgetMicros:2000000,revision:status.revision};
const rotate={action:'key',confirm:true,revision:status.revision,key:'sk-proj-'+'synthetic'.repeat(4)};

test('admin reports promotional credit, reservations, measured spend or unknown separately',()=>{
 assert.equal(status.spendMicros,null);
 assert.equal(status.reservedMicros,50000);
 assert.equal(status.creditBalanceMicros,100000000);
 assert.ok(status.editable);
 const observed={...current,spendMicros:0,spendAt:now};
 assert.equal(adminStatus({...fixture,spend:observed}).spendMicros,0);
 assert.equal(adminStatus({...fixture,spend:{...observed,projectId:'proj_other'}}).spendMicros,null);
 assert.deepEqual(readAdminReply(JSON.stringify({...status,key:rotate.key,other:'private'})),status);
 assert.throws(()=>readAdminReply(JSON.stringify({...status,budgetMicros:5000001})));
 assert.throws(()=>readAdminReply(JSON.stringify({error:rotate.key})));
 for(const overrides of [{health:{...health,busy:true}},{health:{...health,ledgerStateCounts:{queued:1}}},
  {health:{...health,draining:true}},{markerNames:[...markerNames,'.groq-cost-stopped.pending']},{now:now+86400000}]){
  assert.equal(adminStatus({...fixture,...overrides}).editable,false);
 }
});

test('a change cannot overwrite newer credit evidence, reset reservations or raise the hard ceiling',async()=>{
 assert.deepEqual(await planChange(limit,status,current),{budgetMicros:2000000});
 for(const budgetMicros of [0,-1,30000,49999,5010000,NaN,'1000000',1.5]) {
  await assert.rejects(planChange({...limit,budgetMicros},status,current),{reason:'insufficient'});
 }
 const lowered={...current,budgetMicros:2000000};
 const updated=adminStatus({...fixture,current:lowered});
 assert.equal(updated.reservedMicros,status.reservedMicros);
 assert.deepEqual(await planChange({...limit,revision:updated.revision,budgetMicros:5000000},updated,lowered),{budgetMicros:5000000});
 for(const next of [updated,adminStatus({...fixture,markerNames:[]}),adminStatus({...fixture,current:{...current,verifiedAt:now}})]){
  await assert.rejects(planChange(limit,next,current),{reason:'changed'});
 }
 await assert.rejects(planChange({...limit,confirm:false},status,current),{reason:'stopped'});
 await assert.rejects(planChange({...limit,verifiedAt:now},status,current));
});

test('key validation uses only fixed project model metadata and returns no key',async()=>{
 let calls=0;
 const change=await planChange(rotate,status,current,async(url,options)=>{
  calls++;
  assert.equal(url,'https://api.openai.com/v1/models/'+current.model);
  assert.equal(options.method,'GET');
  assert.equal(options.redirect,'error');
  assert.equal(options.headers['OpenAI-Project'],current.projectId);
  assert.equal(options.headers['OpenAI-Organization'],current.organizationId);
  return {status:200,json:async()=>({id:current.model,object:'model'})};
 });
 assert.equal(calls,1);
 assert.deepEqual(Object.keys(change),['keySha256']);
 assert.match(change.keySha256,/^[a-f0-9]{64}$/);
 await assert.rejects(planChange(rotate,status,{...current,...change},()=>assert.fail()),{reason:'same_key'});
 for(const response of [()=>({status:403}),()=>({status:200,json:()=>({id:'other'})}),()=>{throw Error(rotate.key);}]){
  await assert.rejects(planChange(rotate,status,current,response),{reason:'invalid_key',message:'Change refused'});
 }
 for(const bad of [{...rotate,key:'invalid'},{...rotate,projectId:'other'},{...rotate,budgetMicros:0}])
  await assert.rejects(planChange(bad,status,current,()=>assert.fail()),{reason:'invalid_key'});
});

test('a failed restart restores the prior configuration before reporting rollback',async()=>{
 const actions=[];
 await assert.rejects(withRollback(async()=>{actions.push('apply');throw Error();},async()=>actions.push('restore')),{reason:'rollback'});
 assert.deepEqual(actions,['apply','restore']);
 await withRollback(async()=>actions.push('save'),async()=>assert.fail());
});

test('only a recent owner session can submit a confirmed change on the regular console',async()=>{
 const token='A'.repeat(43), calls=[];
 let fresh=true;
 const handler=createWorkspaceHandler({enabled:true,binding:{ownerId:'owner'},origins:['https://fixture.invalid'],
  store:{recordAttempt(){}},loadPolicy:()=>({}),auth:{authenticate:(value,opts)=>value===token&&(!opts?.fresh||fresh)},
  openaiAdmin:async body=>{calls.push(body);return status;}});
 async function send(body,extra={}){
  const req=Readable.from(body?[Buffer.from(JSON.stringify(body))]:[]);
  Object.assign(req,{url:'/workspace/openai-admin',method:body?'POST':'GET',headers:{host:'fixture.invalid',origin:'https://fixture.invalid',
   'content-type':'application/json',cookie:'__Host-PicardSession='+token,...extra}});
  const result={};
  await handler(req,{writeHead(code,headers){result.code=code;assert.match(headers['Cache-Control'],/no-store/);},end(data){result.data=JSON.parse(data);}});
  assert.ok(!JSON.stringify(result).includes(rotate.key));
  return result.code;
 }
 assert.equal(await send(undefined,{cookie:''}),401);
 assert.equal(await send(undefined,{authorization:'Bearer test'}),403);
 assert.equal(await send(rotate,{origin:'https://elsewhere.invalid'}),403);
 assert.equal(await send(rotate,{'x-picard-workspace':'openai'}),403);
 fresh=false;
 assert.equal(await send(limit),401);
 assert.equal(await send(rotate),401);
 assert.equal(calls.length,0);
 assert.equal(await send(),200);
 fresh=true;
 for(const invalid of [{...limit,budgetMicros:5010000},{...rotate,confirm:false},{...rotate,action:'status'},{...limit,key:rotate.key}])
  assert.equal(await send(invalid),400);
 assert.equal(await send(rotate),200);
 assert.equal(await send(limit),200);
 assert.deepEqual(calls,[{action:'status'},rotate,limit]);
});

test('OpenAI settings only appear on a regular console with a linked pilot',()=>{
 const html=linked=>admissionConsoleHtml(CONSOLE_HTML,{activationEnabled:true,workspaceEnabled:true,openaiCompanionEnabled:linked});
 assert.doesNotMatch(html(false),/oa-panel/);
 const panel=html(true);
 assert.doesNotMatch(panel.split('<script>')[1].split('</script>')[0],/\r/);
 assert.doesNotThrow(()=>createConsoleHandler({html:panel}));
 assert.match(panel,/id="oa-menu"/);
 assert.match(panel,/type="password" id="oa-key"/);
 assert.match(panel,/id="oa-confirm" type="checkbox" required/);
 assert.doesNotThrow(()=>new Function(panel.split('<script>')[1].split('</script>')[0]));
});
