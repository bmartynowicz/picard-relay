// Bounded Groq candidate. No SDK retries, fallback, tools, or identity substitution.
import {createHash} from 'node:crypto';
import {canonical} from './protocol.mjs';
import {CLOUDFLARE_ASSISTANT_ID,CLOUDFLARE_INSTRUCTIONS,CLOUDFLARE_MODEL,OPENAI_ASSISTANT_ID,OPENAI_MODEL,OPENAI_RESPONSES_ENDPOINT,groqReviewProfile,openaiCreditEvidenceCurrent,validCloudflareEnrollment,validCostEnrollmentMetadata,validOpenaiEnrollment} from './admission-enrollment.mjs';
import {readSmallJson} from './https-fetch.mjs';
import {AdapterBlockedError,InvocationIncompleteError,TransportObservationError,sanitizeInvocationDiagnostic,withInvocationDiagnostic,invocationDiagnostic,sanitizeProviderUsage} from './adapters.mjs';
export const GROQ_MODEL='openai/gpt-oss-20b';
export const GROQ_ID='groq:openai/gpt-oss-20b';
const block=code=>new AdapterBlockedError(code,code);
const uncertain=()=>Object.assign(new Error('groq_outcome_uncertain'),{code:'groq_outcome_uncertain'});
export function inputDigest(input){return createHash('sha256').update(canonical({requestText:input.requestText,taskContext:input.context?.taskContext??null})).digest('hex');}
const timestamp=x=>Number.isSafeInteger(x)&&x>=0;
export function costEnrollmentDigest(enrollment){return createHash('sha256').update(canonical(enrollment)).digest('hex');}
// v3 retains the original observation; request creation never refreshes it.
// The private enrollment binds configuration, not a current billing assertion.
export function retainedCostScopeConfigured(gate,apiKey,{model=GROQ_MODEL,alternateModelsEnabled=false,cloudflare=null}={}){
 try{
  const e=gate?.costEnrollment;
  const validEnrollment=gate?.provider==='openai'?validOpenaiEnrollment(e):
   cloudflare?validCloudflareEnrollment(e)&&e.accountId===cloudflare.accountId:validCostEnrollmentMetadata(e,{alternateModelsEnabled});
  return gate?.v===3&&validEnrollment&&e.model===model&&e.owner===gate.owner&&typeof apiKey==='string'&&e.keySha256===createHash('sha256').update(apiKey).digest('hex')&&timestamp(gate.requestIssuedAt)&&timestamp(gate.requestExpiresAt)&&e.enrolledAt<=gate.requestIssuedAt&&gate.requestExpiresAt>gate.requestIssuedAt&&gate.requestExpiresAt-gate.requestIssuedAt<=3600000&&/^[a-f0-9]{64}$/.test(gate.enrollmentId??'')&&gate.enrollmentId===costEnrollmentDigest(e);
 }catch{return false;}
}

const OPENAI_CREDIT_ERRORS=new Set([
 'credit_balance_exhausted','organization_spend_limit_exceeded','project_spend_limit_exceeded',
 'api_key_spend_limit_exceeded','organization_usage_limit_exceeded','insufficient_quota',
]);

// The signed runtime already packages this provider module. Responses use a
// separate wire contract while sharing the existing durable dispatch boundary.
export function createOpenaiAdapter({apiKey,gate,fetchImpl,now,timeoutMs,hasBudget}){
 const e=gate.costEnrollment;
 let consumed=false;
 const authorized=at=>gate.provider==='openai'&&gate.model===OPENAI_MODEL
  &&retainedCostScopeConfigured(gate,apiKey,{model:OPENAI_MODEL})&&openaiCreditEvidenceCurrent(e,at,timeoutMs)
  &&at>=gate.requestIssuedAt&&at<gate.requestExpiresAt;
 return {assistantId:OPENAI_ASSISTANT_ID,get ready(){return !consumed&&authorized(now());},
  async answer(input){
   if(consumed||!authorized(now())||!hasBudget())throw block('openai_credit_unavailable');
   if(input.signal?.aborted)throw block('groq_cancelled_before_send');
   if(['owner','task','requestId'].some(key=>input[key]!==gate[key])||input.invocationId!==gate.requestId
     ||inputDigest(input)!==gate.inputSha256)throw block('groq_scope_mismatch');
   const maxOutputTokens=gate.maxCompletionTokens??512;
   const text=JSON.stringify({request:input.requestText,context:input.context?.taskContext??null});
   if(Buffer.byteLength(text)>12000)throw block('groq_input_too_large');
   const instructions=CLOUDFLARE_INSTRUCTIONS[maxOutputTokens===4096?'full':'short'];
   const deadline=AbortSignal.timeout(timeoutMs),signal=AbortSignal.any([deadline,...(input.signal?[input.signal]:[])]);
   consumed=true;
   await input.onDiagnostic?.({phase:'network',code:'transport_call_pending'});
   // Do not send if the verified credit window elapsed while persisting diagnostics.
   if(!authorized(now())||!hasBudget())throw block('openai_credit_unavailable');
   if(signal.aborted)throw block('groq_cancelled_before_send');
   const response=await fetchImpl(OPENAI_RESPONSES_ENDPOINT,{
    method:'POST',redirect:'error',signal,
    headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json',
     'OpenAI-Organization':e.organizationId,'OpenAI-Project':e.projectId},
    body:JSON.stringify({model:OPENAI_MODEL,input:text,instructions,max_output_tokens:maxOutputTokens,
     reasoning:{effort:'minimal'},service_tier:'default',store:false,stream:false,tools:[]}),
   });
   await input.onDiagnostic?.({phase:'http',code:'response_headers',httpStatus:response.status});
   if(response.status===429){
    const detail=await readSmallJson(response,16384);
    if(OPENAI_CREDIT_ERRORS.has(detail?.error?.code)||detail?.error?.type==='insufficient_quota')throw block('openai_credit_unavailable');
    if(['rate_limit_exceeded','slow_down'].includes(detail?.error?.code))throw block('openai_rate_limited');
    throw uncertain();
   }
   if(response.status===402){await response.body?.cancel();throw block('openai_credit_unavailable');}
   if([400,401,403,404,413,422].includes(response.status)){await response.body?.cancel();throw block('groq_request_rejected');}
   if(response.status!==200){await response.body?.cancel();throw uncertain();}
   await input.onDiagnostic?.({phase:'body',code:'body_read_started'});
   const data=await readSmallJson(response,131072);
   if(signal.aborted||data?.object!=='response'||data.model!==OPENAI_MODEL||!Array.isArray(data.output)
     ||data.service_tier!=null&&data.service_tier!=='default')throw uncertain();
   const providerUsage=sanitizeProviderUsage({v:1,provider:'openai',model:data.model,requestId:response.requestId,
    inputTokens:data.usage?.input_tokens,outputTokens:data.usage?.output_tokens,totalTokens:data.usage?.total_tokens});
   // Conservative bound for the 12,000-byte input plus instructions and API framing.
   // The pinned Standard rate supports the $0.025 per-request reservation.
   if(!providerUsage||providerUsage.inputTokens>20000||providerUsage.outputTokens>maxOutputTokens)throw uncertain();
   if(data.status==='incomplete'&&data.incomplete_details?.reason==='max_output_tokens'){
    throw withInvocationDiagnostic(new InvocationIncompleteError(),{
     phase:'finish_reason',code:'finish_reason_rejected',httpStatus:200,finishReason:'length',
    });
   }
   const messages=data.output.filter(item=>item?.type==='message');
   const message=messages[0];
   if(data.status!=='completed'||data.output.some(item=>!['reasoning','message'].includes(item?.type))
     ||messages.length!==1||message.role!=='assistant'||message.status!=='completed'
     ||!Array.isArray(message.content)||message.content.some(item=>item?.type!=='output_text'||typeof item.text!=='string'))throw uncertain();
   const answer=message.content.map(item=>item.text).join('\n').trim();
   if(!answer||answer.length>15850)throw uncertain();
   await input.onDiagnostic?.({phase:'validation',code:'response_validated'});
   return {kind:'answer',outcomeKind:'information',body:`[OpenAI / ${OPENAI_MODEL}]\n${answer}`,
    providerUsage,statusChange:null,eventId:`resp:${input.requestId}`,owner:input.owner,task:input.task,
    requestId:input.requestId,attempt:input.attempt};
  },
 };
}
export function createGroqAdapter({enabled=false,apiKey='',gate=null,fetchImpl=globalThis.fetch,now=Date.now,timeoutMs=30000,model=GROQ_MODEL,alternateModelsEnabled=false,cloudflare=null}={}){
 try{gate=JSON.parse(JSON.stringify(gate));}catch{gate=null;}
 const provider=cloudflare?'cloudflare':'groq';
 const profile=cloudflare?{model:CLOUDFLARE_MODEL,endpoint:cloudflare.endpoint,instructions:CLOUDFLARE_INSTRUCTIONS,parameters:{reasoning_effort:'low'}}:groqReviewProfile(model,{alternateModelsEnabled});
 const assistantId=profile?provider+':'+profile.model:GROQ_ID;
 let consumed=false;
 const valid=()=>enabled===true&&typeof apiKey==='string'&&apiKey.length>0&&!/[\r\n]/.test(apiKey)&&profile!==null&&gate?.provider===provider&&gate.model===model&&(cloudflare?assistantId===CLOUDFLARE_ASSISTANT_ID&&model===CLOUDFLARE_MODEL&&gate.v===3:model===GROQ_MODEL||gate.v===3&&gate.costEnrollment?.v===2)&&gate.harmlessTestOnly===true&&gate.maxCalls===1&&(gate.maxCompletionTokens===undefined||gate.v===3&&gate.maxCompletionTokens===4096)&&(gate.v===3?retainedCostScopeConfigured(gate,apiKey,{model,alternateModelsEnabled,cloudflare})&&gate.requestIssuedAt<=now()&&gate.requestExpiresAt>now():gate.accountPlan==='Free'&&gate.noPaidFallback===true&&typeof gate.evidenceRef==='string'&&gate.evidenceRef.length>0&&Number.isFinite(gate.verifiedAt)&&Number.isFinite(gate.validUntil)&&gate.verifiedAt<=now()&&gate.validUntil>now()&&gate.validUntil-gate.verifiedAt<=3600000)&&['owner','task','requestId'].every(k=>typeof gate[k]==='string'&&gate[k].length>0)&&/^[a-f0-9]{64}$/.test(gate.inputSha256)&&Number.isSafeInteger(timeoutMs)&&timeoutMs>=1&&timeoutMs<=30000;
 return {kind:'groq-explicit-harmless-test',assistantId,get ready(){return valid()&&!consumed;},async answer(input){
  let diagnostic=sanitizeInvocationDiagnostic(null);const ownErrors=new WeakSet();
  const failure=(code,phase,detail)=>{const e=withInvocationDiagnostic(code==='groq_outcome_uncertain'?uncertain():code==='groq_output_incomplete'?new InvocationIncompleteError():block(code),{...diagnostic,phase,code:detail});ownErrors.add(e);return e;};
  const observe=async value=>{diagnostic=sanitizeInvocationDiagnostic({...diagnostic,...value});try{await input.onDiagnostic?.(diagnostic);}catch{throw failure('groq_outcome_uncertain','unknown','diagnostic_persistence_failed');}};
  if(!valid()||consumed)throw failure('groq_free_scope_unavailable','pre_send','scope_unavailable');
  if(['owner','task','requestId'].some(k=>input[k]!==gate[k])||input.invocationId!==input.requestId||inputDigest(input)!==gate.inputSha256||!Number.isSafeInteger(input.attempt)||input.attempt<1)throw failure('groq_scope_mismatch','pre_send','scope_mismatch');
  if(input.signal?.aborted)throw failure('groq_cancelled_before_send','pre_send','cancelled_before_send');
  const text=JSON.stringify({request:input.requestText,context:input.context?.taskContext??null});
  if(Buffer.byteLength(text)>12000)throw failure('groq_input_too_large','pre_send','input_too_large');
  const instruction=profile.instructions[gate.maxCompletionTokens===4096?'full':'short'];
  const completionTokens=gate.maxCompletionTokens??512;
  if(cloudflare&&!cloudflare.quota.reserve(Buffer.byteLength(text)+Buffer.byteLength(instruction),completionTokens)){
   throw failure('cloudflare_quota_unavailable','pre_send','scope_unavailable');
  }
  // Burn this adapter's allowance before I/O. Durable relay ledger prevents replay across restarts.
  consumed=true;
  const deadline=AbortSignal.timeout(timeoutMs),signal=AbortSignal.any([deadline,...(input.signal?[input.signal]:[])]);
  try{
   // Pending means this local call boundary was reached, not that bytes were
   // sent or a provider accepted, executed or billed the request.
   await observe({phase:'network',code:'transport_call_pending'});
   const r=await fetchImpl(profile.endpoint,{method:'POST',redirect:'error',signal,headers:{'Content-Type':'application/json',Authorization:`Bearer ${apiKey}`},body:JSON.stringify({model,messages:[{role:'system',content:instruction},{role:'user',content:text}],...(cloudflare?{max_tokens:completionTokens}:{max_completion_tokens:completionTokens,n:1,tool_choice:'none'}),...profile.parameters,stream:false})});
   await observe({phase:'http',code:'response_headers',httpStatus:r?.status});
   if(diagnostic.httpStatus===null||typeof r?.ok!=='boolean'||r.ok!==(r.status>=200&&r.status<300))throw failure('groq_outcome_uncertain','validation','invalid_response');
   if(!r.ok){await observe({phase:'http',code:'http_rejected'});await r.body?.cancel();if([400,401,402,403,404,413,422,429].includes(r.status))throw failure(r.status===429?(cloudflare?(r.quotaExhausted?'cloudflare_quota_exhausted':'cloudflare_rate_limited'):'groq_quota_exhausted'):r.status===402?'groq_payment_required':'groq_request_rejected','http','http_rejected');throw failure('groq_outcome_uncertain','http','http_rejected');}
   await observe({phase:'body',code:'body_read_started'});
   const reader=r.body?.getReader();if(!reader)throw failure('groq_outcome_uncertain','body','body_missing');let size=0,chunks=[];
   while(true){const {value,done}=await reader.read();if(done)break;size+=value.length;if(size>131072){try{await reader.cancel();}catch{}throw failure('groq_outcome_uncertain','body','body_too_large');}chunks.push(Buffer.from(value));}
   let data;try{data=JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw failure('groq_outcome_uncertain','parse','json_parse_failed');}
   const choice=data?.choices?.[0];diagnostic=sanitizeInvocationDiagnostic({...diagnostic,finishReason:choice?.finish_reason});
   const providerUsage=sanitizeProviderUsage({v:1,provider,model:cloudflare&&data?.model==='openai/gpt-oss-120b'?model:data?.model,inputTokens:data?.usage?.prompt_tokens,outputTokens:data?.usage?.completion_tokens,totalTokens:data?.usage?.total_tokens});
   if(signal.aborted)throw failure('groq_outcome_uncertain',input.signal?.aborted?'cancel':'timeout',input.signal?.aborted?'cancelled_after_start':'deadline_exceeded');
   if(!data||(data.model!==model&&!(cloudflare&&data.model==='openai/gpt-oss-120b'))||typeof data.id!=='string'||!data.id||data.choices?.length!==1)throw failure('groq_outcome_uncertain','validation','invalid_response');
   // Malformed envelopes, tools, non-200 responses and aborted calls remain
   // uncertain. Never return or persist the partial provider content.
   const message=choice?.message;
   const inertMessage=message&&message.role==='assistant'&&(typeof message.content==='string'&&(gate.maxCompletionTokens===4096||message.content.length<=3700)||message.content===null)&&(message.tool_calls==null||Array.isArray(message.tool_calls)&&message.tool_calls.length===0)&&message.function_call==null;
   if(choice?.finish_reason==='length'&&diagnostic.httpStatus===200&&inertMessage&&gate.maxCompletionTokens===4096&&typeof message.content==='string'&&message.content.trim()){
    let partial=message.content.trim().slice(0,15850);if(/[\uD800-\uDBFF]$/.test(partial))partial=partial.slice(0,-1);
    await observe({phase:'validation',code:'response_validated'});
    return {kind:'answer',outcomeKind:'information',body:`[${cloudflare?'Cloudflare Workers AI':'Groq'} / ${model}]\n[Incomplete response: the output limit was reached. This is a partial answer.]\n${partial}`,providerUsage,statusChange:null,eventId:`resp:${input.requestId}`,owner:input.owner,task:input.task,requestId:input.requestId,attempt:input.attempt};
   }
   if(choice?.finish_reason==='length'&&diagnostic.httpStatus===200&&inertMessage)throw failure('groq_output_incomplete','finish_reason','finish_reason_rejected');
   if(choice?.finish_reason!=='stop')throw failure('groq_outcome_uncertain','finish_reason','finish_reason_rejected');
   if(choice.message?.role!=='assistant'||choice.message.tool_calls?.length||choice.message.function_call||typeof choice.message?.content!=='string'||!choice.message.content.trim()||choice.message.content.length>(gate.maxCompletionTokens===4096?15900:3700))throw failure('groq_outcome_uncertain','validation','invalid_response');
   await observe({phase:'validation',code:'response_validated'});
   return {kind:'answer',outcomeKind:'information',body:`[${cloudflare?'Cloudflare Workers AI':'Groq'} / ${model}]\n${choice.message.content.trim()}`,providerUsage,statusChange:null,eventId:`resp:${input.requestId}`,owner:input.owner,task:input.task,requestId:input.requestId,attempt:input.attempt};
  }catch(e){
   if(ownErrors.has(e))throw e;
   if(input.signal?.aborted)throw failure('groq_outcome_uncertain','cancel','cancelled_after_start');
   if(deadline.aborted)throw failure('groq_outcome_uncertain','timeout','deadline_exceeded');
   if(e instanceof TransportObservationError){diagnostic=sanitizeInvocationDiagnostic(invocationDiagnostic(e));throw failure('groq_outcome_uncertain',diagnostic.phase,diagnostic.code);}
   throw failure('groq_outcome_uncertain',diagnostic.phase==='body'?'body':diagnostic.phase==='http'?'http':'network',diagnostic.phase==='body'?'body_read_failed':diagnostic.phase==='http'?'http_rejected':'network_failed');
  }
 }};
}
