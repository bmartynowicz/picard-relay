import {GROQ_ASSISTANT_ID,RETIRED_OPENAI_ASSISTANT_ID,supportedAdmissionAssistant} from './admission-enrollment.mjs';
// Disabled admission extension. Reuses existing ledger tables without migration.
import fs from 'node:fs';
import path from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {createHash,randomBytes,randomUUID} from 'node:crypto';
import {createRelayStore} from './relay-store.mjs';
import {canonical,validReusableApprovalShape} from './protocol.mjs';
import {decodeInvocationError,encodeInvocationError} from './adapters.mjs';

const PREFIX='picard-admission:v1:';
const ASSOCIATION_EXPIRY=Number.MAX_SAFE_INTEGER;
export const BADGE_INTEREST_LIMIT=4096;
export const PUBLIC_TEST_REQUEST='Turn these notes into three next actions: check relay health, write a useful task, and reopen the saved answer.';
export const PUBLIC_TEST_CONTEXT=Object.freeze({title:'Public relay trial',nextAction:'',latestFinding:'Public demonstration. Reply with three short numbered actions only. No tools, links or code execution.'});
export const PUBLIC_TEST_INPUT_SHA=createHash('sha256').update(canonical({requestText:PUBLIC_TEST_REQUEST,taskContext:PUBLIC_TEST_CONTEXT})).digest('hex');
const approvalPrefix=source=>({'authenticated-owner-console':'owner-console:','authenticated-reusable-board':'reusable-board:','owner-enabled-public-demo':'public-demo-work:'})[source]??stop('approval_invalid');
export const admissionHash=value=>createHash('sha256').update(value).digest('hex');
export class AdmissionError extends Error{constructor(code){super(code);this.code=code;}}
export const stop=code=>{throw new AdmissionError(code);};
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const integer=value=>Number.isSafeInteger(value)&&value>=0;
const exact=(value,keys)=>value&&typeof value==='object'&&!Array.isArray(value)&&Object.keys(value).sort().join(',')===[...keys].sort().join(',');
export const legacyMarkerName=value=>typeof value==='string'&&/^one-call-[A-Za-z0-9_-]{1,100}\.json$/.test(value);
const availability=value=>value?.acceptingRequests===true&&(value.pendingUncertainty===false||value.isolatedFailures===true)&&value.costContradiction===false;
function fixturePath(file){
 if(typeof file!=='string'||!path.isAbsolute(file)||path.resolve(file)!==file||path.basename(file)!=='admission-fixture.sqlite')stop('fixture_storage_required');
 const dir=path.dirname(file),marker=path.join(dir,'fixture-only.marker');
 if(fs.realpathSync(dir)!==dir)stop('fixture_storage_required');
 const s=fs.lstatSync(marker);
 if(!s.isFile()||s.nlink!==1||fs.readFileSync(marker,'utf8')!=='PICARD_SYNTHETIC_ADMISSION_ONLY\n')stop('fixture_storage_required');
 for(const name of [file,file+'-wal',file+'-shm'])if(fs.existsSync(name)){const s=fs.lstatSync(name);if(!s.isFile()||s.isSymbolicLink()||s.nlink!==1)stop('fixture_storage_required');}
}
export function createLocalAdmissionStore(options={}){
 if(options.mode!=='synthetic-integration-only')stop('production_admission_disabled');
 fixturePath(options.dbPath);return createStore({...options,localTestOnly:true});
}
export function createAdmissionStore({activationEnabled=false,...options}={}){
 if(activationEnabled!==true)return null;
 const file=options.dbPath,dir=path.dirname(file??'');
 if(typeof file!=='string'||!path.isAbsolute(file)||path.resolve(file)!==file||fs.realpathSync(dir)!==dir)stop('admission_storage_invalid');
 const parent=fs.lstatSync(dir),state=fs.lstatSync(file);
 if(!parent.isDirectory()||parent.uid!==process.getuid?.()||(parent.mode&0o777)!==0o700||!state.isFile()||state.isSymbolicLink()||state.nlink!==1||state.uid!==process.getuid?.()||(state.mode&0o022)!==0)stop('admission_storage_invalid');
 if(!options.relayStore)stop('admission_storage_invalid');
 return createStore({...options,localTestOnly:false});
}
function createStore({dbPath,now=Date.now,randomNonce=()=>randomBytes(32).toString('base64url'),beforeCommit=()=>{},relayStore=null,localTestOnly,loadLegacyBaseline=null,readLegacyMarkers=null,legacyBinding=null,reusableBoardEnabled=false,measurementRunsEnabled=false,reusableBinding=null,workspaceEnabled=false}){
 // Reuse the existing schema in an explicitly marked disposable database.
 const relay=relayStore??createRelayStore({dbPath,now});
 const db=new DatabaseSync(dbPath);db.exec('PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL');
 const get=id=>db.prepare('SELECT * FROM relay_jobs WHERE event_id=?').get(id)??null;
 const transaction=fn=>{db.exec('BEGIN IMMEDIATE');try{const result=fn();beforeCommit();db.exec('COMMIT');return result;}catch(e){try{db.exec('ROLLBACK');}catch{}throw e;}};
 const clock=()=>{const at=now();if(!integer(at))stop('clock_invalid');return at;};
 function badgeScope(ownerId){
  if(typeof ownerId!=='string'||!ownerId||ownerId.length>200)stop('badge_interest_unavailable');
  return PREFIX+'badge-interest:'+admissionHash(canonical([ownerId,'badge-interest-v1']))+':';
 }
 function badgeInterestState(ownerId,voteId=null){
  const prefix=badgeScope(ownerId),s=db.prepare("SELECT COUNT(*) AS n,COALESCE(SUM(expires<>? OR LENGTH(nonce)<>? OR SUBSTR(nonce,?) GLOB '*[^0-9a-f]*'),0) AS bad FROM relay_nonces WHERE nonce GLOB ?").get(ASSOCIATION_EXPIRY,prefix.length+64,prefix.length+1,prefix+'*');
  if(!integer(s.n)||s.n>BADGE_INTEREST_LIMIT||s.bad)stop('badge_interest_unavailable');
  if(voteId!==null&&!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(voteId))stop('request_invalid');
  return {v:1,count:s.n,accepting:s.n<BADGE_INTEREST_LIMIT,voted:voteId!==null&&!!db.prepare('SELECT 1 FROM relay_nonces WHERE nonce=?').get(prefix+admissionHash(voteId))};
 }
 function saveBadgeInterest(ownerId,voteId){
  if(typeof voteId!=='string')stop('request_invalid');
  return transaction(()=>{
   const prior=badgeInterestState(ownerId,voteId);
   if(prior.voted)return {...prior,duplicate:true};
   if(!prior.accepting)stop('badge_interest_full');
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(badgeScope(ownerId)+admissionHash(voteId),ASSOCIATION_EXPIRY);
   return {...prior,count:prior.count+1,accepting:prior.count+1<BADGE_INTEREST_LIMIT,voted:true,duplicate:false};
  });
 }
 function decode(row){try{const at=row.nonce.lastIndexOf(':');const value=JSON.parse(Buffer.from(row.nonce.slice(at+1),'base64url').toString('utf8'));if(canonical(value)!==Buffer.from(row.nonce.slice(at+1),'base64url').toString('utf8'))stop('approval_record_invalid');return value;}catch{stop('approval_record_invalid');}}
 function key(scope,nonceHash,record){return PREFIX+'challenge:'+scope+':'+nonceHash+':'+Buffer.from(canonical(record)).toString('base64url');}
 function challengeRow(scope,nonceHash){
  if(!hex(scope)||!hex(nonceHash))stop('approval_invalid');
  const rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(PREFIX+'challenge:'+scope+':'+nonceHash+':*');
  if(rows.length!==1)stop('approval_invalid');return rows[0];
 }
 function prune(at){
  // Never remove bridge nonces, consumed grants, jobs or historical uncertainty.
  db.prepare('DELETE FROM relay_nonces WHERE (nonce GLOB ? OR nonce GLOB ?) AND expires<=?').run(PREFIX+'attempt:*',PREFIX+'challenge:*',at);
  const rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ?').all(PREFIX+'challenge:*');
  if(rows.length>128)stop('approval_capacity');
  for(const row of rows){const c=decode(row);if(c.used===false&&integer(c.expiresAt)&&c.expiresAt<=at)db.prepare('DELETE FROM relay_nonces WHERE nonce=?').run(row.nonce);}
 }
 function recordAttempt(scope){
  return transaction(()=>{const at=clock();prune(at);
   if(!hex(scope))stop('approval_invalid');
   const prefix=PREFIX+'attempt:'+scope+':';
   if(db.prepare('SELECT COUNT(*) AS n FROM relay_nonces WHERE nonce GLOB ?').get(prefix+'*').n>=10)stop('admission_rate_limited');
   const nonce=randomNonce();if(!/^[A-Za-z0-9_-]{43}$/.test(nonce))stop('nonce_unavailable');
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(prefix+admissionHash(nonce),at+60000);
  });
 }
 function issue({scope,sessionSha256,catalogueSha256,entryId,slotId,inputSha256,catalogueExpiresAt}){
  return transaction(()=>{const at=clock();prune(at);
   if(!hex(scope)||!hex(sessionSha256)||!hex(catalogueSha256)||!hex(inputSha256)||!integer(catalogueExpiresAt)||catalogueExpiresAt<=at)stop('approval_invalid');
   if(db.prepare('SELECT COUNT(*) AS n FROM relay_nonces WHERE nonce GLOB ?').get(PREFIX+'challenge:'+scope+':*').n>=16)stop('approval_capacity');
   const nonce=randomNonce();if(!/^[A-Za-z0-9_-]{43}$/.test(nonce))stop('nonce_unavailable');const hash=admissionHash(nonce);
   if(db.prepare('SELECT 1 FROM relay_nonces WHERE nonce GLOB ?').get(PREFIX+'challenge:'+scope+':'+hash+':*'))stop('nonce_unavailable');
   const record={v:1,sessionSha256,catalogueSha256,entryId,slotId,inputSha256,createdAt:at,expiresAt:Math.min(at+60000,catalogueExpiresAt),used:false};
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(key(scope,hash,record),catalogueExpiresAt);
   return {nonce,expiresAt:record.expiresAt};
  });
 }
 function inspect({scope,nonce,sessionSha256,catalogueSha256,entryId,slotId,inputSha256}){
  if(typeof nonce!=='string'||!/^[A-Za-z0-9_-]{43}$/.test(nonce))stop('approval_invalid');
  const row=challengeRow(scope,admissionHash(nonce)),c=decode(row),at=clock();
  if(Object.keys(c).sort().join(',')!=='catalogueSha256,createdAt,entryId,expiresAt,inputSha256,sessionSha256,slotId,used,v'||c.v!==1||c.sessionSha256!==sessionSha256||c.catalogueSha256!==catalogueSha256||c.entryId!==entryId||c.slotId!==slotId||c.inputSha256!==inputSha256||!integer(c.createdAt)||!integer(c.expiresAt)||c.createdAt>at||row.expires<=at||typeof c.used!=='boolean')stop('approval_invalid');
  return {row,record:c};
 }
 function commit({proof,plan,catalogue,selection,currentAvailability,revalidate}){
  return transaction(()=>{
   const {row,record:c}=inspect(proof),at=clock(),p=plan.intent.payload,old=get(p.eventId);
   if(old){
    let prior;try{prior=JSON.parse(old.payload_json);}catch{stop('existing_record_invalid');}
    const entry=catalogue.entries.find(e=>e.entryId===selection.entryId),slot=entry?.slots.find(s=>s.slotId===selection.slotId);
    const issued=Date.parse(prior.request?.createdAt),life=prior.grantExpiresAt-issued;
    const copy={...prior};delete copy.payloadHash;
    if(!slot||old.owner!==p.ownerId||old.task!==p.taskId||old.message_id!==slot.requestId||old.grant_id!==slot.grantId||old.payload_hash!==prior.payloadHash||old.grant_expires!==prior.grantExpiresAt||prior.eventId!==slot.eventId||prior.ownerId!==p.ownerId||prior.taskId!==p.taskId||prior.requestId!==slot.requestId||prior.grantId!==slot.grantId||prior.assistantId!==catalogue.assistantId||prior.request?.text!==entry.requestText||prior.request?.answerTo!==null||canonical(prior.context)!==canonical(entry.taskContext)||admissionHash(canonical(copy))!==prior.payloadHash||!integer(issued)||issued<catalogue.notBefore||issued>=catalogue.expiresAt||issued>at||prior.grantExpiresAt>catalogue.expiresAt||life<1000||life>catalogue.maxRequestLifetimeMs)stop('existing_record_invalid');
    if(!['queued','claimed','invoking','completed','failed','blocked','cancelled','uncertain'].includes(old.state))stop('existing_record_invalid');
    return {duplicate:true,ref:old.event_id,state:old.state};
   }
   // A used proof without its original row is corruption, never a new admission.
   if(c.used)stop('approval_record_invalid');
   if(c.expiresAt<=at||p.grantExpiresAt<=at)stop('approval_expired');
   if(!hex(catalogue.enrollmentId)||plan.gate?.enrollmentId!==catalogue.enrollmentId)stop('approval_record_invalid');
   if(!availability(currentAvailability())||(reusableBoardEnabled!==true&&hasEnrollmentUncertainty(catalogue.enrollmentId)))stop('admission_blocked');
   if(db.prepare('SELECT 1 FROM relay_revocations WHERE owner=? AND task=? AND grant_id=?').get(p.ownerId,p.taskId,p.grantId))stop('scope_revoked');
   if(grantSeenElsewhere(p.grantId,p.eventId))stop('scope_revoked');
   if(db.prepare('SELECT COUNT(*) AS n FROM relay_jobs').get().n>=10000)stop('queue_capacity');
   if(typeof revalidate!=='function'||revalidate()!==true)stop('catalogue_unavailable');
   if(!legacyAdmissionReady(catalogue.enrollmentId))stop('admission_blocked');
   db.prepare("INSERT INTO relay_jobs(event_id,owner,task,message_id,grant_id,grant_expires,payload_hash,payload_json,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'queued',?,?)").run(p.eventId,p.ownerId,p.taskId,p.requestId,p.grantId,p.grantExpiresAt,p.payloadHash,canonical(p),at,at);
   // This is durable stop metadata, never authentication or invocation authority.
   // It outlives catalogue/approval expiry and is atomic with the original job.
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(PREFIX+'enrollment:'+catalogue.enrollmentId+':'+p.eventId,ASSOCIATION_EXPIRY);
   db.prepare('UPDATE relay_nonces SET nonce=? WHERE nonce=?').run(key(proof.scope,admissionHash(proof.nonce),{...c,used:true}),row.nonce);
   return {duplicate:false,ref:p.eventId,state:'queued'};
  });
 }
 function isApproved({catalogue,entry,slot,catalogueSha256}){
  if(!db.prepare('SELECT 1 FROM relay_nonces WHERE nonce=? AND expires=?').get(PREFIX+'enrollment:'+catalogue.enrollmentId+':'+slot.eventId,ASSOCIATION_EXPIRY))return false;
  const signed=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(PREFIX+'signed-bridge:'+slot.eventId+':*');
  if(signed.length){
   if(signed.length!==1||signed[0].expires!==ASSOCIATION_EXPIRY)return false;
   const c=decode(signed[0]),row=get(slot.eventId);
   return exact(c,['v','source','catalogueSha256','entryId','slotId','inputSha256','payloadHash','workSha256','createdAt'])&&c.v===1&&c.source==='authenticated-signed-bridge'&&c.catalogueSha256===catalogueSha256&&c.entryId===entry.entryId&&c.slotId===slot.slotId&&c.inputSha256===entry.inputSha256&&integer(c.createdAt)&&c.createdAt<=clock()&&row?.payload_hash===c.payloadHash&&hex(c.workSha256)&&admissionHash(row.payload_json)===c.workSha256;
  }
  const scope=admissionHash(canonical([catalogue.ownerId,catalogue.taskId]));
  const rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 129').all(PREFIX+'challenge:'+scope+':*');
  if(rows.length>128)return false;
  return rows.some(row=>{const c=decode(row);return c.used===true&&row.expires>clock()&&c.catalogueSha256===catalogueSha256&&c.entryId===entry.entryId&&c.slotId===slot.slotId&&c.inputSha256===entry.inputSha256;});
 }
 function commitSignedBridge({payload,catalogue,selection,catalogueSha256,currentAvailability,revalidate}){
  // Only the explicitly enabled adapter calls this after receiver HMAC checks.
  // This is a distinct audit source, never a fabricated browser-session proof.
  return transaction(()=>{
   const at=clock(),p=payload,entry=catalogue.entries.find(e=>e.entryId===selection.entryId),slot=entry?.slots.find(s=>s.slotId===selection.slotId),issued=Date.parse(p?.request?.createdAt),copy={...p};delete copy.payloadHash;
   if(!slot||!hex(catalogueSha256)||!hex(catalogue.enrollmentId)||p?.v!==1||p.eventId!==slot.eventId||p.ownerId!==catalogue.ownerId||p.taskId!==catalogue.taskId||p.requestId!==slot.requestId||p.grantId!==slot.grantId||p.assistantId!==catalogue.assistantId||p.request?.text!==entry.requestText||p.request?.answerTo!==null||canonical(p.context)!==canonical(entry.taskContext)||admissionHash(canonical(copy))!==p.payloadHash||admissionHash(canonical([p.ownerId,p.taskId,p.requestId]))!==p.eventId||!integer(issued)||new Date(issued).toISOString()!==p.request.createdAt||issued<catalogue.notBefore||issued>at||issued>=catalogue.expiresAt||!integer(p.grantExpiresAt)||p.grantExpiresAt-issued<1000||p.grantExpiresAt-issued>catalogue.maxRequestLifetimeMs||p.grantExpiresAt>catalogue.expiresAt)stop('existing_record_invalid');
   const old=get(p.eventId);
   if(old){
    if(old.payload_json!==canonical(p)||old.payload_hash!==p.payloadHash||old.owner!==p.ownerId||old.task!==p.taskId||old.message_id!==p.requestId||old.grant_id!==p.grantId||old.grant_expires!==p.grantExpiresAt||!isApproved({catalogue,entry,slot,catalogueSha256}))stop('existing_record_invalid');
    return {duplicate:true,ref:p.eventId,state:old.state};
   }
   if(p.grantExpiresAt<=at||at>=catalogue.expiresAt)stop('approval_expired');
   if(!availability(currentAvailability())||(reusableBoardEnabled!==true&&hasEnrollmentUncertainty(catalogue.enrollmentId)))stop('admission_blocked');
   if(db.prepare('SELECT 1 FROM relay_revocations WHERE owner=? AND task=? AND grant_id=?').get(p.ownerId,p.taskId,p.grantId)||grantSeenElsewhere(p.grantId,p.eventId))stop('scope_revoked');
   if(db.prepare('SELECT COUNT(*) AS n FROM relay_jobs').get().n>=10000)stop('queue_capacity');
   if(typeof revalidate!=='function'||revalidate()!==true)stop('catalogue_unavailable');
   if(!legacyAdmissionReady(catalogue.enrollmentId))stop('admission_blocked');
   const approval={v:1,source:'authenticated-signed-bridge',catalogueSha256,entryId:entry.entryId,slotId:slot.slotId,inputSha256:entry.inputSha256,payloadHash:p.payloadHash,workSha256:admissionHash(canonical(p)),createdAt:at};
   db.prepare("INSERT INTO relay_jobs(event_id,owner,task,message_id,grant_id,grant_expires,payload_hash,payload_json,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'queued',?,?)").run(p.eventId,p.ownerId,p.taskId,p.requestId,p.grantId,p.grantExpiresAt,p.payloadHash,canonical(p),at,at);
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(PREFIX+'enrollment:'+catalogue.enrollmentId+':'+p.eventId,ASSOCIATION_EXPIRY);
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(PREFIX+'signed-bridge:'+p.eventId+':'+Buffer.from(canonical(approval)).toString('base64url'),ASSOCIATION_EXPIRY);
   return {duplicate:false,ref:p.eventId,state:'queued'};
  });
 }
 function grantSeenElsewhere(grantId,eventId){return !!db.prepare('SELECT 1 FROM relay_jobs WHERE grant_id=? AND event_id<>? LIMIT 1').get(grantId,eventId);}
 // Caller MUST verify the Board HMAC and validate the attestation first. The
 // transaction rechecks all mutable restrictions and atomically persists the
 // immutable work, its approval record and its enrollment association.
 function commitReusable({payload,approval,currentAvailability,revalidate,source,beforeInsert=()=>{}}){
  if(reusableBoardEnabled!==true||!reusableBinding||!hex(reusableBinding.enrollmentId)||typeof reusableBinding.ownerId!=='string'||!reusableBinding.ownerId)stop('production_admission_disabled');
  return transaction(()=>{
   const p=payload,a=approval,at=clock(),copy={...p};delete copy.payloadHash;const issued=Date.parse(p?.request?.createdAt);
   if(!validReusableApprovalShape(a)||!['public-source-review','sanitized-source-proposal'].includes(a.purpose)||a.enrollmentId!==reusableBinding.enrollmentId||!hex(a.inputSha256)||!integer(a.issuedAt)||!integer(a.expiresAt)||a.issuedAt>at||a.expiresAt-a.issuedAt<1000||a.expiresAt-a.issuedAt>3600000||!exact(p,['v','eventId','ownerId','taskId','requestId','grantId','assistantId','grantExpiresAt','payloadHash','request','context'])||p.v!==1||p.ownerId!==reusableBinding.ownerId||typeof p.taskId!=='string'||!p.taskId||p.taskId.length>200||typeof p.requestId!=='string'||!p.requestId||typeof p.grantId!=='string'||!p.grantId||p.assistantId!==(reusableBinding.assistantId??GROQ_ASSISTANT_ID)||!hex(p.eventId)||admissionHash(canonical([p.ownerId,p.taskId,p.requestId]))!==p.eventId||admissionHash(canonical(copy))!==p.payloadHash||!integer(issued)||new Date(issued).toISOString()!==p.request?.createdAt||issued<a.issuedAt||issued>at||p.grantExpiresAt!==a.expiresAt||!exact(p.request,['text','createdAt','answerTo'])||typeof p.request.text!=='string'||!p.request.text||p.request.text.length>4000||p.request.answerTo!==null||!exact(p.context,['title','nextAction','latestFinding'])||admissionHash(canonical({requestText:p.request.text,taskContext:p.context}))!==a.inputSha256)stop('approval_invalid');
   const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
   if(!uuid(p.requestId)||!uuid(p.grantId)||typeof p.context.title!=='string'||!p.context.title||p.context.title.length>200||typeof p.context.nextAction!=='string'||p.context.nextAction.length>1500||typeof p.context.latestFinding!=='string'||p.context.latestFinding.length>4000||Buffer.byteLength(JSON.stringify({request:p.request.text,context:p.context}))>12000)stop('approval_invalid');
   const prefix=PREFIX+approvalPrefix(source)+p.eventId+':',rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(prefix+'*'),old=get(p.eventId),assoc=PREFIX+'enrollment:'+a.enrollmentId+':'+p.eventId;
   if(a.v===2&&source!=='authenticated-reusable-board')stop('approval_invalid');
   if(a.v===2&&!old&&measurementRunsEnabled!==true)stop('production_admission_disabled');
   const runKey=a.v===2?PREFIX+'measurement-run:'+p.ownerId+':'+a.measurementRunId:null,runBinding=a.v===2?admissionHash(canonical({eventId:p.eventId,payloadHash:p.payloadHash,envelope:a.measurementEnvelopeSha256})):null;
   if(runKey){const bound=db.prepare('SELECT nonce FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(runKey+':*');if(bound.length&&(bound.length!==1||bound[0].nonce!==runKey+':'+runBinding||!old))stop('measurement_run_consumed');}
   beforeInsert(p,!!old);
   if(old){if(rows.length!==1||rows[0].expires!==ASSOCIATION_EXPIRY||old.payload_json!==canonical(p)||!db.prepare('SELECT 1 FROM relay_nonces WHERE nonce=? AND expires=?').get(assoc,ASSOCIATION_EXPIRY)||canonical(decode(rows[0]))!==canonical({v:1,source,approval:a,workSha256:admissionHash(canonical(p))}))stop('existing_record_invalid');return {duplicate:true,ref:p.eventId,state:old.state};}
   if(rows.length||a.expiresAt<=at)stop('approval_expired');
   if(a.v===2){const previous=get(a.previousEventId);let body;try{body=JSON.parse(previous?.result_json??'null')?.body;}catch{}if(!previous||previous.owner!==p.ownerId||previous.task!==p.taskId||previous.state!=='completed'||typeof body!=='string'||admissionHash(body)!==a.previousResultSha256)stop('measurement_predecessor_not_completed');const unresolved=db.prepare("SELECT 1 FROM relay_jobs WHERE owner=? AND task=? AND event_id<>? AND json_extract(payload_json,'$.request.text')=? AND json_extract(payload_json,'$.context')=? AND state<>'completed' LIMIT 1").get(p.ownerId,p.taskId,p.eventId,p.request.text,canonical(p.context));if(unresolved)stop('measurement_input_unresolved');}
   if(!availability(currentAvailability()))stop('admission_blocked');
   if(db.prepare('SELECT 1 FROM relay_revocations WHERE owner=? AND task=? AND grant_id=?').get(p.ownerId,p.taskId,p.grantId)||grantSeenElsewhere(p.grantId,p.eventId))stop('scope_revoked');
   if(db.prepare('SELECT COUNT(*) AS n FROM relay_jobs').get().n>=10000||db.prepare("SELECT COUNT(*) AS n FROM relay_jobs WHERE state IN ('queued','claimed','invoking')").get().n>=8)stop('queue_capacity');
   if(typeof revalidate!=='function'||revalidate()!==true||!legacyAdmissionReady(a.enrollmentId))stop('admission_blocked');
   const record={v:1,source,approval:a,workSha256:admissionHash(canonical(p))};
   db.prepare("INSERT INTO relay_jobs(event_id,owner,task,message_id,grant_id,grant_expires,payload_hash,payload_json,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'queued',?,?)").run(p.eventId,p.ownerId,p.taskId,p.requestId,p.grantId,p.grantExpiresAt,p.payloadHash,canonical(p),at,at);
   if(runKey)db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(runKey+':'+runBinding,ASSOCIATION_EXPIRY);
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(assoc,ASSOCIATION_EXPIRY);db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(prefix+Buffer.from(canonical(record)).toString('base64url'),ASSOCIATION_EXPIRY);
   return {duplicate:false,ref:p.eventId,state:'queued'};
  });
 }
 function getReusable(eventId,source){
  if(reusableBoardEnabled!==true||!reusableBinding||!hex(eventId))return null;
  try{
   const row=get(eventId),rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(PREFIX+approvalPrefix(source)+eventId+':*');
   if(!row||rows.length!==1||rows[0].expires!==ASSOCIATION_EXPIRY)return null;
   const record=decode(rows[0]),a=record.approval,p=JSON.parse(row.payload_json),assoc=PREFIX+'enrollment:'+reusableBinding.enrollmentId+':'+eventId;
   if(!exact(record,['v','source','approval','workSha256'])||record.v!==1||record.source!==source||!validReusableApprovalShape(a)||!['public-source-review','sanitized-source-proposal'].includes(a.purpose)||a.enrollmentId!==reusableBinding.enrollmentId||!hex(a.inputSha256)||!integer(a.issuedAt)||!integer(a.expiresAt)||a.expiresAt-a.issuedAt<1000||a.expiresAt-a.issuedAt>3600000||!db.prepare('SELECT 1 FROM relay_nonces WHERE nonce=? AND expires=?').get(assoc,ASSOCIATION_EXPIRY)||record.workSha256!==admissionHash(row.payload_json)||canonical(p)!==row.payload_json||p.ownerId!==reusableBinding.ownerId||p.assistantId!==(reusableBinding.assistantId??GROQ_ASSISTANT_ID)||row.owner!==p.ownerId||row.task!==p.taskId||row.message_id!==p.requestId||row.grant_id!==p.grantId||row.grant_expires!==a.expiresAt||p.grantExpiresAt!==a.expiresAt||row.payload_hash!==p.payloadHash||admissionHash(canonical({requestText:p.request?.text,taskContext:p.context}))!==a.inputSha256)return null;
   if(a.v===2&&(source!=='authenticated-reusable-board'||!db.prepare('SELECT 1 FROM relay_nonces WHERE nonce=? AND expires=?').get(PREFIX+'measurement-run:'+p.ownerId+':'+a.measurementRunId+':'+admissionHash(canonical({eventId:p.eventId,payloadHash:p.payloadHash,envelope:a.measurementEnvelopeSha256})),ASSOCIATION_EXPIRY)))return null;
   return {row,payload:p,approval:a};
  }catch{return null;}
 }
 // Read-only provenance, never dispatch authority. Expired approvals remain evidence.
 function readHistoricalApproval(eventId,source){
  if(reusableBoardEnabled!==true||!reusableBinding||!hex(eventId))return null;
  try{
   const row=get(eventId),rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(PREFIX+approvalPrefix(source)+eventId+':*');
   if(!rows.length)return null;
   if(!row||rows.length!==1||rows[0].expires!==ASSOCIATION_EXPIRY)stop('existing_record_invalid');
   const record=decode(rows[0]),a=record.approval,p=JSON.parse(row.payload_json),assoc=PREFIX+'enrollment:'+a.enrollmentId+':'+eventId;
   if(!exact(record,['v','source','approval','workSha256'])||record.v!==1||record.source!==source||!validReusableApprovalShape(a)||!['public-source-review','sanitized-source-proposal'].includes(a.purpose)||!hex(a.enrollmentId)||!hex(a.inputSha256)||!integer(a.issuedAt)||!integer(a.expiresAt)||a.expiresAt-a.issuedAt<1000||a.expiresAt-a.issuedAt>3600000||!db.prepare('SELECT 1 FROM relay_nonces WHERE nonce=? AND expires=?').get(assoc,ASSOCIATION_EXPIRY)||record.workSha256!==admissionHash(row.payload_json)||canonical(p)!==row.payload_json||p.ownerId!==reusableBinding.ownerId||row.owner!==p.ownerId||row.task!==p.taskId||row.message_id!==p.requestId||row.grant_id!==p.grantId||row.grant_expires!==a.expiresAt||p.grantExpiresAt!==a.expiresAt||row.payload_hash!==p.payloadHash||admissionHash(canonical({requestText:p.request?.text,taskContext:p.context}))!==a.inputSha256)stop('existing_record_invalid');
   const copy={...p};delete copy.payloadHash;const issued=Date.parse(p.request?.createdAt);
   const associations=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(PREFIX+'enrollment:*:'+eventId);
   const retiredOwnerRequest=source==='authenticated-owner-console'&&p.assistantId===RETIRED_OPENAI_ASSISTANT_ID;
   if(associations.length!==1||associations[0].nonce!==assoc||associations[0].expires!==ASSOCIATION_EXPIRY||p.eventId!==eventId||(!retiredOwnerRequest&&!supportedAdmissionAssistant(p.assistantId))||admissionHash(canonical([p.ownerId,p.taskId,p.requestId]))!==eventId||admissionHash(canonical(copy))!==p.payloadHash||!integer(issued)||issued<a.issuedAt||issued>=a.expiresAt||a.issuedAt>clock()||issued>clock())stop('existing_record_invalid');
   if(a.v===2&&(source!=='authenticated-reusable-board'||!db.prepare('SELECT 1 FROM relay_nonces WHERE nonce=? AND expires=?').get(PREFIX+'measurement-run:'+p.ownerId+':'+a.measurementRunId+':'+admissionHash(canonical({eventId:p.eventId,payloadHash:p.payloadHash,envelope:a.measurementEnvelopeSha256})),ASSOCIATION_EXPIRY)))stop('existing_record_invalid');
   return {row,payload:p,approval:a,source};
  }catch{stop('existing_record_invalid');}
 }
 function readHistoricalWork(id){
  const owner=workspaceEnabled===true?readHistoricalApproval(id,'authenticated-owner-console'):null,board=readHistoricalApproval(id,'authenticated-reusable-board');
  const demo=readHistoricalApproval(id,'owner-enabled-public-demo');
  if([owner,board,demo].filter(Boolean).length>1)stop('existing_record_invalid');return owner??board??demo;
 }
 function commitReusableBoard(options){return commitReusable({...options,source:'authenticated-reusable-board'});}
 function getReusableBoard(id){return getReusable(id,'authenticated-reusable-board');}
 function getWorkspaceWork(id){return workspaceEnabled===true?getReusable(id,'authenticated-owner-console'):null;}
 function commitWorkspace({draft,proof,currentAvailability,revalidate,authorize=()=>true}){
  if(workspaceEnabled!==true)stop('production_admission_disabled');
  return commitReusable({payload:draft.payload,approval:draft.approval,currentAvailability,revalidate,source:'authenticated-owner-console',beforeInsert(p,old){
   if(authorize()!==true)stop('auth_failed');
   const {row,record}=inspect(proof);
   if(proof.inputSha256!==draft.draftSha256||proof.entryId!==p.requestId||proof.slotId!=='workspace'||proof.catalogueSha256!==draft.configurationSha256)stop('approval_invalid');
   if(!old&&(record.used||record.expiresAt<=clock()))stop('approval_expired');
   if(!old)db.prepare('UPDATE relay_nonces SET nonce=? WHERE nonce=?').run(key(proof.scope,admissionHash(proof.nonce),{...record,used:true}),row.nonce);
  }});
 }
 function listReusableBoard(){
  if(reusableBoardEnabled!==true||!reusableBinding)return [];
  const rows=db.prepare("SELECT event_id FROM relay_jobs WHERE state IN ('queued','claimed','invoking') ORDER BY created_at,event_id LIMIT 9").all();
  if(rows.length>8)stop('queue_capacity');return rows.map(x=>x.event_id).filter(id=>getReusableBoard(id)||getWorkspaceWork(id)||getPublicTestWork(id));
 }

 // A separate finite public authority. It cannot manufacture owner-console or
 // signed-Board approvals. All eight slots are charged in the same transaction
 // that queues the exact work, before dispatch can perform external I/O.
 const demoScope=()=>admissionHash(reusableBinding?.ownerId??'');
 const demoPrefix=()=>PREFIX+'public-demo:'+demoScope()+':';
 function demoRecord(name){
  const rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(demoPrefix()+name+':*');
  if(!rows.length)return null;if(rows.length!==1||rows[0].expires!==ASSOCIATION_EXPIRY)stop('public_test_invalid');
  return {row:rows[0],value:decode(rows[0])};
 }
 function saveDemo(name,value,old=null){
  const nonce=demoPrefix()+name+':'+Buffer.from(canonical(value)).toString('base64url');
  if(old)db.prepare('UPDATE relay_nonces SET nonce=? WHERE nonce=?').run(nonce,old.row.nonce);
  else db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(nonce,ASSOCIATION_EXPIRY);
 }
 function publicTestState(){
  const r=demoRecord('state');if(!r)return {v:1,revision:0,enabled:false,totalGranted:0,totalUsed:0,totalRetired:0,batchId:null,lastSubmissionAt:0};
  const s=r.value;
  if(!exact(s,['v','revision','enabled','totalGranted','totalUsed','totalRetired','batchId','lastSubmissionAt'])||s.v!==1||!integer(s.revision)||typeof s.enabled!=='boolean'||!integer(s.totalGranted)||!integer(s.totalUsed)||!integer(s.totalRetired)||s.totalGranted%8||s.totalUsed+s.totalRetired>s.totalGranted||!integer(s.lastSubmissionAt)||!hex(s.batchId))stop('public_test_invalid');
  return s;
 }
 function publicTestBatchSpec(binding){
  return {v:1,source:'fresh-owner-public-trial',ownerId:binding.ownerId,enrollmentId:binding.enrollmentId,configurationSha256:binding.configurationSha256,publicOrigin:binding.publicTestOrigin,inputSha256:PUBLIC_TEST_INPUT_SHA,requestText:PUBLIC_TEST_REQUEST,taskContext:PUBLIC_TEST_CONTEXT,maxCalls:8,maxOutputTokens:512,budgetUsd:0,paidFallback:false,tools:false,retries:0,lifetimeMs:172800000,publicResults:true};
 }
 function activatePublicTest({proof,binding,expectedRevision,revalidate,authorize}){
  return transaction(()=>{
   const at=clock(),{row,record}=inspect(proof),spec=publicTestBatchSpec(binding),s=publicTestState();
   if(binding.ownerId!==reusableBinding?.ownerId||binding.enrollmentId!==reusableBinding?.enrollmentId||!hex(binding.configurationSha256)||proof.inputSha256!==admissionHash(canonical(spec))||proof.entryId!=='public-trial'||proof.slotId!=='eight'||proof.catalogueSha256!==binding.configurationSha256||record.used||record.expiresAt<=at||authorize()!==true||revalidate()!==true||expectedRevision!==s.revision)stop('approval_invalid');
   // A refill is always explicit, after exhaustion. No recovery path resets it.
   const previous=s.batchId&&demoRecord('batch-'+s.batchId)?.value,left=s.totalGranted-s.totalUsed-s.totalRetired;
   if(left&&(!previous||at<previous.expiresAt)||publicTestActive().length||publicTestUncertain())stop('public_test_refill_blocked');
   const batchId=admissionHash(canonical({spec,revision:s.revision+1,nonce:admissionHash(proof.nonce),at}));
   saveDemo('batch-'+batchId,{spec,approvedAt:at,expiresAt:at+spec.lifetimeMs,sessionSha256:proof.sessionSha256,nonceSha256:admissionHash(proof.nonce)});
   saveDemo('state',{...s,revision:s.revision+1,enabled:true,totalGranted:s.totalGranted+8,totalRetired:s.totalRetired+left,batchId},demoRecord('state'));
   db.prepare('UPDATE relay_nonces SET nonce=? WHERE nonce=?').run(key(proof.scope,admissionHash(proof.nonce),{...record,used:true}),row.nonce);
   return publicTestState();
  });
 }
 function disablePublicTest(){return transaction(()=>{const old=demoRecord('state');if(!old)return publicTestState();const s=publicTestState();saveDemo('state',{...s,revision:s.revision+1,enabled:false},old);return publicTestState();});}
 function resumePublicTest(binding){return transaction(()=>{const s=publicTestState(),batch=s.batchId&&demoRecord('batch-'+s.batchId)?.value;if(!batch||canonical(batch.spec)!==canonical(publicTestBatchSpec(binding))||clock()>=batch.expiresAt||s.totalUsed+s.totalRetired>=s.totalGranted||publicTestUncertain())stop('public_test_unavailable');saveDemo('state',{...s,revision:s.revision+1,enabled:true},demoRecord('state'));return publicTestState();});}
 function publicTestActive(){return db.prepare("SELECT event_id FROM relay_jobs WHERE owner=? AND task='public-demo' AND state IN ('queued','claimed','invoking') LIMIT 9").all(reusableBinding?.ownerId??'');}
 function publicTestUncertain(){return !!db.prepare("SELECT 1 FROM relay_jobs WHERE owner=? AND task='public-demo' AND state='uncertain' LIMIT 1").get(reusableBinding?.ownerId??'');}
 function publicTestReady(binding){const s=publicTestState(),b=s.batchId&&demoRecord('batch-'+s.batchId)?.value;return !!(s.enabled&&s.totalUsed+s.totalRetired<s.totalGranted&&b&&clock()>=b.approvedAt&&clock()<b.expiresAt&&canonical(b.spec)===canonical(publicTestBatchSpec(binding))&&!publicTestActive().length&&!publicTestUncertain());}
 function publicTestCanRefill(){const s=publicTestState(),b=s.batchId&&demoRecord('batch-'+s.batchId)?.value;return !publicTestActive().length&&!publicTestUncertain()&&(s.totalUsed+s.totalRetired===s.totalGranted||!!b&&clock()>=b.expiresAt);}
 function getPublicTestWork(id,{historical=false}={}){
  const saved=historical?readHistoricalApproval(id,'owner-enabled-public-demo'):getReusable(id,'owner-enabled-public-demo');if(!saved)return null;
  const link=demoRecord('work-'+id)?.value,batch=link&&demoRecord('batch-'+link.batchId)?.value,p=saved.payload,a=saved.approval;
  if(!link||!hex(link.batchId)||!batch||batch.spec.inputSha256!==PUBLIC_TEST_INPUT_SHA||batch.spec.requestText!==PUBLIC_TEST_REQUEST||canonical(batch.spec.taskContext)!==canonical(PUBLIC_TEST_CONTEXT)||batch.spec.maxCalls!==8||batch.spec.maxOutputTokens!==512||batch.spec.enrollmentId!==a.enrollmentId||p.taskId!=='public-demo'||p.request.text!==PUBLIC_TEST_REQUEST||canonical(p.context)!==canonical(PUBLIC_TEST_CONTEXT)||a.inputSha256!==PUBLIC_TEST_INPUT_SHA||a.maxCompletionTokens!==undefined||a.issuedAt<batch.approvedAt||a.issuedAt>=batch.expiresAt||!integer(link.ordinal)||link.ordinal<1||link.ordinal>8)stop('public_test_invalid');
  return {...saved,publicTest:{batchId:link.batchId,configurationSha256:batch.spec.configurationSha256,publicOrigin:batch.spec.publicOrigin,authorizedUntil:batch.expiresAt}};
 }
 function publicTestReceipt(requestId){
  if(!/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(requestId??''))return null;
  const receipt=demoRecord('receipt-'+requestId)?.value;if(!receipt)return null;
  const saved=getPublicTestWork(receipt.ref,{historical:true});if(!saved||saved.payload.requestId!==requestId)stop('public_test_invalid');return {...receipt,saved};
 }
 function commitPublicTest({draft,binding,clientSha256,currentAvailability,revalidate}){
  const p=draft.payload,a=draft.approval;
  return commitReusable({payload:p,approval:a,source:'owner-enabled-public-demo',currentAvailability,revalidate,beforeInsert(payload,old){
   const prior=publicTestReceipt(p.requestId);if(old){if(!prior||prior.clientSha256!==clientSha256)stop('public_test_invalid');return;}
   const at=clock(),s=publicTestState(),batch=s.batchId&&demoRecord('batch-'+s.batchId)?.value;
   if(!s.enabled||s.totalUsed+s.totalRetired>=s.totalGranted||!batch||at<batch.approvedAt||at>=batch.expiresAt||canonical(batch.spec)!==canonical(publicTestBatchSpec(binding))||publicTestActive().length||publicTestUncertain())stop('public_test_unavailable');
   if(!hex(clientSha256)||p.taskId!=='public-demo'||p.request.text!==PUBLIC_TEST_REQUEST||canonical(p.context)!==canonical(PUBLIC_TEST_CONTEXT)||a.inputSha256!==PUBLIC_TEST_INPUT_SHA||a.maxCompletionTokens!==undefined)stop('public_test_invalid');
   const last=demoRecord('client-'+clientSha256);
   if(s.lastSubmissionAt&&at-s.lastSubmissionAt<15000||last&&at-last.value.at<600000)stop('admission_rate_limited');
   // Bound persistent client state by successful, already finite admissions.
   if(db.prepare('SELECT COUNT(*) AS n FROM relay_nonces WHERE nonce GLOB ?').get(demoPrefix()+'receipt-*').n>=10000)stop('queue_capacity');
   saveDemo('state',{...s,totalUsed:s.totalUsed+1,lastSubmissionAt:at},demoRecord('state'));
   saveDemo('client-'+clientSha256,{at},last);
   saveDemo('work-'+p.eventId,{batchId:s.batchId,ordinal:8-(s.totalGranted-s.totalUsed-s.totalRetired)+1});
   saveDemo('receipt-'+p.requestId,{ref:p.eventId,clientSha256});
  }});
 }

 // New owner-console metadata uses a separate durable namespace. It neither
 // changes the schema nor rewrites any legacy grant, invocation or answer.
 const workspaceScope=()=>admissionHash(reusableBinding?.ownerId??'');
 // Tool credentials live in their own bounded durable namespace. Only hashes
 // are persisted; browser login/logout never changes these records.
 const clientPrefix=()=>PREFIX+'workspace:'+workspaceScope()+':client:';
 const clientId=value=>typeof value==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(value);
 function clientRecord(id){
  if(workspaceEnabled!==true||!clientId(id))stop('auth_failed');
  const rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(clientPrefix()+id+':*');
  if(rows.length!==1||rows[0].expires!==ASSOCIATION_EXPIRY)stop('auth_failed');
  const c=decode(rows[0]);
  if(!exact(c,['v','id','ownerId','origin','label','mode','tokenSha256','createdAt','expiresAt','lastSeenAt','revokedAt'])||c.v!==1||c.id!==id||c.ownerId!==reusableBinding?.ownerId||typeof c.label!=='string'||c.label.length<1||c.label.length>80||!['read','approved-work'].includes(c.mode)||!hex(c.tokenSha256)||![c.createdAt,c.expiresAt,c.lastSeenAt].every(integer)||c.expiresAt<=c.createdAt||c.expiresAt-c.createdAt>2592000000||c.lastSeenAt<c.createdAt||!(c.revokedAt===null||integer(c.revokedAt)))stop('auth_failed');
  try{if(new URL(c.origin).origin!==c.origin||!c.origin.startsWith('https://'))stop('auth_failed');}catch{stop('auth_failed');}
  return {row:rows[0],record:c};
 }
 const publicClient=c=>{const {tokenSha256,ownerId,...metadata}=c;return metadata;};
 function replaceClient(row,c){db.prepare('UPDATE relay_nonces SET nonce=? WHERE nonce=?').run(clientPrefix()+c.id+':'+Buffer.from(canonical(c)).toString('base64url'),row.nonce);}
 function listWorkspaceClients(origin){
  if(workspaceEnabled!==true)stop('production_admission_disabled');
  const rows=db.prepare('SELECT nonce FROM relay_nonces WHERE nonce GLOB ? LIMIT 65').all(clientPrefix()+'*');
  if(rows.length>64)stop('client_capacity');
  return rows.map(row=>clientRecord(row.nonce.slice(clientPrefix().length,clientPrefix().length+36)).record).filter(c=>c.origin===origin).map(publicClient);
 }
 function createWorkspaceClient({origin,label,mode,lifetimeMs}){
  if(workspaceEnabled!==true||typeof label!=='string'||!label.trim()||label.trim()!==label||label.length>80||/[\x00-\x1f\x7f]/.test(label)||!['read','approved-work'].includes(mode)||!integer(lifetimeMs)||lifetimeMs<60000||lifetimeMs>2592000000)stop('request_invalid');
  try{if(new URL(origin).origin!==origin||!origin.startsWith('https://'))stop('request_invalid');}catch{stop('request_invalid');}
  return transaction(()=>{
   if(db.prepare('SELECT COUNT(*) AS n FROM relay_nonces WHERE nonce GLOB ?').get(clientPrefix()+'*').n>=64)stop('client_capacity');
   const at=clock(),id=randomUUID(),token='pwt_'+id+'.'+randomBytes(32).toString('base64url');
   const record={v:1,id,ownerId:reusableBinding.ownerId,origin,label,mode,tokenSha256:admissionHash(token),createdAt:at,expiresAt:at+lifetimeMs,lastSeenAt:at,revokedAt:null};
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(clientPrefix()+id+':'+Buffer.from(canonical(record)).toString('base64url'),ASSOCIATION_EXPIRY);
   return {client:publicClient(record),token};
  });
 }
 function workspaceClient(id,origin){const {record:c}=clientRecord(id),at=clock();if(c.origin!==origin||c.revokedAt!==null||at<c.lastSeenAt||at>=c.expiresAt)stop('auth_failed');return c;}
 function authenticateWorkspaceClient(token,origin){
  if(typeof token!=='string'||!/^pwt_[a-f0-9-]{36}\.[A-Za-z0-9_-]{43}$/.test(token))stop('auth_failed');
  return transaction(()=>{const id=token.slice(4,40),c=workspaceClient(id,origin);if(admissionHash(token)!==c.tokenSha256)stop('auth_failed');
   const {row}=clientRecord(id),updated={...c,lastSeenAt:clock()};replaceClient(row,updated);return updated;});
 }
 function revokeWorkspaceClient(id,origin){return transaction(()=>{const {row,record:c}=clientRecord(id);if(c.origin!==origin||clock()<c.lastSeenAt)stop('auth_failed');const updated={...c,revokedAt:c.revokedAt??clock()};replaceClient(row,updated);return publicClient(updated);});}
 const draftPrefix=id=>PREFIX+'workspace:'+workspaceScope()+':draft:'+id+':';
 function getWorkspaceDraft(requestId){
  if(workspaceEnabled!==true||typeof requestId!=='string'||!/^[a-f0-9-]{36}$/.test(requestId))return null;
  const rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(draftPrefix(requestId)+'*');
  if(!rows.length)return null;if(rows.length!==1||rows[0].expires!==ASSOCIATION_EXPIRY)stop('approval_record_invalid');return decode(rows[0]);
 }
 function getWorkspaceDraftByRef(ref){
  if(workspaceEnabled!==true||!hex(ref))return null;
  const prefix=PREFIX+'workspace:'+workspaceScope()+':ref:'+ref+':';
  const rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(prefix+'*');
  if(!rows.length)return null;if(rows.length!==1||rows[0].expires!==ASSOCIATION_EXPIRY)stop('approval_record_invalid');
  const d=getWorkspaceDraft(rows[0].nonce.slice(prefix.length));if(!d||d.payload.eventId!==ref)stop('approval_record_invalid');return d;
 }
 function saveWorkspaceDraft(draft){
  if(workspaceEnabled!==true||draft.payload.ownerId!==reusableBinding?.ownerId)stop('production_admission_disabled');
  return transaction(()=>{
   const old=getWorkspaceDraft(draft.payload.requestId);
   if(old){
    const same=old.payload.taskId===draft.payload.taskId&&old.payload.request.text===draft.payload.request.text&&canonical(old.payload.context)===canonical(draft.payload.context)&&old.approval.purpose===draft.approval.purpose&&old.configurationSha256===draft.configurationSha256;
    if(!same)stop('draft_conflict');return old;
   }
   const all=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 10001').all(PREFIX+'workspace:'+workspaceScope()+':draft:*');
   let pending=0;
   for(const row of all){const d=decode(row);if(!get(d.payload?.eventId)&&d.approval?.expiresAt>clock())pending++;}
   if(all.length>=10000||pending>=16)stop('queue_capacity');
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(draftPrefix(draft.payload.requestId)+Buffer.from(canonical(draft)).toString('base64url'),ASSOCIATION_EXPIRY);
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(PREFIX+'workspace:'+workspaceScope()+':ref:'+draft.payload.eventId+':'+draft.payload.requestId,ASSOCIATION_EXPIRY);return draft;
  });
 }
 function workspaceReview(ref){
  if(workspaceEnabled!==true||!hex(ref))stop('request_invalid');
  const rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 101').all(PREFIX+'workspace:'+workspaceScope()+':review:'+ref+':*');
  if(rows.length>100)stop('review_invalid');
  const history=rows.map(row=>{if(row.expires!==ASSOCIATION_EXPIRY)stop('review_invalid');const r=decode(row);if(!exact(r,['v','ref','revision','decision','note','resultSha256','recordedAt'])||r.v!==1||r.ref!==ref||!integer(r.revision)||r.revision<1||!['accepted','changes_requested'].includes(r.decision)||typeof r.note!=='string'||r.note.length>2000||!hex(r.resultSha256)||!integer(r.recordedAt))stop('review_invalid');return r;}).sort((a,b)=>a.revision-b.revision);
  if(history.some((r,i)=>r.revision!==i+1))stop('review_invalid');
  return {revision:history.length,latest:history.at(-1)??null,history};
 }
 // One indexed lookup; the handler validates the original owner/result/review.
 // Progress is derived from durable work, without a second tracking ledger.
 function workspaceReviewedRef(){
  if(workspaceEnabled!==true)stop('production_admission_disabled');
  const prefix=PREFIX+'workspace:'+workspaceScope()+':review:';
  const row=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? ORDER BY nonce LIMIT 1').get(prefix+'*');
  if(!row)return null;
  const ref=row.nonce.slice(prefix.length,prefix.length+64);
  if(row.expires!==ASSOCIATION_EXPIRY||!hex(ref)||row.nonce[prefix.length+64]!==':')stop('review_invalid');
  return ref;
 }
 // Durable reviews, not a browser history page. Cache invalidates on both this
 // connection's writes and writes from another SQLite connection.
 function workspaceProgressVersion(){
  return String(db.prepare('SELECT total_changes() AS n').get().n)+':'+String(db.prepare('PRAGMA data_version').get().data_version);
 }
 // Enumerate durable owner results, never a UI history page or review backlog.
 // event_id is the primary key, so retries/read/review revisions cannot add credit.
 function workspaceCompletedRefs(){
  if(workspaceEnabled!==true)stop('production_admission_disabled');
  const rows=db.prepare("SELECT event_id AS ref FROM relay_jobs WHERE owner=? AND state='completed' ORDER BY event_id LIMIT 10001").all(reusableBinding.ownerId);
  if(rows.length>10000||rows.some(row=>!hex(row.ref)))stop('existing_record_invalid');
  return rows.map(row=>row.ref);
 }
 function workspaceReviewedRefs(){
  if(workspaceEnabled!==true)stop('production_admission_disabled');
  const prefix=PREFIX+'workspace:'+workspaceScope()+':review:';
  const rows=db.prepare('SELECT DISTINCT substr(nonce,?,64) AS ref FROM relay_nonces WHERE nonce GLOB ? ORDER BY ref LIMIT 10001').all(prefix.length+1,prefix+'*');
  if(rows.length>10000||rows.some(row=>!hex(row.ref)))stop('review_invalid');
  return rows.map(row=>row.ref);
 }
 function saveWorkspaceReview({ref,expectedRevision,decision,note,resultSha256}){
  return transaction(()=>{
   if(!integer(expectedRevision)||!['accepted','changes_requested'].includes(decision)||typeof note!=='string'||note.length>2000||!hex(resultSha256))stop('request_invalid');
   const row=get(ref);if(!row||row.owner!==reusableBinding?.ownerId||row.state!=='completed')stop('review_unavailable');
   let result;try{result=JSON.parse(row.result_json);}catch{stop('review_unavailable');}
   if(typeof result.body!=='string'||admissionHash(result.body)!==resultSha256)stop('review_unavailable');
   const review=workspaceReview(ref),next={v:1,ref,revision:expectedRevision+1,decision,note,resultSha256,recordedAt:clock()};
   // A lost review response is safe to repeat with the exact prior revision.
   if(review.revision===expectedRevision+1&&review.latest.decision===decision&&review.latest.note===note&&review.latest.resultSha256===resultSha256)return review;
   if(review.revision!==expectedRevision)stop('review_conflict');if(review.revision>=100)stop('queue_capacity');
   const key=PREFIX+'workspace:'+workspaceScope()+':review:'+ref+':'+next.revision+':'+Buffer.from(canonical(next)).toString('base64url');
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(key,ASSOCIATION_EXPIRY);return workspaceReview(ref);
  });
 }
 function workspaceGrade(ref){
  if(workspaceEnabled!==true||!hex(ref))stop('request_invalid');
  const rows=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 101').all(PREFIX+'workspace:'+workspaceScope()+':grade:'+ref+':*');
  if(rows.length>100)stop('grade_invalid');
  const history=rows.map(row=>{if(row.expires!==ASSOCIATION_EXPIRY)stop('grade_invalid');const g=decode(row);if(!exact(g,['v','ref','revision','score','note','reviewer','resultSha256','recordedAt'])||g.v!==1||g.ref!==ref||!integer(g.revision)||g.revision<1||!Number.isInteger(g.score)||g.score<1||g.score>5||typeof g.note!=='string'||g.note.length>500||!validGradeReviewer(g.reviewer)||!hex(g.resultSha256)||!integer(g.recordedAt))stop('grade_invalid');return g;}).sort((a,b)=>a.revision-b.revision);
  if(history.some((g,i)=>g.revision!==i+1))stop('grade_invalid');
  return {revision:history.length,latest:history.at(-1)??null,history};
 }
 function validGradeReviewer(r){return exact(r,['kind'])&&r.kind==='owner'||exact(r,['kind','keyId'])&&r.kind==='client'&&typeof r.keyId==='string'&&/^[A-Za-z0-9_.:-]{1,100}$/.test(r.keyId);}
 function saveWorkspaceGrade({ref,expectedRevision,score,note,resultSha256,reviewer}){
  return transaction(()=>{
   if(!integer(expectedRevision)||!Number.isInteger(score)||score<1||score>5||typeof note!=='string'||note.length>500||!hex(resultSha256)||!validGradeReviewer(reviewer))stop('request_invalid');
   const row=get(ref);if(!row||row.owner!==reusableBinding?.ownerId||row.state!=='completed')stop('grade_unavailable');
   let result;try{result=JSON.parse(row.result_json);}catch{stop('grade_unavailable');}
   if(typeof result.body!=='string'||admissionHash(result.body)!==resultSha256)stop('grade_unavailable');
   const grade=workspaceGrade(ref),next={v:1,ref,revision:expectedRevision+1,score,note,reviewer:{...reviewer},resultSha256,recordedAt:clock()};
   if(grade.history.some(g=>g.resultSha256!==resultSha256))stop('grade_unavailable');
   if(grade.revision===expectedRevision+1&&grade.latest.score===score&&grade.latest.note===note&&canonical(grade.latest.reviewer)===canonical(reviewer)&&grade.latest.resultSha256===resultSha256)return grade;
   if(grade.revision!==expectedRevision)stop('grade_conflict');if(grade.revision>=100)stop('queue_capacity');
   const key=PREFIX+'workspace:'+workspaceScope()+':grade:'+ref+':'+next.revision+':'+Buffer.from(canonical(next)).toString('base64url');
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(key,ASSOCIATION_EXPIRY);return workspaceGrade(ref);
  });
 }
 // Disposable SQLite fixture for reusable admission. This is not connected to
 // the receiver and cannot authorize production work or invoke a provider.
 function commitReusableFixture({payload,ownerId,enrollmentId,approvedInputSha256,currentAvailability}){
  if(!localTestOnly)stop('production_admission_disabled');
  return transaction(()=>{
   const p=payload,at=clock(),issued=Date.parse(p?.request?.createdAt),copy={...p};delete copy.payloadHash;
   const input=admissionHash(canonical({requestText:p?.request?.text,taskContext:p?.context}));
   const uuid=x=>typeof x==='string'&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(x);
   if(!hex(enrollmentId)||!hex(approvedInputSha256)||input!==approvedInputSha256||!exact(p,['v','eventId','ownerId','taskId','requestId','grantId','assistantId','grantExpiresAt','payloadHash','request','context'])||p.v!==1||p.ownerId!==ownerId||typeof p.taskId!=='string'||!p.taskId||p.taskId.length>200||!uuid(p.requestId)||!uuid(p.grantId)||p.assistantId!=='groq:openai/gpt-oss-20b'||!hex(p.eventId)||admissionHash(canonical([ownerId,p.taskId,p.requestId]))!==p.eventId||admissionHash(canonical(copy))!==p.payloadHash||!integer(issued)||new Date(issued).toISOString()!==p.request?.createdAt||issued>at||!integer(p.grantExpiresAt)||p.grantExpiresAt-issued<1000||p.grantExpiresAt-issued>3600000||!exact(p.request,['text','createdAt','answerTo'])||typeof p.request.text!=='string'||!p.request.text||p.request.text.length>4000||p.request.answerTo!==null||!exact(p.context,['title','nextAction','latestFinding']))stop('approval_invalid');
   const association=PREFIX+'enrollment:'+enrollmentId+':'+p.eventId,approval=PREFIX+'reusable-fixture:'+p.eventId+':'+admissionHash(canonical(p));
   const old=get(p.eventId);
   if(old){if(old.payload_json!==canonical(p)||!db.prepare('SELECT 1 FROM relay_nonces WHERE nonce=? AND expires=?').get(association,ASSOCIATION_EXPIRY)||!db.prepare('SELECT 1 FROM relay_nonces WHERE nonce=? AND expires=?').get(approval,ASSOCIATION_EXPIRY))stop('existing_record_invalid');return {duplicate:true,ref:p.eventId,state:old.state};}
   if(p.grantExpiresAt<=at)stop('approval_expired');
   if(!availability(currentAvailability())||hasEnrollmentUncertainty(enrollmentId))stop('admission_blocked');
   if(db.prepare('SELECT 1 FROM relay_revocations WHERE owner=? AND task=? AND grant_id=?').get(ownerId,p.taskId,p.grantId)||grantSeenElsewhere(p.grantId,p.eventId))stop('scope_revoked');
   if(db.prepare('SELECT COUNT(*) AS n FROM relay_jobs').get().n>=10000)stop('queue_capacity');
   db.prepare("INSERT INTO relay_jobs(event_id,owner,task,message_id,grant_id,grant_expires,payload_hash,payload_json,state,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,'queued',?,?)").run(p.eventId,p.ownerId,p.taskId,p.requestId,p.grantId,p.grantExpiresAt,p.payloadHash,canonical(p),at,at);
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(association,ASSOCIATION_EXPIRY);
   db.prepare('INSERT INTO relay_nonces VALUES(?,?)').run(approval,ASSOCIATION_EXPIRY);
   return {duplicate:false,ref:p.eventId,state:'queued'};
  });
 }
 function legacyAdmissionReady(enrollmentId){
  // Historical jobs have no enrollment column. Never infer an association from
  // age, state, the current catalogue, or the absence of an active cost latch.
  // This read-only inventory is separate from reloadable admission authority.
  try{
   if(!hex(enrollmentId))return false;
   const associations=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 10001').all(PREFIX+'enrollment:*');
   const associated=new Set();
   if(associations.length>10000)return false;
   for(const a of associations){const match=/^picard-admission:v1:enrollment:([a-f0-9]{64}):([a-f0-9]{64})$/.exec(a.nonce);if(!match||a.expires!==ASSOCIATION_EXPIRY||associated.has(match[2])||!get(match[2]))return false;associated.add(match[2]);}
   const jobs=db.prepare('SELECT event_id FROM relay_jobs LIMIT 10001').all();if(jobs.length>10000)return false;
   const legacy=jobs.filter(row=>!associated.has(row.event_id));if(legacy.length>64)return false;
   // Disposable fixtures may start empty; production always needs an explicit
   // root-controlled, hash-pinned inventory, including an empty one.
   if(localTestOnly&&!loadLegacyBaseline&&!readLegacyMarkers)return legacy.length===0;
   if(typeof loadLegacyBaseline!=='function'||typeof readLegacyMarkers!=='function')return false;
   const baseline=loadLegacyBaseline();
   if(baseline&&typeof baseline.then==='function'){void Promise.resolve(baseline).catch(()=>{});return false;}
   if(!exact(baseline,['v','kind','enrollmentId','ownerId','taskId','assistantId','observedAt','rows'])||baseline.v!==1||baseline.kind!=='PICARD_LEGACY_BASELINE_V1'||enrollmentId!==(reusableBinding?.enrollmentId??legacyBinding?.enrollmentId)||!legacyBinding||['ownerId','taskId','assistantId','enrollmentId'].some(key=>baseline[key]!==legacyBinding[key])||!integer(baseline.observedAt)||baseline.observedAt>clock()||!Array.isArray(baseline.rows)||baseline.rows.length!==legacy.length)return false;
   const ids=new Set(legacy.map(row=>row.event_id)),markers=new Map();
   for(const entry of baseline.rows){
    if(!exact(entry,['eventId','grantId','state','rowSha256','markerName','markerSha256','acknowledgement'])||!hex(entry.eventId)||!ids.delete(entry.eventId)||typeof entry.grantId!=='string'||!entry.grantId||entry.grantId.length>200||!['completed','uncertain'].includes(entry.state)||!hex(entry.rowSha256)||!legacyMarkerName(entry.markerName)||!hex(entry.markerSha256)||markers.has(entry.markerName))return false;
    const row=get(entry.eventId);if(row.grant_id!==entry.grantId||row.state!==entry.state||admissionHash(canonical(row))!==entry.rowSha256)return false;
    if(entry.state==='completed'){if(entry.acknowledgement!==null)return false;}
    else{
     const ack=entry.acknowledgement;
     // These are references to separately reviewed evidence, not a runtime
     // claim that an approval string proves consent or resolves the outcome.
     if(!exact(ack,['eventId','grantId','approvalRef','receiptSha256'])||ack.eventId!==entry.eventId||ack.grantId!==entry.grantId||typeof ack.approvalRef!=='string'||!/^[\x20-\x7e]{1,300}$/.test(ack.approvalRef)||!hex(ack.receiptSha256))return false;
    }
    markers.set(entry.markerName,entry.markerSha256);
   }
   const observed=readLegacyMarkers([...markers.keys()].sort());
   if(observed&&typeof observed.then==='function'){void Promise.resolve(observed).catch(()=>{});return false;}
   if(!Array.isArray(observed)||observed.length!==markers.size)return false;
   for(const item of observed){if(!exact(item,['name','sha256'])||!markers.has(item.name)||markers.get(item.name)!==item.sha256)return false;markers.delete(item.name);}
   return ids.size===0&&markers.size===0;
  }catch{return false;}
 }
 function hasEnrollmentUncertainty(enrollmentId,{excludeInvokingEventId=null}={}){
  if(!hex(enrollmentId)||excludeInvokingEventId!==null&&!hex(excludeInvokingEventId))stop('admission_scope_invalid');
  if(!legacyAdmissionReady(enrollmentId))return true;
  const prefix=PREFIX+'enrollment:';
  const rows=db.prepare("SELECT n.nonce,n.expires,j.event_id,j.owner,j.task,j.state,(j.response_id IS NOT NULL AND j.result_json IS NOT NULL) AS saved FROM relay_nonces n LEFT JOIN relay_jobs j ON j.event_id=substr(n.nonce,?) WHERE n.nonce GLOB ? LIMIT 10001").all(prefix.length+66,prefix+'*');
  if(rows.length>10000)return true;
  return rows.some(row=>{
   if(row.expires!==ASSOCIATION_EXPIRY||!hex(row.event_id)||!new RegExp('^'+prefix+'[a-f0-9]{64}:'+row.event_id+'$').test(row.nonce)||!['queued','claimed','invoking','completed','failed','blocked','cancelled','uncertain'].includes(row.state))return true;
   const owner=reusableBinding?.ownerId??legacyBinding?.ownerId;
   if(owner&&row.owner!==owner)return false;
   if(reusableBoardEnabled!==true&&legacyBinding?.taskId&&row.task!==legacyBinding.taskId)return false;
   if(row.state==='uncertain')return true;
   // A restarted process cannot treat another pending invocation as fresh work.
   // Only answer() may exclude its own exact currently leased invocation.
   return row.state==='invoking'&&!row.saved&&row.event_id!==excludeInvokingEventId;
  });
 }
 // A per-grant reservation may be isolated only when its durable owner/job and
 // original enrollment association remain verifiable. Unknown evidence stops use.
 function pendingGrantAssociated(grantId,enrollmentId,readRetiredConsumed=null){
  try{
   if(!hex(enrollmentId))return false;
   const rows=db.prepare('SELECT * FROM relay_jobs WHERE grant_id=? LIMIT 2').all(grantId);
   if(rows.length!==1)return false;const row=rows[0],owner=reusableBinding?.ownerId??legacyBinding?.ownerId;
   if(!owner||row.owner!==owner)return false;
   const saved=readHistoricalWork(row.event_id);
   if(row.state==='blocked'){
    const {code,diagnostic}=decodeInvocationError(row.last_error);
    if(!saved||saved.approval.enrollmentId!==enrollmentId||enrollmentId===reusableBinding?.enrollmentId||typeof readRetiredConsumed!=='function'
     ||code!=='groq_request_rejected'||diagnostic?.phase!=='http'||diagnostic.code!=='http_rejected'||diagnostic.httpStatus!==401
     ||!integer(row.attempt)||row.attempt<1||row.response_id!==null||row.result_json!==null||row.claimed_by!==null||row.claimed_until!==null)return false;
    const marker=readRetiredConsumed(),startedAt=Date.parse(marker?.startedAt);
    return exact(marker,['v','provider','model','owner','task','requestId','invocationId','startedAt','state'])
     &&marker.v===1&&marker.provider==='groq'&&marker.model==='openai/gpt-oss-20b'&&marker.owner===row.owner&&marker.task===row.task
     &&marker.requestId===row.event_id&&marker.invocationId===row.event_id&&marker.state==='consumed-before-io'
     &&integer(startedAt)&&startedAt>=row.created_at&&startedAt<=row.updated_at&&new Date(startedAt).toISOString()===marker.startedAt;
   }
   if(!['invoking','uncertain','failed'].includes(row.state))return false;
   if(saved)return saved.approval.enrollmentId===enrollmentId;
   if(row.task!==legacyBinding?.taskId)return false;
   const associations=db.prepare('SELECT nonce,expires FROM relay_nonces WHERE nonce GLOB ? LIMIT 2').all(PREFIX+'enrollment:*:'+row.event_id);
   return associations.length===1&&associations[0].nonce===PREFIX+'enrollment:'+enrollmentId+':'+row.event_id&&associations[0].expires===ASSOCIATION_EXPIRY&&hex(row.event_id);
  }catch{return false;}
 }
 function reconcileEligible(ids){
  if(!Array.isArray(ids)||ids.length>8||ids.some(id=>!hex(id)))stop('admission_scope_invalid');
  return transaction(()=>{const at=clock();for(const id of ids){const row=get(id);if(!row)continue;
   if(row.state==='invoking'&&row.claimed_until<=at&&!row.result_json){const {diagnostic}=decodeInvocationError(row.last_error);db.prepare("UPDATE relay_jobs SET state='uncertain',last_error=?,updated_at=? WHERE event_id=?").run(diagnostic?encodeInvocationError('invocation_outcome_uncertain',diagnostic):'invocation_outcome_uncertain',at,id);}
   else if(['queued','claimed','invoking'].includes(row.state)&&row.grant_expires<=at)db.prepare("UPDATE relay_jobs SET state='blocked',last_error='scope_expired',updated_at=? WHERE event_id=?").run(at,id);
  }});
 }
 function claimEligible({ids,workerId,claimTtlMs}){
  if(!Array.isArray(ids)||ids.length>8||ids.some(id=>!hex(id))||typeof workerId!=='string'||!workerId||!Number.isSafeInteger(claimTtlMs)||claimTtlMs<1000||claimTtlMs>900000)stop('admission_scope_invalid');
  return transaction(()=>{const at=clock(),rows=ids.map(get).filter(Boolean).filter(r=>r.state==='queued'||r.state==='claimed'&&r.claimed_until<=at||r.state==='invoking'&&r.claimed_until<=at&&r.result_json).sort((a,b)=>a.created_at-b.created_at||a.event_id.localeCompare(b.event_id));
   const row=rows[0];if(!row)return null;
   if(row.grant_expires<=at||db.prepare('SELECT 1 FROM relay_revocations WHERE owner=? AND task=? AND grant_id=?').get(row.owner,row.task,row.grant_id)){db.prepare("UPDATE relay_jobs SET state='cancelled',last_error='scope_revoked',updated_at=? WHERE event_id=?").run(at,row.event_id);return null;}
   const changed=db.prepare("UPDATE relay_jobs SET state='claimed',attempt=attempt+1,claimed_by=?,claimed_until=?,updated_at=? WHERE event_id=? AND state=?").run(workerId,Math.min(at+claimTtlMs,row.grant_expires),at,row.event_id,row.state);
   if(changed.changes!==1)return null;const claimed=get(row.event_id);return {...claimed,request_id:claimed.event_id};
  });
 }
 return Object.freeze({localTestOnly,mayInvoke:false,get,recordAttempt,issue,inspect,commit,commitSignedBridge,commitReusableBoard,getReusableBoard,getWorkspaceWork,readHistoricalWork,commitWorkspace,publicTestState,publicTestBatchSpec,activatePublicTest,disablePublicTest,getPublicTestWork,publicTestReceipt,publicTestActive,publicTestUncertain,commitPublicTest,createWorkspaceClient,listWorkspaceClients,workspaceClient,authenticateWorkspaceClient,revokeWorkspaceClient,saveWorkspaceDraft,getWorkspaceDraft,getWorkspaceDraftByRef,workspaceReview,workspaceReviewedRef,workspaceReviewedRefs,workspaceCompletedRefs,workspaceProgressVersion,saveWorkspaceReview,workspaceGrade,saveWorkspaceGrade,listReusableBoard,commitReusableFixture,relay,isApproved,grantSeenElsewhere,legacyAdmissionReady,hasEnrollmentUncertainty,pendingGrantAssociated,reconcileEligible,claimEligible,
  resumePublicTest,publicTestReady,publicTestCanRefill,
  badgeInterestState,saveBadgeInterest,
  close(){db.close();if(!relayStore)relay.close();},
 });
}
