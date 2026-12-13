// Preparation and attachment are separate. Nothing activates on module import.
import fs from 'node:fs';
import path from 'node:path';
import {canonical} from './protocol.mjs';
import {createCatalogueLoader,createLegacyBaselineLoader} from './admission-catalogue.mjs';
import {createAdmissionStore,admissionHash,legacyMarkerName,stop} from './admission-store.mjs';
import {readBoundAdmissionPolicy} from './admission-policy.mjs';
import {CLOUDFLARE_ASSISTANT_ID,GROQ_ASSISTANT_ID,OPENAI_ASSISTANT_ID,priorGroqEnrollmentIds,recordedGroqKeyExpiry,validAdmissionEnrollment} from './admission-enrollment.mjs';
import {createAdmissionAssistantAdapter} from './admission-dispatch.mjs';
import {createAdmissionHandler,createWorkspaceHandler,createPublicTestHandler,createBadgeInterestHandler} from './admission-handler.mjs';
import {admissionConsoleHtml} from './admission-ui.mjs';
import {cloudflareInferenceEndpoint,createCloudflareWorkersAI,groqHttpsFetch,validCloudflareToken} from './https-fetch.mjs';
import {TextDecoder} from 'node:util';
import {connect} from 'node:net';
import {request as loopbackRequest} from 'node:http';
import {createHmac,timingSafeEqual} from 'node:crypto';
import {Readable} from 'node:stream';

export const GROQ_REPLACEMENT_SOCKET='/run/picard-groq-replacement.sock';
export const GROQ_REPLACEMENT_STATUS='/var/lib/picard-groq-replacement/status.json';
export const groqReplacementId=value=>typeof value==='string'&&value.length===36&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
export const groqReplacementKey=value=>typeof value==='string'&&value.trim()===value&&/^gsk_[A-Za-z0-9_-]{20,508}$/.test(value);

function replacementRequest(socketPath,body){
 return new Promise((resolve,reject)=>{
  const socket=connect(socketPath);
  let reply='';
  socket.setEncoding('utf8');
  socket.setTimeout(3000,()=>socket.destroy(Error('key_replacement_unknown')));
  socket.once('connect',()=>socket.write(JSON.stringify(body)+'\n'));
  socket.once('error',()=>reject(Error('key_replacement_unknown')));
  socket.on('data',part=>{
   reply+=part;
   if(reply.length>64)socket.destroy(Error('key_replacement_unknown'));
   if(reply==='{"accepted":true}\n'){socket.destroy();resolve();}
   if(reply==='{"accepted":false}\n'){socket.destroy();reject(Error('key_replacement_busy'));}
  });
  socket.once('close',()=>reject(Error('key_replacement_unknown')));
 });
}

export function createGroqReplacementBridge({enabled=false,project='',enrollmentId='',socketPath=GROQ_REPLACEMENT_SOCKET,statusPath=GROQ_REPLACEMENT_STATUS,now=Date.now}={}){
 let posting=false;
 function status(){
  const off={v:1,enabled:false,project:'',state:'unavailable',id:null};
  if(!enabled)return off;
  try{
   const socket=fs.lstatSync(socketPath),parent=fs.lstatSync(path.dirname(statusPath));
   if(!socket.isSocket()||socket.uid!==0||socket.gid!==process.getgid()||(socket.mode&0o777)!==0o660
    ||fs.realpathSync(socketPath)!==socketPath||!parent.isDirectory()||parent.uid!==0||(parent.mode&0o022)!==0) return off;
   const record=JSON.parse(readExistingAdmissionFile(statusPath,512,{rootOnly:true}).text);
   if(Object.keys(record).sort().join(',')!=='id,state,updatedAt,v'||record.v!==1
    ||!['idle','checking','replaced','rejected','unknown'].includes(record.state)||!Number.isSafeInteger(record.updatedAt)
    ||record.updatedAt<0||record.updatedAt>now()+5000||(record.state==='idle'?record.id!==null:!groqReplacementId(record.id)))return off;
   const state=record.state==='checking'&&now()-record.updatedAt>240000?'unknown':record.state;
   return {v:1,enabled:true,project,state,id:record.id};
  }catch{return off;}
 }
 return {status,async request({id,key}){
  const current=status();
  if(!current.enabled)throw Error('key_replacement_unavailable');
  if(posting||current.id===id||['checking','unknown'].includes(current.state))throw Error('key_replacement_busy');
  posting=true;
  try{await replacementRequest(socketPath,{v:1,id,key,enrollmentId,free:true});return {v:1,enabled:true,project,state:'checking',id};}
  finally{posting=false;}
 }};
}

const fingerprint=s=>[s.dev,s.ino,s.mode,s.uid,s.gid,s.nlink,s.size,s.mtimeNs,s.ctimeNs].map(String).join(':');
export function readExistingAdmissionFile(file,maxBytes=16384,{uid=process.getuid?.(),gid=process.getgid?.(),rootOnly=false}={}){
 let fd;try{
  if(process.platform!=='linux'||typeof file!=='string'||!path.isAbsolute(file)||path.resolve(file)!==file||fs.realpathSync(file)!==file)stop('admission_configuration_invalid');
  const s=fs.lstatSync(file,{bigint:true});
  if(!s.isFile()||s.nlink!==1n||!(rootOnly?[0n]:[0n,BigInt(uid)]).includes(s.uid)||(s.mode&0o027n)!==0n||(s.mode&0o400n)===0n||((s.mode&0o040n)!==0n&&s.gid!==BigInt(gid))||s.size<1n||s.size>BigInt(maxBytes))stop('admission_configuration_invalid');
  fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
  if(fingerprint(fs.fstatSync(fd,{bigint:true}))!==fingerprint(s))stop('admission_configuration_invalid');
  const bytes=Buffer.alloc(maxBytes+1),n=fs.readSync(fd,bytes,0,bytes.length,0);
  if(n!==Number(s.size)||fingerprint(fs.fstatSync(fd,{bigint:true}))!==fingerprint(s)||fingerprint(fs.lstatSync(file,{bigint:true}))!==fingerprint(s)||fs.realpathSync(file)!==file)stop('admission_configuration_invalid');
  return {text:new TextDecoder('utf-8',{fatal:true}).decode(bytes.subarray(0,n)),file,identity:fingerprint(s)};
 }catch{stop('admission_configuration_invalid');}finally{if(fd!==undefined)fs.closeSync(fd);}
}
export function readGroqReplacementHistory(file,sha256,current,identity){
 const source=readExistingAdmissionFile(file,32768,{...identity,rootOnly:true});
 const record=JSON.parse(source.text);
 if(canonical(record)+'\n'!==source.text||admissionHash(source.text)!==sha256)stop('groq_replacement_invalid');
 return {...source,record,priorEnrollmentIds:priorGroqEnrollmentIds(record,current)};
}
export function admissionConfigurationDigest({config,enrollmentId,keySha256,markerDirectory}){
 return admissionHash(canonical({v:1,ownerId:config.ownerId,taskId:config.allowedTaskId,assistantId:config.assistantId,keyId:config.keyId,consoleOrigins:[...config.consoleOrigins].sort(),enrollmentId,keySha256,markerDirectory,legacyBaselineFile:config.admissionLegacyBaselineFile??'',legacyBaselineSha256:config.admissionLegacyBaselineSha256??'',...(config.admissionSignedBridgeEnabled===true?{signedBridgeAdmission:true}:{}),...(config.admissionReusableBoardEnabled===true?{reusableBoardAdmission:true}:{}),...(config.admissionMeasurementRunsEnabled===true?{measurementRunAdmission:true}:{})}));
}
export function readLegacyAdmissionMarkers(directory,expectedNames){
 let fd;try{
  if(process.platform!=='linux'||typeof directory!=='string'||!path.isAbsolute(directory)||path.resolve(directory)!==directory||fs.realpathSync(directory)!==directory||!Array.isArray(expectedNames)||expectedNames.length>64||expectedNames.some(name=>!legacyMarkerName(name))||new Set(expectedNames).size!==expectedNames.length)stop('legacy_review_required');
  const parent=fs.lstatSync(directory,{bigint:true}),uid=BigInt(process.getuid());
  if(!parent.isDirectory()||parent.uid!==uid||(parent.mode&0o777n)!==0o700n)stop('legacy_review_required');
  const names=fs.readdirSync(directory);if(names.length>1024)stop('legacy_review_required');
  // Compare names before opening anything: an unexpected legacy marker is a
  // review gate, never a reason to read another file or infer a new baseline.
  if(canonical(names.filter(name=>name.startsWith('one-call-')).sort())!==canonical([...expectedNames].sort()))stop('legacy_review_required');
  const result=[];
  for(const name of expectedNames){
   const file=path.join(directory,name),s=fs.lstatSync(file,{bigint:true});
   if(!s.isFile()||s.nlink!==1n||s.uid!==uid||(s.mode&0o777n)!==0o600n||s.size<1n||s.size>16384n)stop('legacy_review_required');
   fd=fs.openSync(file,fs.constants.O_RDONLY|fs.constants.O_NOFOLLOW|fs.constants.O_NONBLOCK);
   if(fingerprint(fs.fstatSync(fd,{bigint:true}))!==fingerprint(s))stop('legacy_review_required');
   const bytes=Buffer.alloc(16385),n=fs.readSync(fd,bytes,0,bytes.length,0);
   if(n!==Number(s.size)||fingerprint(fs.fstatSync(fd,{bigint:true}))!==fingerprint(s)||fingerprint(fs.lstatSync(file,{bigint:true}))!==fingerprint(s))stop('legacy_review_required');
   fs.closeSync(fd);fd=undefined;result.push({name,sha256:admissionHash(bytes.subarray(0,n))});
  }
  if(fingerprint(fs.lstatSync(directory,{bigint:true}))!==fingerprint(parent)||fs.realpathSync(directory)!==directory)stop('legacy_review_required');
  return result;
 }catch{stop('legacy_review_required');}finally{if(fd!==undefined)fs.closeSync(fd);}
}
// Optional, read-only historical proof enrollment. Hash pinning and protected
// ownership are independent of the result row; no database or marker is changed.
export function createHistoricalModelProofReader({file,sha256}={}){
 if(!file&&!sha256)return null;
 return ref=>{
  if(typeof sha256!=='string'||!/^[a-f0-9]{64}$/.test(sha256))stop('existing_record_invalid');
  const raw=readExistingAdmissionFile(file,262144,{rootOnly:true}).text;
  if(admissionHash(raw)!==sha256)stop('existing_record_invalid');
  const proof=JSON.parse(raw);
  if(!proof||Object.keys(proof).sort().join(',')!=='kind,records,v'||proof.v!==1||proof.kind!=='PICARD_HISTORICAL_MODEL_RESULTS_V1'
   ||!Array.isArray(proof.records)||proof.records.length>16)stop('existing_record_invalid');
  const ids=proof.records.map(r=>r?.gate?.eventId);
  if(ids.some(id=>typeof id!=='string'||!/^[a-f0-9]{64}$/.test(id))||new Set(ids).size!==ids.length)stop('existing_record_invalid');
  return proof.records.find(r=>r.gate.eventId===ref)??null;
 };
}

// The regular console talks to the host supervisor directly. No project key
// or admin operation is ever forwarded to a linked workspace or MCP client.
const adminSocket='/run/picard-openai-admin.sock';
export function readAdminReply(raw){
 const value=JSON.parse(raw);
 if(['busy','changed','insufficient','stale','invalid_key','same_key','unchanged','stopped','rollback','unknown'].includes(value?.error))return {error:value.error};
 const {revision,ready,editable,budgetMicros,reservedMicros,creditBalanceMicros,verifiedAt,creditExpiresAt,spendMicros,spendAt,keyUpdatedAt}=value;
 const amount=n=>Number.isSafeInteger(n)&&n>=0;
 const stamp=n=>amount(n)&&n>0&&n<8640000000000000;
 if(value.v!==1||typeof revision!=='string'||!/^[a-f0-9]{64}$/.test(revision)||
   ![ready,editable].every(b=>typeof b==='boolean')||![budgetMicros,reservedMicros,creditBalanceMicros].every(amount)||
   budgetMicros<25000||budgetMicros>5000000||![verifiedAt,creditExpiresAt,keyUpdatedAt].every(stamp)||
   !(spendMicros===null&&spendAt===null||amount(spendMicros)&&stamp(spendAt)))throw Error('admin_unavailable');
 return {v:1,revision,ready,editable,budgetMicros,reservedMicros,creditBalanceMicros,verifiedAt,creditExpiresAt,spendMicros,spendAt,keyUpdatedAt};
}
async function openaiAdminRequest(body){
 const stat=fs.lstatSync(adminSocket);
 if(!stat.isSocket()||stat.uid!==0||stat.gid!==process.getgid()||(stat.mode&0o777)!==0o660||fs.realpathSync(adminSocket)!==adminSocket)throw Error('admin_unavailable');
 return new Promise((resolve,reject)=>{
  const socket=connect(adminSocket);
  let reply='';
  socket.setEncoding('utf8');
  socket.setTimeout(80000,()=>socket.destroy(Error('admin_timeout')));
  socket.on('error',reject);
  socket.once('connect',()=>socket.end(JSON.stringify(body)+'\n'));
  socket.on('data',part=>{reply+=part;if(reply.length>2048)socket.destroy(Error('admin_unavailable'));});
  socket.once('end',()=>{try{resolve(readAdminReply(reply));}catch{reject(Error('admin_unavailable'));}});
 });
}

const WORKSPACE_LINK='/linked-workspace';
const workspaceLinkRoute=(method,url)=>method==='GET'
 ? /^\/workspace\/(?:config|history(?:\?cursor=[A-Za-z0-9_-]{1,256})?|drafts\/[a-f0-9-]{36}|requests\/[a-f0-9]{64})$/.test(url)
 : method==='POST'&&/^\/workspace\/(?:drafts|approvals|requests|(?:reviews|grades)\/[a-f0-9]{64})$/.test(url);
const linkedPort=value=>typeof value==='string'&&/^\d{4,5}$/.test(value)&&Number(value)>=1024&&Number(value)<=65535;
function linkedOrigin(value){
 try{const url=new URL(value);return url.protocol==='https:'&&url.origin===value&&!url.username&&!url.password;}catch{return false;}
}
function loopbackWorkspace({port,method,path,headers,body}){
 return new Promise((resolve,reject)=>{
  const request=loopbackRequest({hostname:'127.0.0.1',port,method,path,headers,agent:false,signal:AbortSignal.timeout(3500)},response=>{
   const chunks=[];let size=0;
   response.on('error',reject);
   response.on('data',chunk=>{size+=chunk.length;if(size>262144){response.destroy(Error('linked_workspace_response_too_large'));return;}chunks.push(chunk);});
   response.on('end',()=>resolve({status:response.statusCode,body:Buffer.concat(chunks)}));
  });
  request.on('error',reject);
  request.end(body);
 });
}
function workspaceLinkReply(res,status,body){
 res.writeHead(status,{'Content-Type':'application/json; charset=utf-8','Cache-Control':'no-store, private','X-Content-Type-Options':'nosniff'});
 res.end(body);
 return true;
}
function linkMac(key,values){return createHmac('sha256',key).update(canonical(values)).digest('base64url');}
function linkProof(key,req,path,session,expiresAt,body){
 return linkMac(key,['picard-workspace-request-v1',req.method,path,req.headers.host,req.headers.origin??null,
  req.headers['content-type']??null,session,expiresAt,admissionHash(body)]);
}
async function readLinkedBody(req){
 const chunks=[];let size=0;
 for await(const chunk of req){size+=chunk.length;if(size>24576)stop('request_too_large');chunks.push(chunk);}
 return Buffer.concat(chunks);
}
function createWorkspaceLinkProxy(port,origins,auth,key,now){
 const allowed=new Set(origins.map(origin=>new URL(origin).host));
 return async(req,res)=>{
  if(req.headers['x-picard-workspace']!=='openai'||!workspaceLinkRoute(req.method,req.url))return workspaceLinkReply(res,404,'{"error":"not_registered"}');
  const {host,cookie,origin}=req.headers,site=req.headers['sec-fetch-site'];
  if(!allowed.has(host)||req.headers.authorization!==undefined||!['same-origin','none',undefined].includes(site)||
     origin!==undefined&&origin!=='https://'+host||req.method==='POST'&&origin!=='https://'+host)return workspaceLinkReply(res,403,'{"error":"auth_failed"}');
  const matches=typeof cookie==='string'&&cookie.length<=4096?cookie.split(';').map(part=>part.trim()).filter(part=>part.startsWith('__Host-PicardSession=')):[];
  const token=matches.length===1?matches[0].slice('__Host-PicardSession='.length):'';
  try{
   if(!/^[A-Za-z0-9_-]{43}$/.test(token)||!await auth.authenticate(token))return workspaceLinkReply(res,401,'{"error":"auth_failed"}');
   const body=req.method==='POST'?await readLinkedBody(req):Buffer.alloc(0);
   const session=linkMac(key,['picard-workspace-session-v1',token]),expiresAt=now()+10000;
   const proof=linkProof(key,req,req.url,session,expiresAt,body);
   const reply=await loopbackWorkspace({port,method:req.method,path:WORKSPACE_LINK+req.url,headers:{host,
    'X-Picard-Linked-Session':session,'X-Picard-Linked-Expiry':String(expiresAt),'X-Picard-Linked-Proof':proof,
    ...(origin?{origin}:{}),...(req.headers['content-type']?{'Content-Type':req.headers['content-type']}:{}),
    ...(req.method==='POST'?{'Content-Length':body.length}:{})},body:req.method==='POST'?body:undefined});
   return workspaceLinkReply(res,reply.status,reply.body);
  }catch(error){
   if(error?.code==='request_too_large')return workspaceLinkReply(res,413,'{"error":"request_too_large"}');
   return workspaceLinkReply(res,503,'{"error":"admission_blocked"}');
  }
 };
}
async function acceptWorkspaceLink(req,res,path,{origin,key},now,workspace){
 const session=req.headers['x-picard-linked-session'],expiry=req.headers['x-picard-linked-expiry'],proof=req.headers['x-picard-linked-proof'];
 const remaining=Number(expiry)-now();
 if(req.headers.host!==new URL(origin).host||req.headers.cookie!==undefined||
    ![session,proof].every(value=>typeof value==='string'&&/^[A-Za-z0-9_-]{43}$/.test(value))||
    typeof expiry!=='string'||!/^\d{13}$/.test(expiry)||remaining<=0||remaining>15000)return workspaceLinkReply(res,401,'{"error":"auth_failed"}');
 let body;
 try{body=req.method==='POST'?await readLinkedBody(req):Buffer.alloc(0);}catch{return workspaceLinkReply(res,413,'{"error":"request_too_large"}');}
 const expected=linkProof(key,req,path,session,Number(expiry),body);
 if(Number(expiry)<=now()||!timingSafeEqual(Buffer.from(proof),Buffer.from(expected)))return workspaceLinkReply(res,401,'{"error":"auth_failed"}');
 // Only the authenticated loopback request can enter this workspace handler.
 // The regular console's cookie never leaves its own service.
 const input=Readable.from(body.length?[body]:[]);
 Object.assign(input,{url:path,method:req.method,headers:{...req.headers,cookie:'__Host-PicardSession='+session}});
 return workspace(input,res);
}

export function createRuntimeAdmissionHandlers({workspaceEnabled=false,publicTestEnabled=false,badgeInterestEnabled=false,proxyConfigured=false,publicOrigin,auth,store,binding,origins,now=Date.now,loadPolicy,currentAvailability,readHistoricalModelProof=null,readProviderQuota=null,linkedWorkspace=null,openaiWorkspacePort=null,workspaceLinkKey=null}){
 // Public-trial origin is separate authority. The existing private picker keeps
 // its exact six-field binding and rejects every other unexpected field.
 const {publicTestOrigin,...ownerBinding}=binding;
 const handler=createAdmissionHandler({activationEnabled:true,store,auth,loadPolicy,binding:ownerBinding,origins,now,currentAvailability});
 const workspace=createWorkspaceHandler({enabled:workspaceEnabled,store,auth,loadPolicy,binding,origins,now,currentAvailability,readHistoricalModelProof,readProviderQuota,openaiAdmin:openaiWorkspacePort?openaiAdminRequest:null});
 const companion=linkedWorkspace&&createWorkspaceHandler({enabled:workspaceEnabled,store,auth:{authenticate:()=>true},loadPolicy,binding,origins:[linkedWorkspace.origin],now,currentAvailability,readHistoricalModelProof});
 const proxy=openaiWorkspacePort&&createWorkspaceLinkProxy(openaiWorkspacePort,origins,auth,workspaceLinkKey,now);
 const publicTest=createPublicTestHandler({enabled:publicTestEnabled,proxyConfigured,publicOrigin,auth,store,binding,origins,now,currentAvailability,loadPolicy});
 const badgeInterest=createBadgeInterestHandler({enabled:badgeInterestEnabled,proxyConfigured,publicOrigin,store,binding,origins,now});
 return async(req,res)=>{
  const url=req.url??'';
  if(url.startsWith(WORKSPACE_LINK+'/')){
   const path=url.slice(WORKSPACE_LINK.length);
   if(!companion||req.headers.authorization!==undefined||!workspaceLinkRoute(req.method,path))return workspaceLinkReply(res,404,'{"error":"not_registered"}');
   return acceptWorkspaceLink(req,res,path,linkedWorkspace,now,companion);
  }
  if(url.startsWith('/workspace/')&&req.headers['x-picard-workspace']!==undefined){
   return proxy?proxy(req,res):workspaceLinkReply(res,503,'{"error":"admission_blocked"}');
  }
  return await badgeInterest(req,res)||await publicTest(req,res)||await workspace(req,res)||await handler(req,res);
 };
}
export function prepareAdmissionRuntime({activationEnabled=false,config,env=process.env,now=Date.now,fetchImpl=groqHttpsFetch,cloudflareFetchImpl,openaiFetchImpl}={}){
 if(activationEnabled!==true)return null;
 const useCloudflare=env.BRIDGE_PROVIDER==='cloudflare'&&config?.assistantId===CLOUDFLARE_ASSISTANT_ID;
 const useOpenai=env.BRIDGE_PROVIDER==='openai'&&config?.assistantId===OPENAI_ASSISTANT_ID;
 const groqConfigured=env.BRIDGE_PROVIDER==='groq'&&config?.assistantId===GROQ_ASSISTANT_ID&&env.GROQ_ENABLED==='true'&&env.GROQ_ONE_SHOT==='true';
 if(process.platform!=='linux'||config?.admissionEnabled!==true||config.consoleEnabled!==true||!config.consoleOrigins?.length||(!groqConfigured&&!useCloudflare&&!useOpenai))stop('admission_configuration_invalid');
 if(useCloudflare&&(env.CLOUDFLARE_ENABLED!=='true'||config.workspaceEnabled!==true||
    env.BRIDGE_PUBLIC_TEST_ENABLED==='true'||env.BRIDGE_BADGE_INTEREST_ENABLED==='true'))stop('admission_configuration_invalid');
 if(useOpenai&&(env.OPENAI_PILOT_ENABLED!=='true'||config.workspaceEnabled!==true||
    config.admissionSignedBridgeEnabled===true||config.admissionMeasurementRunsEnabled===true||
    env.BRIDGE_PUBLIC_TEST_ENABLED==='true'||env.BRIDGE_BADGE_INTEREST_ENABLED==='true'))stop('admission_configuration_invalid');
 if(!useOpenai&&config.admissionReusableBoardEnabled===true&&config.admissionSignedBridgeEnabled!==true)stop('admission_configuration_invalid');
 if(config.admissionMeasurementRunsEnabled===true&&config.admissionReusableBoardEnabled!==true)stop('admission_configuration_invalid');
 if(config.workspaceEnabled===true&&config.admissionReusableBoardEnabled!==true)stop('admission_configuration_invalid');
 const openaiWorkspacePort=env.BRIDGE_OPENAI_WORKSPACE_PORT;
 const linkedWorkspaceOrigin=env.BRIDGE_WORKSPACE_OWNER_ORIGIN;
 if(openaiWorkspacePort!==undefined&&(!groqConfigured||!config.workspaceEnabled||!linkedPort(openaiWorkspacePort)||Number(openaiWorkspacePort)===config.port))stop('admission_configuration_invalid');
 if(linkedWorkspaceOrigin!==undefined&&(!useOpenai||!linkedOrigin(linkedWorkspaceOrigin)||config.consoleOrigins.includes(linkedWorkspaceOrigin)))stop('admission_configuration_invalid');
 const workspaceLinkKey=openaiWorkspacePort||linkedWorkspaceOrigin?readExistingAdmissionFile(env.BRIDGE_WORKSPACE_LINK_KEY_FILE,256,{rootOnly:true}).text.trim():null;
 if(workspaceLinkKey!==null&&!/^[A-Za-z0-9_-]{43}$/.test(workspaceLinkKey))stop('admission_configuration_invalid');
 const linkedWorkspace=linkedWorkspaceOrigin?{origin:linkedWorkspaceOrigin,key:workspaceLinkKey}:null;
 const publicTestEnabled=env.BRIDGE_PUBLIC_TEST_ENABLED==='true';
 const badgeInterestEnabled=env.BRIDGE_BADGE_INTEREST_ENABLED==='true';
 if(badgeInterestEnabled&&(config.workspaceEnabled!==true||env.BRIDGE_PUBLIC_TEST_PROXY!=='caddy-overwrite-v1'||!env.BRIDGE_PUBLIC_TEST_ORIGIN))stop('badge_interest_configuration_invalid');
 if(publicTestEnabled&&(config.workspaceEnabled!==true||env.BRIDGE_PUBLIC_TEST_PROXY!=='caddy-overwrite-v1'||!env.BRIDGE_PUBLIC_TEST_ORIGIN))stop('public_test_configuration_invalid');
 // Anchor to the EXISTING retained enrollment and key. A catalogue cannot invent
 // another enrollment to evade an old shared uncertainty/cost latch.
 const gateFile=useOpenai?readExistingAdmissionFile(env.OPENAI_CREDIT_ENROLLMENT_FILE,16384,{rootOnly:true}):
  readExistingAdmissionFile(useCloudflare?env.CLOUDFLARE_COST_ENROLLMENT_FILE:env.GROQ_FREE_GATE_FILE);
 const keyFile=readExistingAdmissionFile(useOpenai?env.OPENAI_API_KEY_FILE:useCloudflare?env.CLOUDFLARE_API_TOKEN_FILE:env.GROQ_API_KEY_FILE);
 const retained=JSON.parse(gateFile.text),apiKey=keyFile.text.trim();
 const e=groqConfigured?retained.costEnrollment:retained;
 if(!validAdmissionEnrollment(e,config.assistantId)||e.owner!==config.ownerId||e.keySha256!==admissionHash(apiKey))stop('admission_configuration_invalid');
 if(useOpenai&&!/^sk-[A-Za-z0-9_-]{15,508}$/.test(apiKey))stop('admission_configuration_invalid');
 const enrollmentId=admissionHash(canonical(e));
 let cloudflare=null,analyticsFile=null;
 if(useCloudflare){
  analyticsFile=readExistingAdmissionFile(env.CLOUDFLARE_ANALYTICS_TOKEN_FILE);
  const analyticsToken=analyticsFile.text.trim();
  if(!validCloudflareToken(apiKey)||!validCloudflareToken(analyticsToken)||e.analyticsKeySha256!==admissionHash(analyticsToken))stop('admission_configuration_invalid');
  const quota=createCloudflareWorkersAI({accountId:e.accountId,analyticsToken,now,fetchImpl:cloudflareFetchImpl});
  cloudflare=Object.freeze({accountId:e.accountId,endpoint:cloudflareInferenceEndpoint(e.accountId),quota});
 }else if(groqConfigured&&(retained.v!==3||retained.owner!==config.ownerId||retained.task!==config.allowedTaskId||retained.enrollmentId!==enrollmentId))stop('admission_configuration_invalid');
 let groqKeyExpiresAt=null;
 if(groqConfigured&&env.GROQ_KEY_EXPIRY_FILE){
  try{groqKeyExpiresAt=recordedGroqKeyExpiry(JSON.parse(readExistingAdmissionFile(env.GROQ_KEY_EXPIRY_FILE,512).text),e.keySha256);}
  catch{/* Optional display metadata can never block startup or authorize work. */}
 }
 const markerDirectory=useOpenai?env.OPENAI_PILOT_MARKER_DIRECTORY:useCloudflare?env.CLOUDFLARE_MARKER_DIRECTORY:path.dirname(env.GROQ_ONCE_MARKER_FILE??'');
 if(!groqConfigured&&(!markerDirectory||!path.isAbsolute(markerDirectory)))stop('admission_configuration_invalid');
 const binding={ownerId:config.ownerId,taskId:config.allowedTaskId,assistantId:config.assistantId,enrollmentId,keySha256:e.keySha256,configurationSha256:''};
 if(publicTestEnabled)binding.publicTestOrigin=env.BRIDGE_PUBLIC_TEST_ORIGIN;
 binding.configurationSha256=admissionConfigurationDigest({config,enrollmentId:binding.enrollmentId,keySha256:binding.keySha256,markerDirectory});
 const catalogueLoader=createCatalogueLoader({activationEnabled:true,file:config.admissionCatalogueFile,expectedUid:0,expectedGid:process.getgid()});
 const loadLegacyBaseline=createLegacyBaselineLoader({activationEnabled:true,file:config.admissionLegacyBaselineFile,expectedSha256:config.admissionLegacyBaselineSha256,expectedUid:0,expectedGid:process.getgid()});
 const hasReplacement=groqConfigured&&Boolean(env.GROQ_KEY_REPLACEMENT_FILE||env.GROQ_KEY_REPLACEMENT_SHA256);
 let history=null,legacyEnrollmentId=binding.enrollmentId;
 if(hasReplacement){
  try{history=readGroqReplacementHistory(env.GROQ_KEY_REPLACEMENT_FILE,env.GROQ_KEY_REPLACEMENT_SHA256,e);}
  catch{/* Keep the console available while the invalid replacement stops new work. */}
  if(history){
   try{const prior=loadLegacyBaseline().enrollmentId;if(history.priorEnrollmentIds.includes(prior))legacyEnrollmentId=prior;}
   catch{/* The existing legacy-inventory check will require review. */}
  }
 }
 const boundFiles=[gateFile,keyFile,...(history?[history]:[]),...(analyticsFile?[analyticsFile]:[])];
 const loadBoundFiles=()=>{for(const old of boundFiles){if(fs.realpathSync(old.file)!==old.file||fingerprint(fs.lstatSync(old.file,{bigint:true}))!==old.identity)stop('admission_configuration_changed');}return catalogueLoader();};
 const loadPolicy=()=>{if(hasReplacement&&!history)stop('groq_replacement_invalid');return loadBoundFiles();};
 readBoundAdmissionPolicy(loadBoundFiles,binding);
 const adapter=createAdmissionAssistantAdapter({activationEnabled:true,signedBridgeEnabled:config.admissionSignedBridgeEnabled===true,workspaceEnabled:config.workspaceEnabled===true,publicTestEnabled,reusableBoardEnabled:config.admissionReusableBoardEnabled===true,measurementRunsEnabled:config.admissionMeasurementRunsEnabled===true,bridgeKeyId:config.keyId,loadPolicy,binding,apiKey,markerDirectory,now,fetchImpl,priorEnrollmentIds:history?.priorEnrollmentIds,cloudflare,openai:useOpenai,openaiFetchImpl});
 const groqReplacement=createGroqReplacementBridge({enabled:groqConfigured&&env.BRIDGE_GROQ_KEY_REPLACEMENT_ENABLED==='true'&&config.workspaceEnabled===true,project:e.accountLabel,enrollmentId:binding.enrollmentId,now});
 return {adapter,attach({store,control,auth,baseHtml}){
  if(!auth)stop('admission_configuration_invalid');
  const admissionStore=createAdmissionStore({activationEnabled:true,dbPath:config.dbPath,relayStore:store,now,loadLegacyBaseline,legacyBinding:{...binding,enrollmentId:legacyEnrollmentId},reusableBoardEnabled:config.admissionReusableBoardEnabled===true,measurementRunsEnabled:config.admissionMeasurementRunsEnabled===true,workspaceEnabled:config.workspaceEnabled===true,reusableBinding:{ownerId:binding.ownerId,enrollmentId:binding.enrollmentId,assistantId:binding.assistantId},readLegacyMarkers:names=>readLegacyAdmissionMarkers(markerDirectory,names)});
  try{
  adapter.attachStore(admissionStore,{accepting:()=>control.accepting});
  const handler=createRuntimeAdmissionHandlers({workspaceEnabled:config.workspaceEnabled===true,publicTestEnabled,badgeInterestEnabled,proxyConfigured:env.BRIDGE_PUBLIC_TEST_PROXY==='caddy-overwrite-v1',publicOrigin:env.BRIDGE_PUBLIC_TEST_ORIGIN,auth,store:admissionStore,binding,origins:config.consoleOrigins,now,currentAvailability:adapter.availability,loadPolicy,readProviderQuota:cloudflare?.quota.read,readHistoricalModelProof:createHistoricalModelProofReader({file:env.BRIDGE_HISTORICAL_MODEL_RESULTS_FILE,sha256:env.BRIDGE_HISTORICAL_MODEL_RESULTS_SHA256}),linkedWorkspace,openaiWorkspacePort:Number(openaiWorkspacePort)||null,workspaceLinkKey});
  return {handler,groqKeyExpiresAt:groqConfigured?groqKeyExpiresAt:undefined,groqReplacement,readProviderQuota:cloudflare?.quota.read,start:cloudflare?.quota.start,gradeResult:config.workspaceEnabled===true?input=>{admissionStore.recordAttempt(admissionHash(canonical([binding.ownerId,'quality-grades'])));return admissionStore.saveWorkspaceGrade(input);}:null,readGrade:config.workspaceEnabled===true?ref=>admissionStore.workspaceGrade(ref):null,html:admissionConsoleHtml(baseHtml,{activationEnabled:true,workspaceEnabled:config.workspaceEnabled===true,publicTestEnabled,cloudflareEnabled:useCloudflare,openaiEnabled:useOpenai,openaiCompanionEnabled:openaiWorkspacePort!==undefined}),dispatchStore:{...store,claimNext:input=>adapter.claimNext(input)},close:()=>{cloudflare?.quota.stop();admissionStore.close();}};
  }catch{admissionStore.close();stop('admission_configuration_invalid');}
 }};
}
