import assert from'node:assert/strict';
import{mkdtempSync,rmSync,readFileSync}from'node:fs';import{tmpdir}from'node:os';import{join}from'node:path';import{DatabaseSync}from'node:sqlite';import vm from'node:vm';
import{createRelayStore}from'../src/relay-store.mjs';
import{CONSOLE_HTML,CONSOLE_MAX_BYTES}from'../src/oracle-service.mjs';import{admissionConsoleHtml}from'../src/admission-ui.mjs';
const dir=mkdtempSync(join(tmpdir(),'savings-costs-')),path=join(dir,'db.sqlite'),id=n=>n.toString(16).padStart(64,'0');
try{
 const s=createRelayStore({dbPath:path}),u=s.openCodexUsage('owner');
 for(const[variant,n,tools]of[['baseline',1,[]],['assisted',2,['picard']]])assert.equal(u.record({v:1,id:id(n),model:'gpt-6.1-sol',effort:'low',recordedAt:n,inputTokens:10000,cachedInputTokens:0,outputTokens:100,tools,comparisonId:'test-costs',variant}),'saved');
 for(const variant of['baseline','assisted'])assert.equal(u.record({v:1,kind:'workflow',comparisonId:'test-costs',variant,preparationIds:[],picardRefs:variant==='assisted'?[id(3)]:[]}),'saved');
 const db=new DatabaseSync(path),usage={v:1,provider:'groq',model:'openai/gpt-oss-20b',inputTokens:100,outputTokens:30,totalTokens:130};
 db.prepare('INSERT INTO relay_jobs(event_id,owner,task,message_id,grant_id,grant_expires,payload_hash,payload_json,state,result_json,created_at,updated_at)VALUES(?,?,?,?,?,?,?,?,?,?,?,?)').run(id(3),'owner','task','message','grant',10000,'hash','{}','completed',JSON.stringify({providerUsage:usage}),1,2);
 db.exec('CREATE TABLE relay_codex_cost_breakdowns(id TEXT PRIMARY KEY,owner TEXT,comparison_id TEXT,record TEXT)');
 const cost={modelCredits:.525,setupCredits:1,coordinationCredits:2,fullCredits:3.525};
 const audit=(baseline,assisted)=>JSON.stringify({sides:{baseline,assisted}});
 const valid=audit(cost,{...cost,coordinationCredits:3,fullCredits:4.525});
 db.prepare('INSERT INTO relay_codex_cost_breakdowns VALUES(?,?,?,?)').run(id(20),'owner','test-costs',valid);
 const setAudit=record=>db.prepare('UPDATE relay_codex_cost_breakdowns SET record=? WHERE id=?').run(record,id(20));
 function quality(side,pass,n){const root=side==='baseline'?id(1):id(2);assert.equal(u.record({v:1,kind:'quality',id:id(n),comparisonId:'test-costs',rootId:root,initialReviewId:root,taskFingerprint:id(8),evidenceSha256:id(9),firstPassPassed:pass,finalQualified:pass,repairIds:[],recheckIds:[],providerRef:side==='baseline'?null:id(3),providerModel:side==='baseline'?null:usage.model}),'saved');}
 assert.equal(u.overview().rolling.sampleCount,0);assert.equal(u.overview().rolling.excluded.quality,1);
 quality('baseline',true,10);quality('assisted',false,11);let failed=u.overview();assert.equal(failed.rolling.sampleCount,0);assert.equal(failed.rolling.savedCredits,null);assert.equal(failed.runs.find(x=>x.comparison)?.comparison.savingsEligible,false);
 quality('assisted',true,12);const passed=u.overview();assert.equal(passed.rolling.sampleCount,1);assert.equal(passed.rolling.baselineCredits,3.525);assert.equal(passed.rolling.assistedCredits,4.525);assert.ok(passed.rolling.savedCredits<0);assert.equal(passed.comparisons[0].baseline.costs.modelCredits,.525);
 assert.equal(passed.comparisons[0].creditSavingsPercent,passed.rolling.savedPercent);
 let unavailable;
 for(const [label,record,expectedBaseline,expectedAssisted] of [
  ['negative',audit(cost,{...cost,fullCredits:-1}),3.525,null],
  ['zero denominator',audit({...cost,fullCredits:0},cost),0,3.525],
  ['missing side',audit(cost,undefined),3.525,null],
  ['null total',audit(cost,{...cost,fullCredits:null}),3.525,null],
  ['string total',audit(cost,{...cost,fullCredits:'4.525'}),3.525,null],
  ['non-finite total',audit(cost,{...cost,fullCredits:'overflow'}).replace('"overflow"','1e999'),3.525,null],
  ['percentage overflow',audit({...cost,fullCredits:Number.MIN_VALUE},cost),Number.MIN_VALUE,3.525],
  ['malformed audit','{',null,null],
 ]){
  setAudit(record);
  const snapshot=u.overview();
  const pair=snapshot.comparisons[0];
  assert.equal(pair.savingsEligible,true,label);
  assert.equal(pair.baseline.costs.fullCredits,expectedBaseline,label);
  assert.equal(pair.assisted.costs.fullCredits,expectedAssisted,label);
  assert.equal(pair.creditSavingsPercent,null,label);
  assert.equal(snapshot.rolling.sampleCount,0,label);
  assert.equal(snapshot.rolling.excluded.unpriced,1,label);
  assert.equal(snapshot.rolling.savedPercent,null,label);
  assert.equal(db.prepare('SELECT record FROM relay_codex_cost_breakdowns WHERE id=?').get(id(20)).record,record,label);
  if(label==='negative')unavailable=snapshot;
 }
 setAudit(audit(cost,{modelCredits:0,setupCredits:0,coordinationCredits:0,fullCredits:0}));
 assert.equal(u.overview().rolling.savedPercent,100);
 assert.equal(u.overview().comparisons[0].creditSavingsPercent,100);
 setAudit(valid);
 quality('baseline',false,13);assert.equal(u.overview().rolling.sampleCount,0);
 assert.equal(s.openCodexUsage('other-owner').overview().runs.length,0);
 const beforeReplay=u.overview();
 const costs={setup:10_000_000,work:20_000_000,coordination:30_000_000,repairs:0};
 const replay={v:1,kind:'saved-case-replay',id:'saved-comparison',label:'Saved case',recordedAt:42,
  sourceSha256:id(30),ledgerSha256:id(31),shared:costs,
  native:{quality:'pass',evidenceSha256:id(32),costs:{...costs,setup:0,work:1_000_001,coordination:0}},
  picard:{quality:'fail',evidenceSha256:id(33),costs:{...costs,setup:0,work:0,coordination:0,repairs:2_000_002}}};
 assert.equal(u.record(replay),'saved');
 assert.equal(u.record(replay),'duplicate');
 assert.equal(u.record({...replay,label:'different'}),'conflict');
 for(const invalid of [
  {...replay,providerRef:id(3)},
  {...replay,shared:{...costs,setup:-1}},
  {...replay,shared:{...costs,work:1.5}},
  {...replay,shared:{...costs,work:Number.MAX_SAFE_INTEGER}},
  {...replay,native:{...replay.native,quality:'yes'}},
  {...replay,picard:{...replay.picard,evidenceSha256:'mismatch'}}
 ])assert.equal(u.record(invalid),'invalid');
 assert.equal(u.record({v:1,kind:'quality',id:id(60),comparisonId:'test-costs',rootId:id(2),
  initialReviewId:id(2),taskFingerprint:id(8),evidenceSha256:id(9),firstPassPassed:true,
  finalQualified:true,repairIds:[],recheckIds:[],providerRef:null,providerModel:null}),'conflict');
 const replaySnapshot=u.overview();
 const {savedReplays,...regular}=replaySnapshot;
 const {savedReplays:emptyBefore,...regularBefore}=beforeReplay;
 assert.deepEqual(emptyBefore,[]);
 assert.deepEqual(regular,regularBefore);
 assert.deepEqual(s.openCodexUsage('other-owner').overview().savedReplays,[]);
 const persisted=createRelayStore({dbPath:path});
 try{assert.deepEqual(persisted.openCodexUsage('owner').overview().savedReplays,savedReplays);}
 finally{persisted.close();}
 const [saved]=savedReplays;
 assert.equal(saved.native.fullCredits,6.1000001);
 assert.equal(saved.picard.fullCredits,6.2000002);
 assert.equal(saved.uniqueObservedCredits,6.3000003);
 assert.deepEqual(saved.native.allocatedCosts,{setup:1,work:2.1000001,coordination:3,repairs:0});
 db.prepare('INSERT INTO relay_codex_saved_replays VALUES(?,?,?,?)').run('owner','broken',43,'{');
 assert.deepEqual(u.overview(),replaySnapshot);
 const source=readFileSync(new URL('../src/oracle-service.mjs',import.meta.url),'utf8'),start=source.indexOf('function renderCodexSavings(usage){'),end=source.indexOf('\n`;',start);assert.ok(start>0&&end>start);
 class E{constructor(tag){this.tag=tag;this.textContent='';this.children=[];}append(...n){this.children.push(...n);}replaceChildren(...n){this.children=n;}}
 const nodes=new Map(),get=id=>{if(!nodes.has(id))nodes.set(id,new E('div'));return nodes.get(id);};
 const context={document:{createElement:tag=>new E(tag)},$:get,lastCodexUsage:'',input:failed};vm.createContext(context);vm.runInContext(source.slice(start,end)+'\nrenderCodexSavings(input);',context);
 const text=node=>[node.textContent,...node.children.map(text)].join('\n'),rendered=text(get('codex-savings-comparisons'));
 for(const label of['Task-model work:','Setup:','Coordination and reporting:','Full recorded total:','Savings excluded:'])assert.ok(rendered.includes(label),label);
 assert.ok(!rendered.includes('Whole-workflow Codex estimate:'));assert.ok(!rendered.includes('fewer estimated Standard credits'));
 context.input={state:'ready',...unavailable};vm.runInContext('renderCodexSavings(input)',context);
 const unavailableCard=text(get('codex-savings-comparisons'));
 assert.match(unavailableCard,/Whole-workflow Codex estimate: Unavailable/);
 assert.match(unavailableCard,/Full recorded total: Unavailable/);
 assert.doesNotMatch(unavailableCard,/128\.|Infinity|NaN|fewer estimated Standard credits/);
 assert.equal(text(get('codex-savings-headline')),'Rolling savings unavailable');
 context.input={state:'ready',...passed};vm.runInContext('renderCodexSavings(input)',context);
 assert.match(text(get('codex-savings-comparisons')),/Whole-workflow Codex estimate: 28\.4% more estimated Standard credits/);
 context.input={state:'ready',...replaySnapshot,runs:[],comparisons:[]};vm.runInContext('renderCodexSavings(input)',context);
 const replayCard=text(get('codex-savings-comparisons'));
 for(const label of['Saved case · Saved-case replay','Equally automated native','Picard workflow',
  'Recorded quality: Pass','Recorded quality: Fail','Setup:','Repairs:','Excluded from rolling savings',
  '6.1000001','6.2000002','Unique observed spend: 6.3000003'])assert.ok(replayCard.includes(label),label);
 assert.equal(text(get('codex-savings-headline')),'Rolling savings not yet measured');
 const workspace=admissionConsoleHtml(CONSOLE_HTML,{activationEnabled:true,workspaceEnabled:true});
 const publicWorkspace=admissionConsoleHtml(CONSOLE_HTML,{activationEnabled:true,workspaceEnabled:true,publicTestEnabled:true});
 const originalPreview=workspace.replace('</style>','.preview-banner{position:relative;z-index:3;padding:9px 24px;border-bottom:1px solid #303b3f;color:#dec387;font:13px system-ui}</style>').replace('<body>','<body><div class="preview-banner">Local preview · synthetic answers and metrics · no external AI calls</div>');
 assert.ok(Buffer.byteLength(CONSOLE_HTML)<=CONSOLE_MAX_BYTES,'console size limit');
 assert.ok(Buffer.byteLength(publicWorkspace)<=CONSOLE_MAX_BYTES,'complete admission console size limit');
 assert.ok(Buffer.byteLength(originalPreview)<=CONSOLE_MAX_BYTES,'original synthetic workspace preview size limit');
 db.close();s.close();console.log(JSON.stringify({passed:true,checks:['missing quality excluded','failed quality excluded','both pass eligible','full totals used','cost categories rendered','failed-row savings suppressed','owner isolation','console size','original preview size'],consoleBytes:Buffer.byteLength(CONSOLE_HTML),workspaceBytes:Buffer.byteLength(workspace),publicWorkspaceBytes:Buffer.byteLength(publicWorkspace),originalPreviewBytes:Buffer.byteLength(originalPreview),cap:CONSOLE_MAX_BYTES}));
}finally{assert.ok(dir.startsWith(join(tmpdir(),'savings-costs-')));try{rmSync(dir,{recursive:true,force:true});}catch{}}
