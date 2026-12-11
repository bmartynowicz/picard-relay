import {groqHttpsFetch} from './https-fetch.mjs';
import {readFileSync,lstatSync} from 'node:fs';
import {AdapterBlockedError,createRealAssistantAdapter} from './adapters.mjs';
import {GROQ_ID,GROQ_MODEL} from './groq-adapter.mjs';
import {CLOUDFLARE_ASSISTANT_ID,CLOUDFLARE_MODEL,OPENAI_ASSISTANT_ID,OPENAI_MODEL} from './admission-enrollment.mjs';
import {createGroqOnceAdapter} from './groq-once-adapter.mjs';

// Admission around the existing externally attested Free pilot, not a billing
// API or a grant. This policy cannot replenish the durable one-use marker.
export const FREE_ONLY_ROUTING_POLICY=Object.freeze({
 id:'free-only-one-shot-v1',provider:'groq',model:GROQ_MODEL,
 maxCalls:1,maxInputBytes:12000,maxResponseBytes:131072,
 maxCompletionTokens:4096,defaultCompletionTokens:512,timeoutMs:30000,retries:0,fallbacks:0,
 productionTaskExecution:false,
});
export const CLOUDFLARE_ROUTING_POLICY=Object.freeze({...FREE_ONLY_ROUTING_POLICY,provider:'cloudflare',model:CLOUDFLARE_MODEL});
export const OPENAI_ROUTING_POLICY=Object.freeze({...FREE_ONLY_ROUTING_POLICY,id:'openai-credit-pilot-v1',provider:'openai',model:OPENAI_MODEL});
const denied=()=>new AdapterBlockedError('groq_free_scope_unavailable','groq_free_scope_unavailable');
export function createFreeOnlyRoutingAdapter(adapter){
 const cloudflare=adapter?.kind==='cloudflare-durable-one-shot'&&adapter.assistantId===CLOUDFLARE_ASSISTANT_ID;
 const openai=adapter?.kind==='openai-durable-one-shot'&&adapter.assistantId===OPENAI_ASSISTANT_ID;
 const supported=openai||cloudflare||adapter?.kind==='groq-durable-one-shot'&&adapter.assistantId===GROQ_ID;
 let attempted=false;
 const ready=()=>supported&&!attempted&&adapter.ready===true;
 return Object.freeze({
  kind:openai?'openai-credit-one-shot':cloudflare?'cloudflare-free-only-one-shot':'groq-free-only-one-shot',
  assistantId:openai?OPENAI_ASSISTANT_ID:cloudflare?CLOUDFLARE_ASSISTANT_ID:GROQ_ID,
  routingPolicy:openai?OPENAI_ROUTING_POLICY:cloudflare?CLOUDFLARE_ROUTING_POLICY:FREE_ONLY_ROUTING_POLICY,
  get ready(){return ready();},
  // Stored results remain recoverable when the allowance is spent or expired.
  get canServeResults(){return supported&&adapter.canServeResults===true;},
  acceptsWorkScope(payload){return supported&&adapter.acceptsWorkScope(payload)===true;},
  async finalizeIncomplete(input){if(!supported||typeof adapter.finalizeIncomplete!=='function')throw denied();return adapter.finalizeIncomplete(input);},
  async answer(input){
   if(!ready())throw denied();
   // Reserve synchronously before awaiting the sole adapter. Rejections,
   // quota/payment errors and ambiguous outcomes never restore capacity.
   attempted=true;
   return adapter.answer(input);
  },
 });
}
function privateFile(path){const s=lstatSync(path);if(!s.isFile()||s.isSymbolicLink()||(s.mode&0o077)!==0||s.size>16384)throw Error('groq_private_config_invalid');return readFileSync(path,'utf8');}
export function createSelectedAssistantAdapter(e=process.env){
 if(e.BRIDGE_PROVIDER!=='groq')return createRealAssistantAdapter();
 // The ephemeral adapter remains an offline library fixture, never a
 // production alternative to the durable one-use pilot.
 if(e.GROQ_ENABLED!=='true'||e.BRIDGE_ASSISTANT_ID!==GROQ_ID||e.GROQ_ONE_SHOT!=='true')return createFreeOnlyRoutingAdapter();
 // Key and nonsecret gate are separate private files provisioned only after explicit authorization.
 const apiKey=privateFile(e.GROQ_API_KEY_FILE).trim(),gate=JSON.parse(privateFile(e.GROQ_FREE_GATE_FILE));
 if(gate.owner!==e.BRIDGE_OWNER_ID||gate.task!==e.BRIDGE_ALLOWED_TASK_ID)throw Error('groq_scope_config_mismatch');
 return createFreeOnlyRoutingAdapter(createGroqOnceAdapter({enabled:true,apiKey,gate,markerPath:e.GROQ_ONCE_MARKER_FILE??'',fetchImpl:groqHttpsFetch}));
}
