import {test} from 'node:test';
import assert from 'node:assert/strict';
import {existsSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {request} from 'node:http';
import {fixture,origin,syntheticLegacyBaseline} from '../../../test/fixtures/admission-fixture.mjs';
import {CLOUDFLARE_ASSISTANT_ID,CLOUDFLARE_MODEL} from '../src/admission-enrollment.mjs';
import {cloudflareInferenceEndpoint,createCloudflareWorkersAI} from '../src/https-fetch.mjs';
import {admissionConfigurationDigest,prepareAdmissionRuntime} from '../src/admission-runtime.mjs';
import {admissionHash} from '../src/admission-store.mjs';
import {createBootstrapState,createOwnerAuth,startOracleService} from '../src/oracle-service.mjs';
import {canonical} from '../src/protocol.mjs';

const accountId='a'.repeat(32);
const analyticsToken='SYNTHETIC_ANALYTICS_TOKEN_ONLY';
const inferenceToken='SYNTHETIC_INFERENCE_TOKEN_ONLY';
const analyticsUrl='https://api.cloudflare.com/client/v4/graphql';
const inferenceUrl=cloudflareInferenceEndpoint(accountId);
const observed=total=>Response.json({data:{viewer:{accounts:[{
 aiInferenceAdaptiveGroups:total===null?[]:[{sum:{totalNeurons:total}}],
}]}}});

test('reads account-wide usage without a model call, preserves local reservations, and resets at midnight UTC',async()=>{
 let at=Date.parse('2026-11-29T23:59:30Z'),used=9000.5,reads=0;
 const quota=createCloudflareWorkersAI({accountId,analyticsToken,now:()=>at,async fetchImpl(url,options){
  reads++;
  assert.equal(url,analyticsUrl);
  assert.equal(options.headers.Authorization,'Bearer '+analyticsToken);
  const {query}=JSON.parse(options.body);
  assert.match(query,/aiInferenceAdaptiveGroups.*totalNeurons/);
  assert.match(query,/accountTag: "a{32}"/);
  assert.match(query,reads===3?/2026-11-30T00:00:00.000Z/:/2026-11-29T00:00:00.000Z/);
  assert.doesNotMatch(query,/modelId|requestSource/);
  return observed(used);
 }});
 assert.equal(quota.read().state,'unavailable');
 assert.equal(quota.reserve(100,512),false);
 await Promise.all([quota.refresh(),quota.refresh()]);
 assert.equal(reads,1);
 assert.deepEqual(quota.read(),{state:'estimated',unit:'neurons',limit:10000,used:9001,remaining:999,
  relayRemaining:999,observedAt:'2026-11-29T23:59:30.000Z',resetsAt:'2026-11-30T00:00:00.000Z'});
 assert.equal(quota.reserve(12512,4096),true);
 const reservedRemainder=quota.read().relayRemaining;
 assert.equal(quota.reserve(12512,4096),false);
 used=9050;
 await quota.refresh();
 assert.equal(quota.read().relayRemaining,reservedRemainder);
 at+=31000;used=null;
 assert.equal(quota.read().state,'unavailable');
 await quota.refresh();
 assert.equal(quota.read().remaining,10000);
 assert.equal(quota.read().relayRemaining,10000);
});

test('fails closed on authorization errors, partial analytics, and stale estimates',async()=>{
 let at=Date.parse('2026-11-29T10:00Z'),next=()=>observed(100);
 const quota=createCloudflareWorkersAI({accountId,analyticsToken,now:()=>at,fetchImpl:async()=>next()});
 await quota.refresh();
 assert.equal(quota.canReserve(100,512),true);
 at+=120001;
 assert.equal(quota.read().remaining,null);
 assert.equal(quota.canReserve(100,512),false);
 for(const outcome of [
  ()=>new Response(null,{status:403}),
  ()=>Response.json({data:{viewer:{accounts:[]}}}),
  ()=>Response.json({errors:[{message:'SYNTHETIC_PROVIDER_ONLY'}]}),
  ()=>observed(-1),
  ()=>{throw Error('synthetic network failure');},
 ]){
  next=outcome;
  await quota.refresh();
  assert.equal(quota.read().state,'unavailable');
  assert.equal(quota.reserve(100,512),false);
 }
});

test('only the provider daily-quota response blocks the rest of the UTC day',async()=>{
 let code=3040;
 const quota=createCloudflareWorkersAI({accountId,analyticsToken,async fetchImpl(url){
  return url===analyticsUrl?observed(0):Response.json({errors:[{code}]},{status:429});
 }});
 await quota.refresh();
 await assert.rejects(quota.fetchInference('https://other.invalid/',{}),/transport_endpoint_rejected/);
 for(const want of ['estimated','exhausted']){
  assert.equal((await quota.fetchInference(inferenceUrl,{})).status,429);
  assert.equal(quota.read().state,want);
  code=3036;
 }
 await quota.refresh();
 assert.equal(quota.canReserve(100,512),false);
 assert.equal(quota.read().relayRemaining,0);
});

test('hosted owner workspace uses quota, an exact approval and one durable Cloudflare invocation',
 {skip:process.platform!=='linux'||process.getuid()!==0?'Requires Linux root-controlled fixture enrollments.':false},async t=>{
 const f=await fixture(t);
 const ownerId=f.binding.ownerId,taskId=f.binding.taskId;
 const protectedDir=join(f.dir,'protected'),markers=join(f.dir,'markers'),stateDir=join(f.dir,'owner');
 mkdirSync(protectedDir,{mode:0o750});
 mkdirSync(markers,{mode:0o700});
 mkdirSync(stateDir,{mode:0o700});
 function protectedFile(file,value,mode=0o640){
  const path=join(protectedDir,file);
  writeFileSync(path,value,{mode});
  return path;
 }
 const e={v:1,provider:'cloudflare',model:CLOUDFLARE_MODEL,owner:ownerId,accountId,
  keySha256:admissionHash(inferenceToken),analyticsKeySha256:admissionHash(analyticsToken),accountPlan:'Free',
  noPaidFallback:true,verifiedAt:f.now()-1000,enrolledAt:f.now()-1000,evidenceRef:'synthetic-fixture'};
 const enrollmentId=admissionHash(canonical(e));
 const catalogue={...f.catalogue,assistantId:CLOUDFLARE_ASSISTANT_ID,enrollmentId,entries:[]};
 const baseline=canonical({...syntheticLegacyBaseline(f),assistantId:CLOUDFLARE_ASSISTANT_ID,enrollmentId})+'\n';
 const config={enabled:true,consoleEnabled:true,admissionEnabled:true,workspaceEnabled:true,consoleOrigins:[origin],
  consoleAuthDir:stateDir,admissionSignedBridgeEnabled:true,admissionReusableBoardEnabled:true,ownerId,allowedTaskId:taskId,
  assistantId:CLOUDFLARE_ASSISTANT_ID,keyId:'fixture',secret:'SYNTHETIC_HMAC_ONLY_NEVER_A_REAL_SECRET_123',
  dbPath:f.dbPath,port:0,
  admissionLegacyBaselineFile:protectedFile('baseline.json',baseline),admissionLegacyBaselineSha256:admissionHash(baseline),
  admissionCatalogueFile:join(protectedDir,'catalogue.json')};
 const configurationSha256=admissionConfigurationDigest({config,enrollmentId,keySha256:e.keySha256,markerDirectory:markers});
 protectedFile('catalogue.json',canonical({v:1,catalogue,costEnrollment:e,configurationSha256})+'\n');
 const env={BRIDGE_PROVIDER:'cloudflare',CLOUDFLARE_ENABLED:'true',CLOUDFLARE_MARKER_DIRECTORY:markers,
  CLOUDFLARE_COST_ENROLLMENT_FILE:protectedFile('enrollment.json',canonical(e)+'\n'),
  CLOUDFLARE_API_TOKEN_FILE:protectedFile('inference.token',inferenceToken,0o600),
  CLOUDFLARE_ANALYTICS_TOKEN_FILE:protectedFile('analytics.token',analyticsToken,0o600)};
 const code=Buffer.alloc(32,8).toString('base64url');
 writeFileSync(join(stateDir,'auth-state.json'),JSON.stringify(createBootstrapState({code,createdAt:f.now(),expiresAt:f.now()+900000})),{mode:0o600});
 const session=await createOwnerAuth({stateDir}).setup({code,password:'SYNTHETIC WORKSPACE FIXTURE 9!'});
 let analyticsReads=0,calls=0,grantId,exhausted=false;
 const feature=prepareAdmissionRuntime({activationEnabled:true,config,env,now:f.now,async cloudflareFetchImpl(url,options){
  if(url===analyticsUrl){
   analyticsReads++;
   assert.equal(options.headers.Authorization,'Bearer '+analyticsToken);
   return observed(1234);
  }
  calls++;
  assert.equal(url,inferenceUrl);
  assert.equal(options.headers.Authorization,'Bearer '+inferenceToken);
  const body=JSON.parse(options.body);
  assert.equal(body.model,CLOUDFLARE_MODEL);
  assert.equal(body.max_tokens,4096);
  assert.equal(body.stream,false);
  assert.equal(body.tools,undefined);
  assert.match(body.messages[1].content,/Write a synthetic explanation\./);
  const receipt=JSON.parse(readFileSync(join(markers,'groq-once-'+grantId+'.consumed'),'utf8'));
  assert.equal(receipt.provider,'cloudflare');
  assert.equal(receipt.state,'consumed-before-io');
  if(exhausted)return Response.json({errors:[{code:3036}]},{status:429});
  return Response.json({id:'fixture',model:CLOUDFLARE_MODEL,
   choices:[{finish_reason:'stop',message:{role:'assistant',content:'Synthetic result.'}}],
   usage:{prompt_tokens:80,completion_tokens:20,total_tokens:100}});
 }});
 const service=await startOracleService(config,feature.adapter,{installSignals:false,admissionFactory:feature.attach,intervalMs:20});
 const base='http://127.0.0.1:'+service.address().port;
 const headers={origin,'sec-fetch-site':'same-origin',host:'fixture.invalid','content-type':'application/json',
  cookie:'__Host-PicardSession='+session.token};
 function send(path,body,anonymous=false){
  return new Promise((resolve,reject)=>{
   const req=request(base+path,{method:body?'POST':'GET',headers:anonymous?{...headers,cookie:''}:headers},res=>{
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
 try{
  assert.equal((await send('/status',undefined,true)).status,401);
  const status=await send('/status');
  assert.equal(status.body.providerQuota.remaining,8766);
  const workspace=await send('/workspace/config');
  assert.equal(workspace.body.provider,'Cloudflare Workers AI');
  assert.equal(workspace.body.ready,true);
  assert.equal(workspace.body.providerQuota.remaining,8766);
  assert.equal(analyticsReads,1);
  assert.equal(calls,0);
  async function approve(){
   const before=calls;
   const draft=await send('/workspace/drafts',{requestId:randomUUID(),taskId:'',title:'Synthetic brief',
    requestText:'Write a synthetic explanation.',context:'',purpose:'sanitized-source-proposal'});
   assert.equal(draft.status,201);
   const {payload,draftSha256}=draft.body.draft;
   assert.equal(payload.assistantId,CLOUDFLARE_ASSISTANT_ID);
   grantId=payload.grantId;
   const proof=await send('/workspace/approvals',{requestId:payload.requestId});
   assert.equal(proof.status,200);
   assert.equal(calls,before);
   const exact={requestId:payload.requestId,draftSha256,nonce:proof.body.nonce,approve:true};
   assert.equal((await send('/workspace/requests',exact)).status,201);
   return {payload,exact};
  }
  async function waitFor(ref,state){
   let result;
   for(let i=0;i<50;i++){
    result=await send('/workspace/requests/'+ref);
    if(result.body.state===state)return result.body;
    await new Promise(resolve=>setTimeout(resolve,20));
   }
   assert.fail(JSON.stringify(result.body));
  }
  const {payload,exact}=await approve();
  const saved={body:await waitFor(payload.eventId,'completed')};
  assert.equal(saved.body.state,'completed',JSON.stringify(saved.body));
  assert.match(saved.body.result.body,/\[Cloudflare Workers AI \/ @cf\/openai\/gpt-oss-120b\]\nSynthetic result\./);
  assert.equal(saved.body.provenance.providerUsage.provider,'cloudflare');
  assert.equal(saved.body.provenance.providerUsage.totalTokens,100);
  await send('/workspace/requests',exact);
  assert.equal((await send('/workspace/requests/'+payload.eventId)).body.result.sha256,saved.body.result.sha256);
  assert.equal(calls,1);
  exhausted=true;
  const limited=await approve();
  const blocked=await waitFor(limited.payload.eventId,'blocked');
  assert.equal(blocked.reasonCode,'provider_quota');
  assert.equal((await send('/status')).body.providerQuota.state,'exhausted');
  assert.equal(existsSync(join(markers,'groq-once-'+limited.payload.grantId+'.consumed.pending')),false);
  f.tick(86400001);
  assert.equal((await send('/workspace/config')).body.ready,false);
  assert.equal((await send('/status')).body.providerQuota.state,'unavailable');
  assert.equal((await send('/workspace/requests/'+payload.eventId)).body.result.sha256,saved.body.result.sha256);
  assert.equal(calls,2);
 }finally{await service.shutdown();}
});
