// Native TLS transport for --jitless; never uses Undici/WebAssembly or retries.
import https from 'node:https';
import http from 'node:http';
import {Readable} from 'node:stream';
import {TransportObservationError} from './adapters.mjs';
import {OPENAI_RESPONSES_ENDPOINT,validCloudflareAccountId} from './admission-enrollment.mjs';
const ENDPOINT='https://api.groq.com/openai/v1/chat/completions';
function requestOnce(url,options,transport,fixtureCa,maxBodyBytes=20000){
 return new Promise((resolve,reject)=>{
  if(options?.method!=='POST'||options.redirect!=='error'||typeof options.body!=='string'||Buffer.byteLength(options.body)>maxBodyBytes){reject(new TransportObservationError('transport_scope_rejected'));return;}
  const signal=AbortSignal.any([AbortSignal.timeout(30000),...(options.signal?[options.signal]:[])]);
  if(signal.aborted){reject(new Error('transport_aborted'));return;}
  const req=transport.request(url,{method:'POST',headers:options.headers,signal,agent:false,rejectUnauthorized:true,...(fixtureCa?{ca:fixtureCa}:{}),maxHeaderSize:16384},res=>{
   if(res.statusCode>=300&&res.statusCode<400){res.destroy();reject(new TransportObservationError('transport_redirect_rejected',res.statusCode));return;}
   // Readable.toWeb provides getReader()/cancel(); no Response or native fetch needed.
   resolve({ok:res.statusCode>=200&&res.statusCode<300,status:res.statusCode,body:Readable.toWeb(res),requestId:res.headers['x-request-id']});
  });
  req.once('error',reject);
  req.setTimeout(30000,()=>req.destroy(new TransportObservationError('transport_timeout')));
  req.end(options.body);
 });
}
export function groqHttpsFetch(url,options){
 if(typeof url!=='string'||url!==ENDPOINT)return Promise.reject(new TransportObservationError('transport_endpoint_rejected'));
 return requestOnce(new URL(ENDPOINT),options,https);
}

export function openaiHttpsFetch(url,options){
 if(url!==OPENAI_RESPONSES_ENDPOINT)return Promise.reject(new TransportObservationError('transport_endpoint_rejected'));
 return requestOnce(new URL(OPENAI_RESPONSES_ENDPOINT),options,https,undefined,26000);
}

const CLOUDFLARE_API='https://api.cloudflare.com/client/v4';
const CLOUDFLARE_ANALYTICS=CLOUDFLARE_API+'/graphql';
const DAILY_NEURONS=10000;
const DAY_MS=86400000;
const REFRESH_MS=60000;
const MAX_AGE_MS=120000;

export function cloudflareInferenceEndpoint(accountId){
 if(!validCloudflareAccountId(accountId))throw Error('cloudflare_configuration_invalid');
 return CLOUDFLARE_API+'/accounts/'+accountId+'/ai/v1/chat/completions';
}
export const validCloudflareToken=token=>typeof token==='string'&&/^[A-Za-z0-9_-]{20,512}$/.test(token);

export async function readSmallJson(response,maxBytes){
 const chunks=[];
 let bytes=0;
 for await(const chunk of response.body){
  bytes+=chunk.byteLength;
  if(bytes>maxBytes)throw Error('cloudflare_response_oversized');
  chunks.push(Buffer.from(chunk));
 }
 return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(Buffer.concat(chunks)));
}

export function createCloudflareWorkersAI({accountId,analyticsToken,now=Date.now,
 fetchImpl=(url,options)=>requestOnce(new URL(url),options,https)}={}){
 if(!validCloudflareToken(analyticsToken))throw Error('cloudflare_configuration_invalid');
 const endpoint=cloudflareInferenceEndpoint(accountId);
 const utcStart=at=>Math.floor(at/DAY_MS)*DAY_MS;
 let day=-1,used=null,relayRemaining=null,observedAt=null,providerExhausted=false,pending=null;
 let timer=null,stopped=false;

 function rollDay(){
  const start=utcStart(now());
  if(start!==day){day=start;used=null;relayRemaining=null;observedAt=null;providerExhausted=false;}
  return start;
 }
 function read(){
  const start=rollDay();
  const fresh=observedAt!==null&&now()>=observedAt&&now()-observedAt<=MAX_AGE_MS;
  return {state:providerExhausted||fresh&&used>=DAILY_NEURONS?'exhausted':fresh?'estimated':'unavailable',
   unit:'neurons',limit:DAILY_NEURONS,used:fresh?used:null,
   remaining:providerExhausted?0:fresh?Math.max(0,DAILY_NEURONS-used):null,
   relayRemaining:providerExhausted?0:fresh?relayRemaining:null,
   observedAt:observedAt===null?null:new Date(observedAt).toISOString(),resetsAt:new Date(start+DAY_MS).toISOString()};
 }
 function refresh(){
  const start=rollDay(), at=now();
  if(pending||stopped)return pending??Promise.resolve();
  // Account-wide sum across model IDs and request sources. No prompts are sent.
  const filter=JSON.stringify(new Date(start).toISOString());
  const end=JSON.stringify(new Date(at).toISOString());
  const query='query { viewer { accounts(filter: { accountTag: "'+accountId+'" }) { '
   +'aiInferenceAdaptiveGroups(limit: 1, filter: { datetime_geq: '+filter+', datetime_lt: '+end
   +' }) { sum { totalNeurons } } } } }';
  pending=(async()=>{
   try{
    const response=await fetchImpl(CLOUDFLARE_ANALYTICS,{method:'POST',redirect:'error',signal:AbortSignal.timeout(5000),
     headers:{'Content-Type':'application/json',Authorization:'Bearer '+analyticsToken},body:JSON.stringify({query})});
    if(response.status!==200){await response.body?.cancel();throw Error('cloudflare_analytics_unavailable');}
    const data=await readSmallJson(response,16384);
    const accounts=data?.data?.viewer?.accounts,rows=accounts?.[0]?.aiInferenceAdaptiveGroups;
    if((data.errors!=null&&(!Array.isArray(data.errors)||data.errors.length))||accounts?.length!==1||!Array.isArray(rows)||rows.length>1)throw Error('cloudflare_analytics_invalid');
    const total=rows.length===0?0:rows[0]?.sum?.totalNeurons;
    if(!Number.isFinite(total)||total<0||total>Number.MAX_SAFE_INTEGER)throw Error('cloudflare_analytics_invalid');
    if(stopped||rollDay()!==start)return;
    used=Math.max(used??0,Math.ceil(total));
    relayRemaining=Math.min(relayRemaining??DAILY_NEURONS,Math.max(0,DAILY_NEURONS-used));
    observedAt=at;
   }catch{
    if(rollDay()===start)observedAt=null;
   }
  })().finally(()=>{pending=null;});
  return pending;
 }
 // Byte length and a framing buffer give a conservative input estimate for
 // the fixed text-only model. The full approved completion cap is reserved.
 const allowance=(inputBytes,outputTokens)=>Math.ceil(((inputBytes+512)*31818+outputTokens*68182)/1e6);
 function canReserve(inputBytes,outputTokens){
  if(!Number.isSafeInteger(inputBytes)||inputBytes<0||![512,4096].includes(outputTokens))return false;
  const quota=read();
  return quota.state==='estimated'&&quota.relayRemaining>=allowance(inputBytes,outputTokens);
 }
 return Object.freeze({read,refresh,canReserve,
  reserve(inputBytes,outputTokens){
   if(!canReserve(inputBytes,outputTokens))return false;
   relayRemaining-=allowance(inputBytes,outputTokens);
   return true;
  },
  start(){if(!timer&&!stopped){void refresh();timer=setInterval(refresh,REFRESH_MS);timer.unref();}},
  stop(){stopped=true;clearInterval(timer);},
  async fetchInference(url,options){
   if(url!==endpoint)throw new TransportObservationError('transport_endpoint_rejected');
   const start=rollDay();
   const response=await fetchImpl(url,options);
   if(response.status!==429)return response;
   let quotaExhausted=false;
   try{
    const body=await readSmallJson(response,16384);
    quotaExhausted=[body?.error,...(Array.isArray(body?.errors)?body.errors:[])].some(e=>String(e?.code)==='3036');
    if(rollDay()===start&&quotaExhausted){
     providerExhausted=true;relayRemaining=0;
    }
   }catch{/* A malformed or unrelated 429 does not prove daily exhaustion. */}
   return {status:429,ok:false,body:null,quotaExhausted};
  },
 });
}
// Explicit local-only socket fixture seam: cannot address any remote host or HTTPS endpoint.
export function loopbackHttpFixtureFetch(url,options){
 let parsed;try{parsed=new URL(url);}catch{return Promise.reject(new Error('fixture_endpoint_rejected'));}
 if(parsed.protocol!=='http:'||parsed.hostname!=='127.0.0.1'||parsed.username||parsed.password||!parsed.port)return Promise.reject(new Error('fixture_endpoint_rejected'));
 return requestOnce(parsed,options,http);
}

export function loopbackTlsFixtureFetch(url,options,fixtureCa){
 let parsed;try{parsed=new URL(url);}catch{return Promise.reject(new Error('fixture_endpoint_rejected'));}
 if(parsed.protocol!=='https:'||parsed.hostname!=='127.0.0.1'||parsed.username||parsed.password||!parsed.port||typeof fixtureCa!=='string'||!fixtureCa.includes('BEGIN CERTIFICATE'))return Promise.reject(new Error('fixture_endpoint_rejected'));
 return requestOnce(parsed,options,https,fixtureCa);
}

const recognitionLabels = { kills: 'picard:kill', captures: 'picard:capture' };
const recognitionRepository = 'bmartynowicz/picard-relay';
const recognitionPageSize = 100;
const recognitionMaxBytes = 512 * 1024;

export function recognitionIssuePages(login) {
  if (typeof login !== 'string' || !/^[a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?$/i.test(login)) {
    throw Error('Supply one GitHub username.');
  }
  return Object.entries(recognitionLabels).map(([kind, label]) => {
    const query = new URLSearchParams({
      creator: login, labels: label, state: 'all', per_page: String(recognitionPageSize),
    });
    return { kind, label, path: 'repos/' + recognitionRepository + '/issues?' + query };
  });
}

export function verifyContributorCredits(login, pages) {
  const credits = { kills: [], captures: [] };
  for (const { kind, label } of recognitionIssuePages(login)) {
    const rows = pages[kind];
    if (!Array.isArray(rows) || rows.length >= recognitionPageSize) {
      throw Error('The award list was incomplete. Review it on GitHub.');
    }
    const numbers = new Set();
    for (const row of rows) {
      if (!Number.isSafeInteger(row?.number) || row.number < 1
        || typeof row.login !== 'string' || row.login.toLowerCase() !== login.toLowerCase()
        || !Array.isArray(row.labels) || !row.labels.includes(label)
        || typeof row.pull !== 'boolean') {
        throw Error('GitHub returned a record outside the requested award scope.');
      }
      if (row.labels.includes(recognitionLabels.kills) && row.labels.includes(recognitionLabels.captures)) {
        throw Error('Conflicting recognition labels on #' + row.number + '.');
      }
      if (row.pull && (kind !== 'kills' || typeof row.mergedAt !== 'string'
        || !Number.isFinite(Date.parse(row.mergedAt)))) continue;
      numbers.add(row.number);
    }
    credits[kind] = [...numbers].sort((a, b) => a - b);
  }
  if (credits.captures.some(number => credits.kills.includes(number))) {
    throw Error('An award changed category during the check. Review it on GitHub.');
  }
  return credits;
}

function readRecognitionIssuePage(path, signal) {
  return new Promise((resolve, reject) => {
    const req = https.get('https://api.github.com/' + path, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'picard-relay-recognition' },
      signal, agent: false, rejectUnauthorized: true, maxHeaderSize: 8192,
    }, async response => {
      try {
        if (response.statusCode !== 200 || /rel="next"/i.test(response.headers.link ?? '')) {
          throw Error('recognition_page_unavailable');
        }
        let bytes = 0;
        const chunks = [];
        for await (const chunk of response) {
          bytes += chunk.length;
          if (bytes > recognitionMaxBytes) throw Error('recognition_page_oversized');
          chunks.push(chunk);
        }
        const rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
        if (!Array.isArray(rows) || rows.length >= recognitionPageSize) throw Error('recognition_page_incomplete');
        resolve(rows.map(row => ({
          number: row?.number,
          login: row?.user?.login,
          labels: Array.isArray(row?.labels) ? row.labels.map(label => label?.name) : null,
          pull: row != null && Object.hasOwn(row, 'pull_request'),
          mergedAt: row?.pull_request?.merged_at,
        })));
      } catch (error) {
        response.destroy();
        reject(error);
      }
    });
    req.once('error', reject);
  });
}

export async function fetchContributorCredits(login, { signal } = {}) {
  const pages = recognitionIssuePages(login);
  const timeout = AbortSignal.timeout(5000);
  const deadline = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const results = await Promise.all(pages.map(async ({ kind, path }) =>
    [kind, await readRecognitionIssuePage(path, deadline)]));
  return verifyContributorCredits(login, Object.fromEntries(results));
}
