import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {createServer,request} from 'node:http';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {fixture,origin,syntheticLegacyBaseline} from '../../../test/fixtures/admission-fixture.mjs';
import {OPENAI_ASSISTANT_ID,OPENAI_MODEL,OPENAI_RESERVATION_MICROS,OPENAI_RESPONSES_ENDPOINT,RETIRED_OPENAI_ASSISTANT_ID,RETIRED_OPENAI_MODEL,supportedAdmissionAssistant,validOpenaiEnrollment,openaiCreditEvidenceCurrent} from '../src/admission-enrollment.mjs';
import {admissionConfigurationDigest,createRuntimeAdmissionHandlers,prepareAdmissionRuntime} from '../src/admission-runtime.mjs';
import {admissionHash} from '../src/admission-store.mjs';
import {openaiHttpsFetch} from '../src/https-fetch.mjs';
import {CONSOLE_HTML,createBootstrapState,createOwnerAuth,startOracleService} from '../src/oracle-service.mjs';
import {admissionConsoleHtml} from '../src/admission-ui.mjs';
import {canonical} from '../src/protocol.mjs';

const apiKey='sk-fixture_only_never_used_with_openai';
const linuxOnly={skip:process.platform!=='linux'||process.getuid()!==0?'Requires Linux root-controlled fixture enrollments.':false};
function enrollment(owner,at,budgetMicros=5000000){
 return {v:1,provider:'openai',model:OPENAI_MODEL,owner,organizationId:'org-fixture',projectId:'proj_fixture',
  keySha256:admissionHash(apiKey),accountPlan:'Promotional credits',noPaidFallback:true,verifiedAt:at-1000,
  enrolledAt:at-1000,creditExpiresAt:at+172800000,creditBalanceMicros:100000000,budgetMicros,evidenceRef:'synthetic-fixture'};
}

test('credit evidence has a fixed funding ceiling and an expiry, and the opt-in console identifies OpenAI',async()=>{
 const at=Date.now(),e=enrollment('owner',at);
 assert.equal(validOpenaiEnrollment(e),true);
 assert.equal(validOpenaiEnrollment({...e,budgetMicros:5000001}),false);
 assert.equal(validOpenaiEnrollment({...e,creditBalanceMicros:OPENAI_RESERVATION_MICROS-1}),false);
 assert.equal(validOpenaiEnrollment({...e,model:RETIRED_OPENAI_MODEL}),false);
 assert.equal(supportedAdmissionAssistant(RETIRED_OPENAI_ASSISTANT_ID),false);
 assert.equal(openaiCreditEvidenceCurrent(e,at),true);
 assert.equal(openaiCreditEvidenceCurrent(e,e.verifiedAt+86400000),false);
 assert.equal(openaiCreditEvidenceCurrent({...e,creditExpiresAt:at+30000},at,30000),false);
 assert.equal(prepareAdmissionRuntime(),null);
 assert.throws(()=>prepareAdmissionRuntime({activationEnabled:true,config:{assistantId:OPENAI_ASSISTANT_ID},env:{}}),/admission_configuration_invalid/);
 await assert.rejects(openaiHttpsFetch('https://fixture.invalid/v1/responses',{}),/transport_endpoint_rejected/);
 const html=admissionConsoleHtml(CONSOLE_HTML,{activationEnabled:true,workspaceEnabled:true,openaiEnabled:true});
 assert.match(html,/<dt>OpenAI availability<\/dt>/);
 assert.match(html,/OpenAI · GPT-6 Luna/);
 assert.doesNotMatch(admissionConsoleHtml(CONSOLE_HTML,{activationEnabled:true,workspaceEnabled:true}),/<dt>OpenAI availability<\/dt>/);
});

async function startFixture(t,{budget=5000000,outcome='answer',regularConsole}={}){
 const f=await fixture(t);
 const {ownerId,taskId}=f.binding;
 const e=enrollment(ownerId,f.now(),budget),enrollmentId=admissionHash(canonical(e));
 const protectedDir=join(f.dir,'protected'),markers=join(f.dir,'markers'),stateDir=join(f.dir,'owner');
 for(const [dir,mode]of [[protectedDir,0o750],[markers,0o700],[stateDir,0o700]])mkdirSync(dir,{mode});
 function protectedFile(name,value,mode=0o640){
  const file=join(protectedDir,name);
  writeFileSync(file,value,{mode});
  return file;
 }
 const catalogue={...f.catalogue,assistantId:OPENAI_ASSISTANT_ID,enrollmentId,entries:[]};
 const baseline=canonical({...syntheticLegacyBaseline(f),assistantId:OPENAI_ASSISTANT_ID,enrollmentId})+'\n';
 const config={enabled:true,consoleEnabled:true,admissionEnabled:true,workspaceEnabled:true,consoleOrigins:[origin],
  consoleAuthDir:stateDir,admissionSignedBridgeEnabled:false,admissionReusableBoardEnabled:true,ownerId,allowedTaskId:taskId,
  assistantId:OPENAI_ASSISTANT_ID,keyId:'fixture',secret:'SYNTHETIC_HMAC_ONLY_NEVER_A_REAL_SECRET_123',dbPath:f.dbPath,port:0,
  admissionLegacyBaselineFile:protectedFile('baseline.json',baseline),admissionLegacyBaselineSha256:admissionHash(baseline),
  admissionCatalogueFile:join(protectedDir,'catalogue.json')};
 const configurationSha256=admissionConfigurationDigest({config,enrollmentId,keySha256:e.keySha256,markerDirectory:markers});
 protectedFile('catalogue.json',canonical({v:1,catalogue,costEnrollment:e,configurationSha256})+'\n');
 const env={BRIDGE_PROVIDER:'openai',OPENAI_PILOT_ENABLED:'true',OPENAI_PILOT_MARKER_DIRECTORY:markers,
  OPENAI_CREDIT_ENROLLMENT_FILE:protectedFile('enrollment.json',canonical(e)+'\n'),
  OPENAI_API_KEY_FILE:protectedFile('api-key',apiKey,0o600)};
 if(regularConsole)Object.assign(env,{BRIDGE_WORKSPACE_OWNER_ORIGIN:regularConsole.origin,
  BRIDGE_WORKSPACE_LINK_KEY_FILE:protectedFile('workspace-link',regularConsole.key)});
 const code=Buffer.alloc(32,8).toString('base64url');
 writeFileSync(join(stateDir,'auth-state.json'),JSON.stringify(createBootstrapState({code,createdAt:f.now(),expiresAt:f.now()+900000})),{mode:0o600});
 const session=await createOwnerAuth({stateDir}).setup({code,password:'SYNTHETIC WORKSPACE FIXTURE 9!'});
 const headers={origin,'sec-fetch-site':'same-origin',host:'fixture.invalid','content-type':'application/json',
  cookie:'__Host-PicardSession='+session.token};
 const latch=join(markers,'.groq-cost-'+enrollmentId+'.pending');
 let calls=0,grantId,service;
 const options={activationEnabled:true,config,env,now:f.now,async openaiFetchImpl(url,options){
  calls++;
  try{
   assert.equal(url,OPENAI_RESPONSES_ENDPOINT);
   assert.equal(options.redirect,'error');
   assert.equal(options.headers.Authorization,'Bearer '+apiKey);
   assert.equal(options.headers['OpenAI-Organization'],e.organizationId);
   assert.equal(options.headers['OpenAI-Project'],e.projectId);
   const body=JSON.parse(options.body);
   assert.equal(body.model,OPENAI_MODEL);
   assert.deepEqual(body.reasoning,{effort:'none'});
   assert.equal(body.max_output_tokens,4096);
   assert.equal(body.service_tier,'default');
   assert.equal(body.store,false);
   assert.deepEqual(body.tools,[]);
   assert.match(body.input,/Write a synthetic explanation\./);
   const marker=JSON.parse(readFileSync(join(markers,'groq-once-'+grantId+'.consumed'),'utf8'));
   assert.equal(marker.provider,'openai');
   assert.equal(marker.state,'consumed-before-io');
   assert.equal(existsSync(latch),true);
  }catch(error){t.diagnostic(error.stack);throw error;}
  if(outcome==='credits')return Response.json({error:{code:'credit_balance_exhausted'}},{status:429});
  if(outcome==='timeout')throw new DOMException('Synthetic private transport message','TimeoutError');
  return Object.assign(Response.json({object:'response',model:OPENAI_MODEL,status:'completed',
   output:[{type:'reasoning'},{type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:'Synthetic answer.'}]}],
   usage:{input_tokens:80,output_tokens:20,total_tokens:100}}),{requestId:'req_synthetic_1'});
 }};
 async function start(){
  const feature=prepareAdmissionRuntime(options);
  service=await startOracleService(config,feature.adapter,{installSignals:false,admissionFactory:feature.attach,intervalMs:20});
 }
 async function restart(){await service.shutdown();await start();}
 async function send(path,body,{port=service.address().port,requestHeaders=headers}={}){
  return new Promise((resolve,reject)=>{
   const req=request('http://127.0.0.1:'+port+path,{method:body?'POST':'GET',headers:requestHeaders},res=>{
    const chunks=[];
    res.on('data',chunk=>chunks.push(chunk));
    res.on('error',reject);
    res.on('end',()=>{
     try{resolve({status:res.statusCode,body:JSON.parse(Buffer.concat(chunks).toString('utf8'))});}
     catch(error){reject(error);}
    });
   });
   req.once('error',reject);
   req.setTimeout(5000,()=>req.destroy(Error('fixture_timeout')));
   req.end(body?JSON.stringify(body):undefined);
  });
 }
 async function approve(){
  const before=calls;
  const draft=await send('/workspace/drafts',{requestId:randomUUID(),taskId:'',title:'Synthetic brief',
   requestText:'Write a synthetic explanation.',context:'',purpose:'sanitized-source-proposal'});
  assert.equal(draft.status,201,JSON.stringify(draft.body));
  const {payload,draftSha256}=draft.body.draft;
  assert.equal(payload.assistantId,OPENAI_ASSISTANT_ID);
  grantId=payload.grantId;
  const proof=await send('/workspace/approvals',{requestId:payload.requestId});
  assert.equal(proof.status,200,JSON.stringify(proof.body));
  assert.equal(calls,before);
  const exact={requestId:payload.requestId,draftSha256,nonce:proof.body.nonce,approve:true};
  assert.equal((await send('/workspace/requests',exact)).status,201);
  return {ref:payload.eventId,exact};
 }
 async function waitFor(ref,state){
  let result;
  for(let attempt=0;attempt<80;attempt++){
   result=await send('/workspace/requests/'+ref);
   if(result.body.state===state)return result.body;
   await new Promise(resolve=>setTimeout(resolve,20));
  }
  assert.fail(JSON.stringify(result.body));
 }
 await start();
 return {send,approve,waitFor,restart,start,stop:()=>service.shutdown(),latch,tick:f.tick,calls:()=>calls,dbPath:f.dbPath,
  address:()=>service.address(),binding:{...f.binding,assistantId:OPENAI_ASSISTANT_ID,enrollmentId,configurationSha256},
  directCookie:headers.cookie,expectGrant:id=>{grantId=id;}};
}

function saveFixtureAsRetiredRequest(dbPath,ref){
 const db=new DatabaseSync(dbPath);
 try{
  const row=db.prepare('SELECT payload_json,result_json FROM relay_jobs WHERE event_id=?').get(ref);
  const payload=JSON.parse(row.payload_json);
  payload.assistantId=RETIRED_OPENAI_ASSISTANT_ID;
  delete payload.payloadHash;
  payload.payloadHash=admissionHash(canonical(payload));
  const payloadJson=canonical(payload);
  const result=JSON.parse(row.result_json);
  result.assistantId=RETIRED_OPENAI_ASSISTANT_ID;
  result.payloadHash=payload.payloadHash;
  result.body='[OpenAI / '+RETIRED_OPENAI_MODEL+']\nSynthetic answer.';
  result.providerUsage.model=RETIRED_OPENAI_MODEL;
  const prefix='picard-admission:v1:';
  const approvalPrefix=prefix+'owner-console:'+ref+':';
  const {nonce}=db.prepare('SELECT nonce FROM relay_nonces WHERE nonce GLOB ?').get(approvalPrefix+'*');
  const record=JSON.parse(Buffer.from(nonce.slice(approvalPrefix.length),'base64url').toString('utf8'));
  const oldAssociation=prefix+'enrollment:'+record.approval.enrollmentId+':'+ref;
  record.approval.enrollmentId='f'.repeat(64);
  record.workSha256=admissionHash(payloadJson);
  db.exec('BEGIN');
  db.prepare('UPDATE relay_jobs SET payload_json=?,payload_hash=?,result_json=? WHERE event_id=?').run(payloadJson,payload.payloadHash,canonical(result),ref);
  db.prepare('UPDATE relay_nonces SET nonce=? WHERE nonce=?').run(approvalPrefix+Buffer.from(canonical(record)).toString('base64url'),nonce);
  db.prepare('UPDATE relay_nonces SET nonce=? WHERE nonce=?').run(prefix+'enrollment:'+record.approval.enrollmentId+':'+ref,oldAssociation);
  db.exec('COMMIT');
 }finally{db.close();}
}

test('the private owner workspace dispatches exactly once and keeps the reserved budget through restart',linuxOnly,async t=>{
 const f=await startFixture(t,{budget:OPENAI_RESERVATION_MICROS});
 try{
  const config=(await f.send('/workspace/config')).body;
  assert.equal(config.provider,'OpenAI');
  assert.equal(config.ready,true);
  assert.equal(f.calls(),0);
  const {ref,exact}=await f.approve();
  const saved=await f.waitFor(ref,'completed');
  assert.equal(saved.result.body,'[OpenAI / '+OPENAI_MODEL+']\nSynthetic answer.');
  assert.equal(saved.provenance.providerUsage.requestId,'req_synthetic_1');
  assert.equal(saved.provenance.providerUsage.totalTokens,100);
  await f.send('/workspace/requests',exact);
  assert.equal(f.calls(),1);
  assert.equal(existsSync(f.latch),false);
  await f.restart();
  assert.equal((await f.send('/workspace/config')).body.ready,false);
  assert.equal((await f.send('/workspace/requests/'+ref)).body.result.sha256,saved.result.sha256);
  assert.equal(f.calls(),1);
 }finally{await f.stop();}
});

test('an approved GPT-5 mini result remains readable and reserved after switching to GPT-6 Luna',linuxOnly,async t=>{
 const f=await startFixture(t,{budget:OPENAI_RESERVATION_MICROS});
 try{
  const {ref}=await f.approve();
  await f.waitFor(ref,'completed');
  await f.stop();
  saveFixtureAsRetiredRequest(f.dbPath,ref);
  await f.start();
  const historical=await f.send('/workspace/requests/'+ref);
  assert.equal(historical.status,200);
  assert.equal(historical.body.result.body,'[OpenAI / '+RETIRED_OPENAI_MODEL+']\nSynthetic answer.');
  assert.equal(historical.body.provenance.providerUsage.model,RETIRED_OPENAI_MODEL);
  assert.equal(historical.body.provenance.providerUsage.requestId,'req_synthetic_1');
  const current=(await f.send('/workspace/config')).body;
  assert.equal(current.model,OPENAI_MODEL);
  assert.equal(current.ready,false);
  assert.equal(f.calls(),1);
 }finally{await f.stop();}
});

test('the regular console session can approve one capped OpenAI request without a separate login',linuxOnly,async t=>{
 const regularOrigin='https://regular.fixture.invalid',token=Buffer.alloc(32,21).toString('base64url'),key=Buffer.alloc(32,9).toString('base64url');
 let signedIn=true,primaryHandler;
 const auth={authenticate:async value=>signedIn&&value===token};
 const primary=createServer(async(req,res)=>{
  if(await primaryHandler?.(req,res))return;
  res.writeHead(404,{'Content-Type':'application/json'}).end('{"error":"not_registered"}');
 });
 await new Promise(resolve=>primary.listen(0,'127.0.0.1',resolve));
 t.after(()=>new Promise(resolve=>primary.close(resolve)));
 const port=primary.address().port,headers={host:'regular.fixture.invalid',origin:regularOrigin,'sec-fetch-site':'same-origin',
  'content-type':'application/json',cookie:'__Host-PicardSession='+token,'x-picard-workspace':'openai'};
 const f=await startFixture(t,{budget:OPENAI_RESERVATION_MICROS,regularConsole:{origin:regularOrigin,key}});
 t.after(()=>f.stop());
 primaryHandler=createRuntimeAdmissionHandlers({auth,store:{localTestOnly:false},binding:f.binding,origins:[regularOrigin],
  loadPolicy:()=>null,openaiWorkspacePort:f.address().port,workspaceLinkKey:key});
 const through=(path,body,options={})=>f.send(path,body,{port,requestHeaders:{...headers,...options}});

 const cfg=await through('/workspace/config');
 assert.equal(cfg.status,200);assert.equal(cfg.body.model,OPENAI_MODEL);assert.equal(cfg.body.ready,true);
 assert.equal((await through('/workspace/config',undefined,{cookie:f.directCookie})).status,401);
 assert.equal((await through('/workspace/config',undefined,{origin:'https://other.fixture.invalid'})).status,403);
 assert.equal((await through('/workspace/clients')).status,404);
 assert.equal((await f.send('/linked-workspace/workspace/config',undefined,{requestHeaders:{host:'regular.fixture.invalid',
  'x-picard-linked-session':token,'x-picard-linked-expiry':String(Date.now()+6000),'x-picard-linked-proof':'B'.repeat(43)}})).status,401);
 const rb=await through('/workspace/drafts',{requestId:randomUUID(),taskId:'board-task-fixture',title:'Same-console test',
  requestText:'Write a synthetic explanation.',context:'',purpose:'sanitized-source-proposal'});
 assert.equal(rb.status,201,JSON.stringify(rb.body));
 const {payload,draftSha256}=rb.body.draft;
 f.expectGrant(payload.grantId);
 const approval=await through('/workspace/approvals',{requestId:payload.requestId});
 assert.equal(approval.status,200);
 const exact={requestId:payload.requestId,draftSha256,nonce:approval.body.nonce,approve:true};
 assert.equal(f.calls(),0);
 assert.equal((await through('/workspace/requests',exact)).status,201);
 const saved=await f.waitFor(payload.eventId,'completed');
 const fromRegular=await through('/workspace/requests/'+payload.eventId);
 assert.equal(fromRegular.body.result.sha256,saved.result.sha256);
 assert.equal(fromRegular.body.request.taskId,'board-task-fixture');
 assert.equal((await through('/workspace/config')).body.ready,false);
 signedIn=false;
 assert.equal((await through('/workspace/requests/'+payload.eventId)).status,401);
 assert.equal((await f.send('/workspace/requests/'+payload.eventId)).status,200);
 assert.equal(f.calls(),1);
});

for(const [outcome,state,reason]of [['credits','blocked','provider_payment'],['timeout','uncertain','outcome_uncertain']]){
 test('a '+outcome+' outcome halts the pilot without replay',linuxOnly,async t=>{
  const f=await startFixture(t,{outcome});
  try{
   const {ref,exact}=await f.approve();
   const saved=await f.waitFor(ref,state);
   assert.equal(saved.reasonCode,reason);
   assert.equal(existsSync(f.latch),true);
   await f.restart();
   await f.send('/workspace/requests',exact);
   assert.equal((await f.send('/workspace/config')).body.ready,false);
   assert.equal((await f.send('/workspace/requests/'+ref)).body.state,state);
   assert.equal(f.calls(),1);
  }finally{await f.stop();}
 });
}

test('stale evidence stops fresh approvals without a provider call',linuxOnly,async t=>{
 const f=await startFixture(t);
 try{
  f.tick(86400000);
  assert.equal((await f.send('/workspace/config')).body.ready,false);
  assert.equal(f.calls(),0);
 }finally{await f.stop();}
});
