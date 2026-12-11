import {test} from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import {randomUUID} from 'node:crypto';
import {workspaceFixture} from '../../../test/fixtures/workspace-fixture.mjs';
import {CONSOLE_HTML,createConsoleHandler} from '../src/oracle-service.mjs';
import {admissionConsoleHtml} from '../src/admission-ui.mjs';
const html=admissionConsoleHtml(CONSOLE_HTML,{activationEnabled:true,workspaceEnabled:true}),script=html.match(/<script>\n([\s\S]*?)<\/script>/)[1];
test('the complete workspace fits the production console document limit',()=>{
 assert.doesNotThrow(()=>createConsoleHandler({enabled:true,html}));
 assert.doesNotThrow(()=>createConsoleHandler({enabled:true,html:admissionConsoleHtml(CONSOLE_HTML,{activationEnabled:true,workspaceEnabled:true,publicTestEnabled:true})}));
 assert.doesNotThrow(()=>createConsoleHandler({enabled:true,html:admissionConsoleHtml(CONSOLE_HTML,{activationEnabled:true,workspaceEnabled:true,publicTestEnabled:true,openaiCompanionEnabled:true})}));
});
const flush=()=>new Promise(r=>setImmediate(r));
async function harness(t,{configTransform=value=>value,approvalTransform=value=>value,resultTransform=value=>value,beforeBoot=async()=>{},initialHash='#requests',configDelayMs=0,storage,companion=false}={}){
 const documentHtml=companion?admissionConsoleHtml(CONSOLE_HTML,{activationEnabled:true,workspaceEnabled:true,openaiCompanionEnabled:true}):html;
 const documentScript=companion?documentHtml.match(/<script>\n([\s\S]*?)<\/script>/)[1]:script;
 const f=await workspaceFixture({realMarkers:false});t.after(()=>f.close());const created=[],downloads=[],urls=new Map(),listeners={},windowListeners={},mediaListeners={},timers=new Map();let timerId=0,signedIn=true,failReads=false,holdRead=null,heldResultResponse=null;
 const element=(tag='div')=>{const n={tag,children:[],attrs:{},offsetWidth:100,removeAttribute(k){delete this.attrs[k]},hasAttribute(k){return k in this.attrs},style:{setProperty(){},getPropertyValue(){return ''}},getBoundingClientRect(){return {left:0,top:0,width:1200,height:100,bottom:100};},dataset:{},listeners:{},value:'',hidden:true,disabled:false,_text:'',get textContent(){return this._text+this.children.map(x=>x.textContent).join('');},set textContent(v){this._text=String(v);this.children=[];},classList:{toggle(){}},setAttribute(k,v){this.attrs[k]=String(v);},addEventListener(k,fn){this.listeners[k]=fn;},append(...nodes){this.children.push(...nodes);},replaceChildren(...nodes){this._text='';this.children=nodes;},focus(){},remove(){},click(){if(this.tag==='a')downloads.push({name:this.download,url:this.href});else return this.listeners.click?.();},animate(){return {cancel(){}};}};created.push(n);return n;};
 const els=new Map([...documentHtml.matchAll(/id="([^"]+)"/g)].map(([,id])=>[id,element()]));
 els.get('request-purpose').value='sanitized-source-proposal';els.get('request-template').value='custom';els.get('jobs-filter').value='all';
 const deck=element(),shell=element(),sidebar=element(),arc=element();for(const el of [deck,shell,sidebar,arc]){el.style={setProperty(){},getPropertyValue(){return ''}};el.getBoundingClientRect=()=>({left:0,top:0,width:1200,height:100,bottom:100});}deck.querySelector=()=>arc;deck.querySelectorAll=()=>[];deck.contains=()=>false;arc.getClientRects=()=>[];
 const document={querySelector:selector=>({'.cockpit-dash':deck,'.folding-shell':shell,'.sidebar':sidebar}[selector]),documentElement:{clientWidth:1200,clientHeight:800},visibilityState:'visible',body:element('body'),getElementById:id=>{assert(els.has(id),'missing '+id);return els.get(id);},createElement:element,addEventListener:(k,fn)=>{(listeners[k]??=[]).push(fn);}};
 const pref={matches:false,addEventListener:(k,fn)=>mediaListeners[k]=fn},location={hash:initialHash},window={location,history:{pushState(_s,_t,h){location.hash=h;},replaceState(_s,_t,h){location.hash=h;}},matchMedia:()=>pref,addEventListener:(k,fn)=>windowListeners[k]=fn};
 const response=(status,body)=>({ok:status>=200&&status<300,status,json:async()=>body});
 const calls=[];
 const fetch=async(url,options)=>{
  const provider=options.headers?.['X-Picard-Workspace'];
  calls.push({url,method:options.method,...(provider?{provider}:{})});assert.equal(options.cache,'no-store');assert.equal(options.redirect,'error');
  if(url==='/workspace/config'&&configDelayMs)await new Promise(resolve=>setTimeout(resolve,configDelayMs));
  if(url==='/auth/state')return response(200,{enrolled:true});
  if(url==='/auth/logout'){signedIn=false;return response(200,{ok:true});}
  if(!signedIn)return response(401,{error:'auth_failed'});
  if(url==='/status')return response(200,{v:1,observedAt:new Date().toISOString(),service:{ready:true,providerReady:true,resultRecoveryReady:true,acceptingNewWork:true,draining:false},jobs:{queued:0,claimed:0,invoking:0,completed:0,failed:0,blocked:0,cancelled:0,uncertain:0},release:{hash:'a'.repeat(64),version:null},updater:{state:'unknown'}});
  if(url.startsWith('/workspace/requests/')&&holdRead)await holdRead;
  if(options.signal?.aborted)throw Error('aborted');
  if(failReads&&options.method==='GET'&&url.startsWith('/workspace/requests/'))throw Error('synthetic_read_failure');
  const r=await f.request(url,{method:options.method,body:options.body===undefined?undefined:JSON.parse(options.body)});if(options.method==='GET'&&url.startsWith('/workspace/requests/')&&heldResultResponse){const held=heldResultResponse;heldResultResponse=null;held.captured();await held.gate;}return response(r.status,url==='/workspace/config'?configTransform(provider==='openai'?{...r.body,provider:'OpenAI',model:'gpt-6-luna'}:r.body):url==='/workspace/approvals'?approvalTransform(r.body):url.startsWith('/workspace/requests/')?resultTransform(r.body):r.body);
 };
 const context=vm.createContext({ResizeObserver:class{observe(){}},getComputedStyle:()=>({getPropertyValue:()=>''}),document,window,localStorage:storage,TextEncoder,AbortController,Date,queueMicrotask,crypto:{randomUUID},Blob,URL:{createObjectURL:b=>{const id='blob:'+randomUUID();urls.set(id,b);return id;},revokeObjectURL:id=>urls.delete(id)},navigator:{clipboard:{writeText:async text=>{context.copied=text;}}},setTimeout:fn=>{timers.set(++timerId,fn);return timerId;},clearTimeout:id=>timers.delete(id),fetch});
 await beforeBoot(f);
 vm.runInContext(documentScript.replace('motion();void boot();','globalThis.workspaceTest={get configFlight(){return workConfigFlight;},get draft(){return workDraft;},get result(){return workResult;},get ref(){return workRef;},get poll(){return workTimer;},loadWorkspace,readWorkspaceRequest,newWorkspaceRequest};motion();globalThis.workspaceBoot=boot();'),context);
 // Await actual bootstrap/configuration work, not an arbitrary count of event-loop ticks.
 await context.workspaceBoot;await context.workspaceTest.configFlight;await flush();
 return {f,context,els,created,downloads,urls,calls,timers,pref,document,listeners,mediaListeners,windowListeners,get:id=>els.get(id),click:async id=>await els.get(id).listeners.click({currentTarget:els.get(id)}),submit:async()=>await els.get('request-form').listeners.submit({preventDefault(){}}),async brief(){els.get('request-title').value='Browser fixture task';els.get('request-text').value='Propose a useful status helper.';await this.submit();},setFailReads:v=>failReads=v,setHoldRead:p=>holdRead=p,loseAuth(){signedIn=false;},deferResultResponse(){let captured,release;const ready=new Promise(r=>captured=r),gate=new Promise(r=>release=r);heldResultResponse={captured,gate};return {ready,release};}};
}
test('v1 UI: ordinary brief, approval, result formatting, exact downloads and local review',async t=>{
 const h=await harness(t),noDisplayStorage=script.replace(/localStorage\.(?:getItem\((?:(?:stealth|cockpit)Preference|'picard:windshield-readout')\)|setItem\(stealthPreference,String\(stealthFlags\)\)|setItem\(cockpitPreference,String\(cockpitFlags\)\)|setItem\('picard:windshield-readout',hidden\?'hidden':'shown'\))/g,'');
 assert.doesNotMatch(noDisplayStorage,/innerHTML|localStorage|sessionStorage|document\.cookie/);await h.brief();assert(h.context.workspaceTest.draft);assert.equal(h.f.calls,0);assert.equal(h.get('request-approve').disabled,false);
 await h.click('request-approve');assert.equal(h.get('request-approve').hidden,true);await h.f.dispatcher.runOnce();await h.click('request-check');assert.equal(h.get('request-original').textContent,h.f.output);assert.equal(h.get('request-result').hidden,false);assert.equal(h.get('request-state').textContent,'Completed · awaiting your review');assert.equal(h.created.some(n=>n.tag==='unsafe-tag'),false);
 assert.equal(h.get('request-handoff').disabled,true);await h.click('request-handoff');const lockedCode=h.created.find(n=>n.tag==='button'&&n.textContent==='Download code');assert.equal(lockedCode.disabled,true);await lockedCode.click();assert.equal(h.downloads.length,0);
 h.get('request-review-note').value='Please check the boundary.';await h.click('request-changes');assert.match(h.get('request-review-summary').textContent,/Changes requested/);assert.equal(h.context.workspaceTest.result.review.revision,1);assert.equal(h.get('request-review-note').value,'');assert.equal(h.f.calls,1);
 assert.equal(h.get('training-rank').textContent,'Lieutenant');assert.equal(h.get('request-handoff').disabled,false);
 await h.click('request-copy');assert.equal(h.context.copied,h.f.output);await h.click('request-download');await h.click('request-handoff');const code=h.created.filter(n=>n.tag==='button'&&n.textContent==='Download code').at(-1);assert.equal(code.disabled,false);await code.click();
 assert.equal(h.downloads.length,3);const answer=h.downloads.find(d=>d.name.endsWith('.md')),handoff=h.downloads.find(d=>d.name.endsWith('.json')),source=h.downloads.find(d=>d.name.endsWith('.js'));
 assert.equal(await h.urls.get(answer.url).text(),h.f.output);const exported=JSON.parse(await h.urls.get(handoff.url).text());assert.equal(exported.result.body,h.f.output);assert.equal(exported.provenance.maxOutputTokens,4096);assert.match(await h.urls.get(source.url).text(),/export function statusLabel/);
 assert.equal(h.f.calls,1);
});
test('quality disclosure saves a score without accepting, unlocking or making another provider call',async t=>{
 const h=await harness(t);await h.brief();await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-check');
 assert.equal(h.get('request-grade-summary').textContent,'Ungraded');assert.equal(h.get('request-grade-save').disabled,true);
 h.get('request-grade-score').value='4';h.get('request-grade-score').listeners.change();h.get('request-grade-note').value='<script> stays an inert note';
 assert.equal(h.get('request-grade-save').disabled,false);await h.click('request-grade-save');
 assert.equal(h.get('request-grade-summary').textContent,'4/5 · Owner');assert.equal(h.get('request-grade-history').children.length,1);
 assert.match(h.get('request-grade-history').children[0].textContent,/<script> stays an inert note/);assert.equal(h.created.some(n=>n.tag==='script'),false);
 assert.equal(h.context.workspaceTest.result.review.revision,0);assert.equal(h.get('request-review-summary').textContent,'Not reviewed.');
 assert.equal(h.get('training-rank').textContent,'Ensign');assert.equal(h.get('request-handoff').disabled,true);assert.equal(h.get('request-grade-score').value,'');assert.equal(h.get('request-grade-note').value,'');assert.equal(h.f.calls,1);
});
test('an older result response cannot erase a just-saved grade and sign-out clears quality data',async t=>{
 const h=await harness(t);await h.brief();await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-check');
 const held=h.deferResultResponse(),read=h.context.workspaceTest.readWorkspaceRequest();await held.ready;
 h.get('request-grade-score').value='5';h.get('request-grade-score').listeners.change();h.get('request-grade-note').value='Clear and correct.';await h.click('request-grade-save');
 assert.equal(h.context.workspaceTest.result.grade.revision,1);held.release();await read;
 assert.equal(h.context.workspaceTest.result.grade.revision,1);assert.equal(h.get('request-grade-summary').textContent,'5/5 · Owner');
 await h.click('logout');assert.equal(h.get('request-grade-summary').textContent,'Ungraded');assert.equal(h.get('request-grade-history').children.length,0);assert.equal(h.get('request-grade-note').value,'');assert.equal(h.get('request-grade-save').disabled,true);assert.equal(h.f.calls,1);
});
test('signed-client quality stays attributed and a failed read disables further grading',async t=>{
 const h=await harness(t);await h.brief();await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-check');
 const result=h.context.workspaceTest.result;h.f.store.saveWorkspaceGrade({ref:result.ref,expectedRevision:0,score:3,note:'Synthetic client assessment',resultSha256:result.result.sha256,reviewer:{kind:'client',keyId:'fixture-client'}});await h.click('request-check');
 assert.equal(h.get('request-grade-summary').textContent,'3/5 · Signed client · fixture-client');
 h.get('request-grade-score').value='4';h.get('request-grade-score').listeners.change();assert.equal(h.get('request-grade-save').disabled,false);
 h.setFailReads(true);await h.click('request-check');assert.equal(h.get('request-grade-save').disabled,true);assert.equal(h.get('request-grade-summary').textContent,'3/5 · Signed client · fixture-client');assert.equal(h.f.calls,1);
});
test('unavailable quality metadata leaves the saved answer and owner review usable',async t=>{
 const h=await harness(t);await h.brief();await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-check');
 const {DatabaseSync}=await import('node:sqlite'),result=h.context.workspaceTest.result;h.f.store.saveWorkspaceGrade({ref:result.ref,expectedRevision:0,score:4,note:'Synthetic assessment',resultSha256:result.result.sha256,reviewer:{kind:'owner'}});
 const db=new DatabaseSync(h.f.dbPath);db.prepare("UPDATE relay_nonces SET expires=1 WHERE nonce GLOB '*:grade:*'").run();db.close();await h.click('request-check');
 assert.equal(h.get('request-original').textContent,h.f.output);assert.equal(h.get('request-grade-summary').textContent,'Unavailable');assert.equal(h.get('request-grade-save').disabled,true);assert.equal(h.get('request-accept').disabled,false);assert.equal(h.f.calls,1);
});
test('choosing OpenAI preserves a brief, scopes the request and restores the saved route',async t=>{
 const h=await harness(t,{companion:true});
 const picker=h.get('request-provider-choice');
 assert.equal(picker.value,'groq');
 h.get('request-title').value='Existing brief';h.get('request-text').value='Write a synthetic explanation.';
 picker.value='openai';picker.listeners.change();await h.context.workspaceTest.configFlight;await flush();
 assert.equal(h.context.window.location.hash,'#requests/openai');
 assert.equal(h.get('request-title').value,'Existing brief');
 assert.match(h.get('request-provider').textContent,/OpenAI · gpt-6-luna · Ready/);
 const history=h.get('openai-history');assert.equal(history.hidden,false);history.open=true;await history.listeners.toggle();
 assert.equal(h.calls.filter(c=>c.url==='/workspace/history').at(-1).provider,'openai');
 assert.match(h.get('openai-history-list').textContent,/No saved OpenAI requests/);
 await h.submit();
 const ref=h.context.workspaceTest.draft.payload.eventId;
 assert.equal(h.context.window.location.hash,'#requests/openai/'+ref);
 assert.equal(h.calls.find(c=>c.url==='/workspace/drafts').provider,'openai');
 await h.click('request-approve');
 assert.match(h.get('request-notice').textContent,/draft belongs to a different provider/);
 assert.equal(h.calls.some(c=>c.url==='/workspace/approvals'),false);
 picker.value='groq';picker.listeners.change();await h.context.workspaceTest.configFlight;await flush();
 assert.equal(h.context.window.location.hash,'#requests');
 h.context.window.location.hash='#requests/openai/'+ref;h.windowListeners.hashchange();
 await h.context.workspaceTest.configFlight;await flush();
 assert.equal(picker.value,'openai');
 assert.equal(h.calls.filter(c=>c.url==='/workspace/requests/'+ref).at(-1).provider,'openai');
 assert.equal(h.f.calls,0);
});

test('commissioning requires every verified setup check and clears on sign-out without a provider call',async t=>{
 const h=await harness(t);assert.equal(h.get('commissioning').dataset.earned,'true');assert.equal(h.get('commission-title').textContent,'Ensign');assert.equal(h.get('training-progress').value,1);assert.equal(h.get('request-advanced').hidden,true);assert.equal(h.get('request-template-code').disabled,true);assert.equal(h.f.calls,0);
 assert.equal(h.calls.filter(c=>c.url==='/workspace/config').length,1);
 await h.click('logout');assert.equal(h.get('commissioning').dataset.earned,'false');assert.equal(h.get('commission-title').textContent,'Cadet');assert.equal(h.get('training-rank').textContent,'');assert.equal(h.get('training-progress').value,0);assert.equal(h.get('logo-wrap').dataset.rank,undefined);assert.equal(h.f.calls,0);
});

for(const [completedWork,rank] of [[0,'Lieutenant'],[4,'Lieutenant'],[5,'Commander'],[24,'Commander'],[25,'Captain'],[99,'Captain'],[100,'Admiral']])test('earned-work rank boundary '+completedWork,async t=>{
 const h=await harness(t,{configTransform:c=>({...c,training:{v:1,hasSavedResult:true,hasReviewedResult:true},progress:{v:2,completedWork,atLeast:completedWork===100}})});
 assert.equal(h.get('training-rank').textContent,rank);assert.equal(h.get('logo-wrap').dataset.rank,rank.toLowerCase());assert.equal(h.get('request-template-code').hidden,false);assert.equal(h.f.calls,0);
});
for(const progress of [null,{v:2,completedWork:101,atLeast:true},{v:2,completedWork:-1,atLeast:false},{v:2,completedWork:100,atLeast:false}])test('invalid earned work never promotes: '+JSON.stringify(progress),async t=>{
 const h=await harness(t,{configTransform:c=>({...c,training:{v:1,hasSavedResult:true,hasReviewedResult:true},progress})});assert.equal(h.get('training-rank').textContent,'Lieutenant');assert.equal(h.get('training-next').textContent,'Work milestones unavailable.');assert.equal(h.f.calls,0);
});
for(const field of ['ownerAuthentication','durableStorage','providerEnrollment'])test('missing commissioning prerequisite: '+field,async t=>{
 const h=await harness(t,{configTransform:c=>({...c,setup:{...c.setup,[field]:false}})});assert.equal(h.get('commissioning').dataset.earned,'false');assert.equal(h.get('commission-title').textContent,'Cadet');assert.equal(h.get('request-prepare').disabled,true);assert.equal(h.f.calls,0);
});
for(const offset of [-60001,6001])test('stale or future setup cannot award commissioning: '+offset,async t=>{
 const h=await harness(t,{configTransform:c=>({...c,observedAt:new Date(Date.now()+offset).toISOString()})});assert.equal(h.get('commissioning').dataset.earned,'false');assert.equal(h.f.calls,0);
});
test('training action opens the first result; review earns Lieutenant without another invocation',async t=>{
 const h=await harness(t);await h.brief();await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-refresh');
 assert.equal(h.get('training-rank').textContent,'Ensign');assert.equal(h.get('training-progress').value,2);assert.equal(h.get('request-advanced').hidden,true);
 await h.click('training-action');await flush();await h.click('request-accept');assert.equal(h.get('training-rank').textContent,'Lieutenant');assert.equal(h.get('training-progress').value,3);assert.equal(h.get('request-advanced').hidden,false);assert.equal(h.get('request-template-code').disabled,false);assert.equal(h.get('logo-wrap').dataset.rank,'lieutenant');assert.equal(h.f.calls,1);
});
test('status pages offer a next action that preserves the draft and advances to review then new work',async t=>{
 const h=await harness(t,{initialHash:'#groq'});assert.equal(h.get('next-groq').textContent,'Create request');assert.equal(h.get('next-groq').hidden,false);await h.click('next-groq');assert.equal(h.context.window.location.hash,'#requests');
 await h.brief();const draft=h.context.workspaceTest.draft;await h.click('nav-groq');assert.equal(h.get('next-groq').textContent,'Review draft');await h.click('next-groq');await flush();assert.equal(h.context.workspaceTest.draft.payload.eventId,draft.payload.eventId);assert.equal(h.f.calls,0);
 await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-check');await h.click('nav-groq');assert.equal(h.get('next-groq').textContent,'Review result');await h.click('next-groq');await flush();await h.click('request-changes');await h.click('nav-groq');assert.equal(h.get('next-groq').textContent,'New request');await h.click('next-groq');await flush();assert.equal(h.get('request-title').value,'');assert.equal(h.get('request-compose').hidden,false);assert.equal(h.f.calls,1);assert.equal((await h.f.request('/workspace/requests/'+draft.payload.eventId)).body.resultAvailable,true);
});
test('a status response captured before review cannot erase the saved review or earned rank',async t=>{
 const h=await harness(t);await h.brief();await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-check');const held=h.deferResultResponse(),reading=h.click('request-check');await held.ready;
 await h.click('request-changes');assert.equal(h.context.workspaceTest.result.review.revision,1);held.release();await reading;assert.equal(h.context.workspaceTest.result.review.revision,1);assert.equal(h.get('training-rank').textContent,'Lieutenant');assert.match(h.get('request-review-summary').textContent,/Changes requested/);assert.equal(h.f.calls,1);
});
async function reviewedFixture(f){const d=await f.prepare(),proof=await f.approve(d);await f.submit(d,proof);await f.dispatcher.runOnce();const result=(await f.request('/workspace/requests/'+d.payload.eventId)).body;await f.request('/workspace/reviews/'+result.ref,{body:{expectedRevision:0,decision:'changes_requested',note:'Reviewed fixture.',resultSha256:result.result.sha256}});}
test('a remembered cockpit opens the requested deck even with stars off',async t=>{
 const storage={getItem:key=>key==='picard:cockpit'?'1':null};
 const h=await harness(t,{initialHash:'#requests',storage});
 assert.equal(h.get('console-surface').dataset.cockpit,'true');
 assert.equal(h.get('console-surface').dataset.starfield,'false');
 assert.equal(h.get('console-surface').dataset.hudExpanded,'true');
 assert.equal(h.get('view-requests').hidden,false);
 assert.equal(h.context.window.location.hash,'#requests');
 assert.equal(h.f.calls,0);
});
test('the first-request walkthrough leads to an editable checklist and closes on review',async t=>{
 const h=await harness(t,{initialHash:'#overview'}),guide=h.get('first-run-walkthrough');
 assert.equal(guide.hidden,false);
 assert.equal(guide.open,true);
 assert.equal(h.get('walkthrough-replay').hidden,false);
 await h.click('training-action');await flush();
 const template=h.get('request-template'),title=h.get('request-title'),text=h.get('request-text');
 template.value='checklist';template.listeners.change();
 assert.match(text.value,/short checklist[\s\S]*Notes:/);
 title.value='Release checklist';text.value+='Check the signed release and verify the running version.';
 const brief=text.value;
 await h.click('walkthrough-replay');
 assert.equal(h.context.window.location.hash,'#overview');
 assert.equal(guide.open,true);
 assert.equal(h.get('training-action').textContent,'Continue request');
 await h.click('training-action');await flush();
 assert.equal(h.context.window.location.hash,'#requests');
 assert.equal(title.value,'Release checklist');
 assert.equal(text.value,brief);
 assert.equal(h.calls.some(call=>call.method==='POST'),false);
 await h.submit();
 assert.equal(h.f.calls,0);
 await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-check');
 assert.equal(h.f.calls,1);
 assert.equal(guide.open,true);
 await h.click('request-accept');
 assert.equal(guide.open,false);
 assert.equal(guide.hidden,true);
 assert.equal(h.get('training-rank').textContent,'Lieutenant');
 assert.equal(h.f.calls,1);
});
test('existing reviewed work earns rank on Overview, coalesces bootstrap reads and survives a provider outage',async t=>{
 const h=await harness(t,{beforeBoot:reviewedFixture,initialHash:'#overview',configTransform:c=>({...c,ready:false,setup:{...c.setup,providerEnrollment:false}})});
 assert.equal(h.get('training-rank').textContent,'Lieutenant');assert.equal(h.get('request-advanced').hidden,false);assert.equal(h.calls.filter(c=>c.url==='/workspace/config').length,1);assert.equal(h.f.calls,1);
 assert.equal(h.get('first-run-walkthrough').hidden,true);
 assert.equal(h.get('first-run-walkthrough').open,false);
 await h.click('walkthrough-replay');
 assert.equal(h.get('first-run-walkthrough').hidden,false);
 assert.equal(h.get('first-run-walkthrough').open,true);
 assert.equal(h.f.calls,1);
 h.loseAuth();await h.click('request-refresh');assert.equal(h.get('training-rank').textContent,'');assert.equal(h.get('training-progress').hidden,true);assert.equal(h.get('logo-wrap').dataset.rank,undefined);
 assert.equal(h.get('first-run-walkthrough').hidden,true);
 assert.equal(h.get('walkthrough-replay').hidden,true);
});
test('earned progress survives idle status-page time without new configuration polling, then clears on logout',async t=>{
 const h=await harness(t,{initialHash:'#overview'});assert.equal(h.get('training-rank').textContent,'Ensign');const reads=h.calls.filter(c=>c.url==='/workspace/config').length,realDate=h.context.Date;
 h.context.Date=class extends realDate{static now(){return realDate.now()+120000;}};await h.click('nav-groq');await h.click('refresh');assert.equal(h.get('training-rank').textContent,'Ensign');assert.equal(h.get('next-groq').hidden,false);assert.equal(h.get('next-groq').disabled,false);assert.equal(h.calls.filter(c=>c.url==='/workspace/config').length,reads);await h.click('logout');assert.equal(h.get('training-rank').textContent,'');assert.equal(h.get('next-groq').hidden,true);
});
test('first-result progress and its review destination survive opening a blank new request',async t=>{
 const h=await harness(t);await h.brief();await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-check');const ref=h.context.workspaceTest.ref;await h.click('request-new');assert.equal(h.get('training-progress').value,2);await h.click('nav-groq');assert.equal(h.get('next-groq').textContent,'Review result');await h.click('next-groq');await flush();assert.equal(h.context.workspaceTest.ref,ref);assert.equal(h.f.calls,1);
});
test('a future progress observation preserves the earned rank without granting a new one',async t=>{
 let future=false;const h=await harness(t,{configTransform:c=>future?{...c,observedAt:new Date(Date.now()+6001).toISOString(),training:{v:1,hasSavedResult:true,hasReviewedResult:true}}:c});assert.equal(h.get('training-rank').textContent,'Ensign');future=true;await h.click('request-refresh');assert.equal(h.get('training-rank').textContent,'Ensign');assert.equal(h.get('request-template-code').disabled,true);assert.equal(h.get('logo-wrap').dataset.rank,'ensign');assert.equal(h.f.calls,0);
});
for(const training of [null,{}, {v:1,hasSavedResult:false,hasReviewedResult:true},{v:1,hasSavedResult:1,hasReviewedResult:false}])test('unknown or inconsistent training earns no rank or interface unlocks: '+JSON.stringify(training),async t=>{
 const h=await harness(t,{configTransform:c=>({...c,training})});assert.equal(h.get('training-rank').hidden,true);assert.equal(h.get('training-progress').hidden,true);assert.equal(h.get('request-template-code').disabled,true);assert.equal(h.get('request-prepare').disabled,true);assert.equal(h.f.calls,0);
});
test('failed status read disables review and preserves the original saved answer',async t=>{
 const h=await harness(t);await h.brief();await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-check');const text=h.get('request-original').textContent;h.setFailReads(true);await h.click('request-check');assert.equal(h.get('request-original').textContent,text);assert.equal(h.get('request-accept').disabled,true);assert.match(h.get('request-notice').textContent,/status is unknown/);assert.equal(h.f.calls,1);
});
test('sign-out clears private forms, results, reviews and generated download URLs',async t=>{
 const h=await harness(t);await h.brief();await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-check');assert.equal(h.get('request-original').textContent,h.f.output);await h.click('request-download');assert.equal(h.urls.size,1);h.get('request-review-note').value='PRIVATE_REVIEW_SENTINEL';await h.click('logout');
 for(const id of ['request-title','request-text','request-context','request-task','request-review-note'])assert.equal(h.get(id).value,'');for(const id of ['request-original','request-exact-text','request-sheet-title'])assert.equal(h.get(id).textContent,'');assert.equal(h.get('request-output').children.length,0);assert.equal(h.urls.size,0);assert.equal(h.context.workspaceTest.result,null);
});
test('pause/reduced motion apply to the workspace reveal and hidden tabs stop workspace polling',async t=>{
 const h=await harness(t);await h.brief();await h.click('motion');assert.equal(h.get('request-sheet').dataset.motion,'off');h.pref.matches=true;h.mediaListeners.change();assert.equal(h.get('motion').disabled,true);assert.notEqual(h.context.workspaceTest.poll,null);h.document.visibilityState='hidden';for(const fn of h.listeners.visibilitychange)fn();assert.equal(h.context.workspaceTest.poll,null);assert.equal(h.f.calls,0);
});
test('late status response cannot replace a newly opened empty composer',async t=>{
 const h=await harness(t);await h.brief();let release;h.setHoldRead(new Promise(r=>release=r));const pending=h.click('request-check');await flush();await h.click('request-new');release();await pending;
 assert.equal(h.context.workspaceTest.ref,null);assert.equal(h.get('request-sheet').hidden,true);assert.equal(h.get('request-compose').hidden,false);assert.equal(h.get('request-text').value,'');assert.equal(h.f.calls,0);
});
test('material future observation keeps saved text readable but disables review',async t=>{
 const h=await harness(t);await h.brief();await h.click('request-approve');await h.f.dispatcher.runOnce();await h.click('request-check');assert.equal(h.get('request-accept').disabled,false);h.f.advance(120000);await h.click('request-check');assert.equal(h.get('request-original').textContent,h.f.output);assert.equal(h.get('request-accept').disabled,true);assert.match(h.get('request-notice').textContent,/stale or ahead/);
});
test('uncertain submission response offers status recovery without automatic replacement',async t=>{
 const h=await harness(t);await h.brief();const original=h.context.workspaceTest.draft;h.f.loseResponse();await h.click('request-approve');assert.equal(h.get('request-approve').disabled,true);assert.match(h.get('request-notice').textContent,/Submission was not confirmed/);h.f.loseResponse(false);await h.click('request-check');assert.equal(h.context.workspaceTest.ref,original.payload.eventId);assert.equal(h.context.workspaceTest.result.state,'queued');assert.equal(h.f.calls,0);await h.f.dispatcher.runOnce();assert.equal(h.f.calls,1);
});

test('a lost handoff response clears the ready-for-approval label and only reads the original request',async t=>{
 const h=await harness(t);await h.brief();const ref=h.context.workspaceTest.ref;h.f.loseResponse();await h.click('request-approve');
 assert.equal(h.get('request-state').textContent,'Handoff unconfirmed');assert.match(h.get('request-next').textContent,/Check saved status/);assert.equal(h.get('request-approve').disabled,true);
 await h.timers.get(h.context.workspaceTest.poll)();assert.equal(h.get('request-state').textContent,'Handoff unconfirmed');assert.equal(h.get('request-approve').disabled,true);
 const posts=h.calls.filter(c=>c.method==='POST').length;await h.click('request-approve');h.f.loseResponse(false);await h.click('request-check');await h.click('request-check');
 assert.equal(h.calls.filter(c=>c.method==='POST').length,posts);assert.equal(h.context.workspaceTest.ref,ref);assert.equal(h.f.calls,0);assert.equal(h.get('request-state').textContent,'Approval saved · queued');assert.match(h.get('request-next').textContent,/Provider not started/);
});

test('a confirmed registration and failed status read retain approval evidence without claiming execution',async t=>{
 const h=await harness(t);await h.brief();const ref=h.context.workspaceTest.ref;h.setFailReads(true);await h.click('request-approve');
 assert.equal(h.get('request-state').textContent,'Approval saved');assert.match(h.get('request-next').textContent,/Check saved status/);assert.match(h.get('request-notice').textContent,/status is unknown/);assert.equal(h.get('request-approve').disabled,true);assert.equal(h.f.calls,0);
 await h.timers.get(h.context.workspaceTest.poll)();assert.equal(h.get('request-state').textContent,'Approval saved');assert.equal(h.get('request-approve').disabled,true);
 h.setFailReads(false);await h.click('request-check');assert.equal(h.context.workspaceTest.ref,ref);assert.equal(h.get('request-state').textContent,'Approval saved · queued');
});

test('claim, invocation boundary and uncertainty remain distinct without a recovery call',async t=>{
 const h=await harness(t);await h.brief();await h.click('request-approve');const ref=h.context.workspaceTest.ref;
 const claim=h.f.router.claimNext({workerId:'recovery-ui-fixture',claimTtlMs:1000});await h.click('request-check');
 assert.equal(h.get('request-state').textContent,'Preparing');assert.match(h.get('request-next').textContent,/handoff is not confirmed/);assert.equal(h.f.calls,0);
 h.f.store.relay.startInvocation({requestId:ref,workerId:'recovery-ui-fixture',attempt:claim.attempt});await h.click('request-check');
 assert.equal(h.get('request-state').textContent,'Running');assert.match(h.get('request-next').textContent,/remote acceptance is not confirmed/);
 h.f.advance(1001);await h.f.dispatcher.runOnce();await h.click('request-check');
 assert.equal(h.get('request-state').textContent,'Outcome unknown');assert.match(h.get('request-next').textContent,/do not resend/);const posts=h.calls.filter(c=>c.method==='POST').length;await h.click('request-check');await h.click('request-approve');
 assert.equal(h.calls.filter(c=>c.method==='POST').length,posts);assert.equal(h.context.workspaceTest.ref,ref);assert.equal(h.f.calls,0);
});

test('an existing-approval response for a different identity cannot claim saved approval or submit',async t=>{
 const h=await harness(t,{approvalTransform:value=>({...value,existing:true,ref:'f'.repeat(64)})});await h.brief();const ref=h.context.workspaceTest.ref;await h.click('request-approve');
 assert.equal(h.get('request-state').textContent,'Handoff unconfirmed');assert.equal(h.calls.filter(c=>c.url==='/workspace/requests'&&c.method==='POST').length,0);assert.equal(h.context.workspaceTest.ref,ref);assert.equal(h.f.calls,0);
});

test('a contradictory draft read cannot erase confirmed registration or enable approval again',async t=>{
 let oldDraft;const h=await harness(t,{resultTransform:value=>oldDraft?{...value,draft:oldDraft}:value});await h.brief();oldDraft=h.context.workspaceTest.draft;const ref=h.context.workspaceTest.ref;await h.click('request-approve');
 assert.equal(h.get('request-state').textContent,'Approval saved');assert.equal(h.get('request-approve').disabled,true);assert.match(h.get('request-notice').textContent,/status is unknown/);
 const posts=h.calls.filter(c=>c.method==='POST').length;await h.click('request-check');await h.timers.get(h.context.workspaceTest.poll)();await h.click('request-approve');assert.equal(h.calls.filter(c=>c.method==='POST').length,posts);assert.equal(h.f.calls,0);
 oldDraft=null;await h.click('request-check');assert.equal(h.get('request-state').textContent,'Approval saved · queued');assert.equal(h.context.workspaceTest.ref,ref);
});

test('reviewed bootstrap waits for delayed configuration completion instead of event-loop ticks',async t=>{
 const h=await harness(t,{beforeBoot:reviewedFixture,initialHash:'#overview',configDelayMs:50});
 assert.equal(h.get('training-rank').textContent,'Lieutenant');assert.equal(h.calls.filter(c=>c.url==='/workspace/config').length,1);assert.equal(h.f.calls,1);
});

test('completed usage cannot skip first review training gate',async t=>{
 const h=await harness(t,{configTransform:c=>({...c,training:{v:1,hasSavedResult:true,hasReviewedResult:false},progress:{v:2,completedWork:100,atLeast:true}})});
 assert.equal(h.get('training-rank').textContent,'Ensign');assert.equal(h.f.calls,0);
});
test('legacy accepted-only progress is never reinterpreted as completed usage',async t=>{
 const h=await harness(t,{configTransform:c=>({...c,training:{v:1,hasSavedResult:true,hasReviewedResult:true},progress:{v:1,acceptedWork:100,atLeast:true}})});
 assert.equal(h.get('training-rank').textContent,'Lieutenant');assert.equal(h.get('training-next').textContent,'Work milestones unavailable.');
});
