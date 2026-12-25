const {test}=require('node:test');
const assert=require('node:assert/strict');
const {createProbe,match,summarize,totalInput}=require('./prism-v0.4.2.js');
const endpoint='https://api.anthropic.com/v1/messages';
const mockSecret='sk-ant-FAKE-not-a-real-key';
const mockBody=JSON.stringify({model:'claude-haiku-4-5-20251001',system:'PRIVATE_SYSTEM',messages:[{role:'user',content:'PRIVATE_CHAT'}],tools:[{name:'private_tool',description:'PRIVATE_DESC'}]});
const init={method:'POST',headers:{'x-api-key':mockSecret},body:mockBody};
const events=[
 {type:'message_start',message:{model:'claude-haiku-4-5-20251001',usage:{input_tokens:10,cache_creation_input_tokens:1200,cache_read_input_tokens:0,cache_creation:{ephemeral_5m_input_tokens:1200,ephemeral_1h_input_tokens:0},output_tokens:3}}},
 {type:'content_block_delta',delta:{type:'thinking_delta',thinking:'PRIVATE_THINKING 你好😼',signature:'PRIVATE_SIGNATURE'}},
 {type:'ping'},
 {type:'message_delta',usage:{output_tokens:19}},
 {type:'message_delta',usage:{output_tokens:31}},
 {type:'message_stop'}
];
const raw=events.map(x=>`event: ${x.type}\r\ndata: ${JSON.stringify(x)}\r\n\r\n`).join('');
const bytes=new TextEncoder().encode(raw);
const tick=()=>new Promise(r=>setTimeout(r,0));
function streamResponse(){
 const stream=new ReadableStream({start(c){for(let i=0;i<bytes.length;i+=3)c.enqueue(bytes.slice(i,i+3));c.close();}});
 return new Response(stream,{headers:{'content-type':'text/event-stream'}});
}
async function consume(r){
 const reader=r.body.getReader();const d=new TextDecoder();let out='';
 for(;;){const x=await reader.read();if(x.done)break;out+=d.decode(x.value,{stream:true});}
 return out+d.decode();
}
test('exact request, promise and response preserved, split UTF-8 and cumulative counts',async()=>{
 let calls=0;const response=streamResponse(), promise=Promise.resolve(response);
 const scope={fetch(...args){calls++;assert.equal(this,scope);assert.equal(args[0],endpoint);assert.equal(args[1],init);return promise;}};
 const old=scope.fetch;const p=createProbe(scope);
 try{
 const result=scope.fetch(endpoint,init);assert.equal(result,promise);
 assert.equal(await result,response);
 assert.equal(await consume(response),raw);
 await tick();
 const r=p.snapshot().rows[0];assert.equal(calls,1);
 assert.equal(r.inputTotal,1210);assert.equal(r.usage.output_tokens,31);
 assert.equal(r.status,'complete');assert.equal(r.tools,1);assert.equal(r.messages,1);
 assert.equal(r.usage.ephemeral_5m_input_tokens,1200);
 assert.ok(!JSON.stringify(p.snapshot()).match(/PRIVATE_|sk-ant|private_tool/));
 }finally{p.stop();assert.equal(scope.fetch,old);}
});
test('non-stream JSON retains body and counts',async()=>{
 const response=new Response(JSON.stringify({model:'claude-test',content:[{text:'PRIVATE_CHAT'}],usage:{input_tokens:7,output_tokens:9}}),{headers:{'content-type':'application/json'}});
 const scope={fetch:()=>Promise.resolve(response)};const p=createProbe(scope);
 try {const res=await scope.fetch(endpoint,init);assert.equal(res,response);assert.equal((await res.json()).content[0].text,'PRIVATE_CHAT');await tick();assert.equal(p.snapshot().rows[0].inputTotal,7);assert.equal(p.snapshot().rows[0].status,'complete');assert.ok(!JSON.stringify(p.snapshot()).includes('PRIVATE_CHAT'));}finally{p.stop();}
});
test('strict origin/path and Request metadata-only; count_tokens ignored',()=>{
 assert.equal(match([endpoint,init]),true);
 for(const u of ['https://api.anthropic.com.evil/v1/messages','https://api.anthropic.com/v1/messages/count_tokens','https://evil.test/?q='+endpoint,'http://api.anthropic.com/v1/messages'])assert.equal(match([u,init]),false);
 const request=new Request(endpoint,init);assert.equal(match([request]),true);assert.equal(summarize([request]).bodyObserved,false);assert.equal(request.bodyUsed,false);
 assert.equal(totalInput({}),null);
});
test('stop and pause do not cause an additional request; unknown URLs unobserved',async()=>{
 let calls=0;const scope={fetch(){calls++;return Promise.resolve(new Response('ok'));}};
 const old=scope.fetch;const p=createProbe(scope);
 try{await scope.fetch('https://other.test/v1/messages',init);assert.equal(p.snapshot().rows.length,0);p.pause();await scope.fetch(endpoint,init);assert.equal(p.snapshot().rows.length,0);assert.equal(calls,2);
 p.resume();await scope.fetch(endpoint,init);assert.equal(p.snapshot().rows[0].status,'unsupported');}finally{p.stop();assert.equal(scope.fetch,old);}
});
test('cancel passes through once and does not drain upstream',async()=>{
 let cancelled=0;const stream=new ReadableStream({start(c){c.enqueue(new TextEncoder().encode('event: ping\ndata: {"type":"ping"}\n\n'));},cancel(){cancelled++;}});
 const response=new Response(stream,{headers:{'content-type':'text/event-stream'}});
 const scope={fetch:()=>Promise.resolve(response)};const p=createProbe(scope);
 try {const r=await scope.fetch(endpoint,init);const reader=r.body.getReader();await reader.read();await reader.cancel();assert.equal(cancelled,1);assert.equal(p.snapshot().rows[0].status,'cancelled');}finally{p.stop();}
});
test('same rejection and sync throw, no exception swallowed',async()=>{
 const error=new Error('PRIVATE_ERROR'), rejected=Promise.reject(error);
 let scope={fetch:()=>rejected};let p=createProbe(scope);
 try{const promise=scope.fetch(endpoint,init);assert.equal(promise,rejected);await assert.rejects(promise,e=>e===error);await tick();assert.equal(p.snapshot().rows[0].status,'network-error');assert.ok(!JSON.stringify(p.snapshot()).includes('PRIVATE_ERROR'));}finally{p.stop();}
 scope={fetch(){throw error;}};p=createProbe(scope);
 try{assert.throws(()=>scope.fetch(endpoint,init),e=>e===error);assert.equal(p.snapshot().rows[0].status,'network-error');}finally{p.stop();}
});
test('concurrent requests keep isolated usage',async()=>{
 const scope={fetch:(_,config)=>Promise.resolve(new Response(JSON.stringify({model:'claude-test',usage:{input_tokens:config.body.length,output_tokens:1}}),{headers:{'content-type':'application/json'}}))};
 const p=createProbe(scope);
 try{const [a,b]=await Promise.all([scope.fetch(endpoint,{...init,body:'{}'}),scope.fetch(endpoint,{...init,body:mockBody})]);await Promise.all([a.json(),b.json()]);await tick();assert.deepEqual(p.snapshot().rows.map(x=>x.inputTotal).sort((x,y)=>x-y),[2,mockBody.length]);}finally{p.stop();}
});
test('HTTP error and incomplete stream never reported complete',async()=>{
 const scope={fetch:()=>Promise.resolve(new Response('PRIVATE_ERROR',{status:429,headers:{'content-type':'application/json'}}))};const p=createProbe(scope);
 try{await scope.fetch(endpoint,init);assert.equal(p.snapshot().rows[0].status,'http-error');assert.equal(p.snapshot().rows[0].inputTotal,null);assert.ok(!JSON.stringify(p.snapshot()).includes('PRIVATE_ERROR'));}finally{p.stop();}
 const response=new Response('event: message_start\ndata: '+JSON.stringify(events[0])+'\n\n',{headers:{'content-type':'text/event-stream'}});
 const scope2={fetch:()=>Promise.resolve(response)};const p2=createProbe(scope2);
 try{await consume(await scope2.fetch(endpoint,init));await tick();assert.equal(p2.snapshot().rows[0].status,'partial');}finally{p2.stop();}
});
test('stop without output usage update remains partial',async()=>{
 const response=new Response([events[0],{type:'message_stop'}].map(e=>'data: '+JSON.stringify(e)+'\n\n').join(''),{headers:{'content-type':'text/event-stream'}});
 const scope={fetch:()=>Promise.resolve(response)};const p=createProbe(scope);
 try{await consume(await scope.fetch(endpoint,init));await tick();assert.equal(p.snapshot().rows[0].status,'partial');}finally{p.stop();}
});
test('stream byte limit releases observation without consuming extra data',async()=>{
 const chunk=new Uint8Array(2_000_001);chunk.fill(65);
 const response=new Response(new ReadableStream({start(c){c.enqueue(chunk);c.close();}}),{headers:{'content-type':'text/event-stream'}});
 const scope={fetch:()=>Promise.resolve(response)};const p=createProbe(scope);
 try{const r=await scope.fetch(endpoint,init);const reader=r.body.getReader();assert.equal((await reader.read()).value.byteLength,chunk.byteLength);assert.equal(p.snapshot().rows[0].status,'limit');assert.equal((await reader.read()).done,true);}finally{p.stop();}
});
test('pipeThrough TextDecoderStream captures SSE previously invisible',async()=>{
 const response=streamResponse();const scope={fetch:()=>Promise.resolve(response)};const p=createProbe(scope);
 try{
  const r=await scope.fetch(endpoint,init);
  const reader=r.body.pipeThrough(new TextDecoderStream()).getReader();let out='';
  for(;;){const x=await reader.read();if(x.done)break;out+=x.value;}
  assert.equal(out,raw);const row=p.snapshot().rows[0];assert.equal(row.status,'complete');assert.equal(row.inputTotal,1210);assert.equal(row.capturePath,'body');assert.ok(row.chunks>0);
 }finally{p.stop();}
});
test('async iteration captures and preserves bytes',async()=>{
 const response=streamResponse();const scope={fetch:()=>Promise.resolve(response)};const p=createProbe(scope);
 try{const r=await scope.fetch(endpoint,init);const dec=new TextDecoder();let out='';for await(const chunk of r.body)out+=dec.decode(chunk,{stream:true});out+=dec.decode();assert.equal(out,raw);assert.equal(p.snapshot().rows[0].status,'complete');}finally{p.stop();}
});
test('native response.text() consumption captured',async()=>{
 const response=streamResponse();const scope={fetch:()=>Promise.resolve(response)};const p=createProbe(scope);
 try{const r=await scope.fetch(endpoint,init);assert.equal(await r.text(),raw);await tick();const row=p.snapshot().rows[0];assert.equal(row.inputTotal,1210);assert.equal(row.capturePath,'text');assert.equal(row.status,'complete');}finally{p.stop();}
});
test('app-created response clone capture survives native clone',async()=>{
 const response=streamResponse();const scope={fetch:()=>Promise.resolve(response)};const p=createProbe(scope);
 try{const r=await scope.fetch(endpoint,init);const cloned=r.clone();const a=await consume(cloned);assert.equal(a,raw);assert.equal(await consume(r),raw);const row=p.snapshot().rows[0];assert.equal(row.status,'complete');assert.equal(row.inputTotal,1210);assert.equal(row.capturePath,'clone:body');}finally{p.stop();}
});
test('pause mid-stream leaves original client flow working',async()=>{
 const response=streamResponse();const scope={fetch:()=>Promise.resolve(response)};const p=createProbe(scope);
 try{const r=await scope.fetch(endpoint,init);const reader=r.body.getReader();const d=new TextDecoder();let out=d.decode((await reader.read()).value,{stream:true});p.pause();for(;;){const x=await reader.read();if(x.done)break;out+=d.decode(x.value,{stream:true});}out+=d.decode();assert.equal(out,raw);assert.equal(p.snapshot().rows[0].status,'paused');}finally{p.stop();}
});
test('no independent read when app has not consumed response',async()=>{
 let pulls=0;const stream=new ReadableStream({pull(c){pulls++;c.enqueue(new Uint8Array([65]));}}, {highWaterMark:0});
 const response=new Response(stream,{headers:{'content-type':'text/event-stream'}});
 const scope={fetch:()=>Promise.resolve(response)};const p=createProbe(scope);
 try{const r=await scope.fetch(endpoint,init);await tick();assert.equal(pulls,0);void r.body;await tick();assert.equal(pulls,0);const reader=r.body.getReader();assert.equal((await reader.read()).value[0],65);assert.equal(pulls,1);await reader.cancel();}finally{p.stop();}
});
test('Inspector metadata shows tool sizes and parameters but no body content by default',async()=>{
 const req={model:'claude-test',system:[{type:'text',text:'PRIVATE_SYSTEM',cache_control:{type:'ephemeral',ttl:'1h'}}],messages:[{role:'user',content:'PRIVATE_MESSAGE'},{role:'assistant',content:[{type:'thinking',thinking:'PRIVATE_THINKING',signature:'PRIVATE_SIGNATURE'}]}],tools:[{name:'tool_a',description:'PRIVATE_DESCRIPTION',input_schema:{type:'object',properties:{query:{type:'string'}}}}],thinking:{type:'enabled',budget_tokens:32000,display:'summarized'},max_tokens:64000,stream:true};
 const scope={fetch:()=>Promise.resolve(new Response('ok'))};const p=createProbe(scope);
 try{await scope.fetch(endpoint,{...init,body:JSON.stringify(req)});const row=p.inspect().rows[0];
 assert.equal(row.meta.systemChars,14);assert.equal(row.meta.roleCounts.user,1);assert.equal(row.meta.blockCounts.thinking,1);assert.equal(row.meta.toolList[0].name,'tool_a');assert.equal(row.meta.toolList[0].parameters,1);assert.equal(row.meta.parameters.thinking.budget_tokens,32000);assert.equal(row.meta.checkpoints.system,1);
 assert.equal(row.previewAvailable,false);assert.equal(p.preview(row.id),null);assert.ok(!JSON.stringify(p.inspect()).includes('PRIVATE_'));assert.equal(p.snapshot().rows[0].meta,undefined);
 }finally{p.stop();}
});
test('temporary preview is opt-in, redacts obvious credentials and signatures, not in diagnostics, clears on disable',async()=>{
 const req={model:'claude-test',system:'Safe text sk-ant-api03-FAKEFAKEFAKEFAKE',messages:[{role:'user',content:'Hello test'},{role:'assistant',content:[{type:'thinking',thinking:'SECRET_THINKING',signature:'SECRET_SIGNATURE'},{type:'image',source:{data:'SECRET_BASE64'}}]}],tools:[{name:'search',description:'Search docs',input_schema:{type:'object',properties:{query:{type:'string'}},extra:{api_key:'SECRET_KEY'}}}]};
 const scope={fetch:()=>Promise.resolve(new Response('ok'))};const p=createProbe(scope);
 try{p.enablePreview();await scope.fetch(endpoint,{...init,body:JSON.stringify(req)});const row=p.inspect().rows[0];assert.equal(row.previewAvailable,true);
 const preview=p.preview(row.id);assert.ok(preview.sections.system.includes('Safe text'));assert.ok(preview.sections.messages.includes('Hello test'));assert.ok(preview.sections.tools.includes('Search docs'));assert.ok(!JSON.stringify(preview).match(/FAKEFAKE|SECRET_/));assert.ok(!JSON.stringify(p.snapshot()).match(/Hello test|Safe text|Search docs/));
 p.clearPreviews();assert.equal(p.preview(row.id),null);assert.equal(p.inspect().previewEnabled,false);assert.equal(p.inspect().rows[0].previewAvailable,false);
 }finally{p.stop();}
});
test('temporary preview limits latest three records and pause clears them',async()=>{
 const scope={fetch:()=>Promise.resolve(new Response('ok'))};const p=createProbe(scope);
 try{p.enablePreview();for(let i=0;i<4;i++)await scope.fetch(endpoint,init);const r=p.inspect().rows;assert.equal(r.length,4);assert.deepEqual(r.map(x=>x.previewAvailable),[true,true,true,false]);p.pause();assert.equal(p.inspect().previewEnabled,false);assert.equal(p.preview(r[0].id),null);assert.ok(p.inspect().rows.every(x=>!x.previewAvailable));}finally{p.stop();}
});

const {costEntry,addCost,dayUTC,nextUTC,createLedger}=require('./prism-v0.4.2.js');
const baseRow={time:'2026-12-24T23:59:59.999Z',model:'claude-opus-4-6',status:'complete',usage:{input_tokens:1000,output_tokens:1000,cache_read_input_tokens:2000,cache_creation_input_tokens:3000,ephemeral_5m_input_tokens:1000,ephemeral_1h_input_tokens:2000}};
const near=(a,b)=>assert.ok(Math.abs(a-b)<1e-10,a+' != '+b);
test('UTC date switches exactly at midnight independent of machine timezone',()=>{
 assert.equal(dayUTC(Date.parse(baseRow.time)),'2026-12-24');
 assert.equal(dayUTC(nextUTC(Date.parse(baseRow.time))),'2026-12-25');
 assert.equal(nextUTC(Date.parse(baseRow.time)),Date.parse('2026-12-25T00:00:00Z'));
});
test('Opus usage prices cache reads and both TTLs without double count',()=>{
 const e=costEntry(baseRow);near(e.low,.05725);near(e.high,.05725);
 assert.equal(e.priced,1);assert.equal(e.input,6000);
 assert.equal(e.output,1000);assert.equal(e.day,'2026-12-24');
});
test('unknown cache TTL creates bounded estimate, unknown model/fast/partial not priced',()=>{
 const e=costEntry({...baseRow,usage:{...baseRow.usage,ephemeral_5m_input_tokens:0,ephemeral_1h_input_tokens:0}});
 near(e.low,.04975);near(e.high,.061);
 assert.equal(costEntry({...baseRow,model:'claude-unrecognized'}).unpriced,1);
 assert.equal(costEntry({...baseRow,speed:'fast'}).unpriced,1);
 assert.equal(costEntry({...baseRow,status:'partial'}).partial,1);
});
test('local fallback ledger aggregates model/day and contains no body or headers',async()=>{
 const l=createLedger({},()=>{});
 l.record({...baseRow,body:'PRIVATE_CHAT',headers:{'x-api-key':mockSecret}});
 l.record(baseRow);l.record({...baseRow,time:'2026-12-25T00:00:00Z'});
 await tick();const s=l.snapshot();
 assert.equal(s.state,'memory');assert.equal(s.rows.length,2);
 const first=s.rows.find(e=>e.day==='2026-12-24');assert.equal(first.count,2);near(first.low,.1145);
 assert.ok(!JSON.stringify(s).match(/PRIVATE_CHAT|sk-ant|headers/));
 l.stop();
});
test('Haiku threshold, geo uplift and cumulative usage',()=>{
 const u={input_tokens:100001,output_tokens:1000};
 near(costEntry({...baseRow,model:'claude-haiku-5-5',usage:u}).low,(100001*.1+1000*.5)*5/1e6);
 near(costEntry({...baseRow,inferenceGeo:'us'}).low,.05725*1.1);
 const e=addCost(costEntry(baseRow),costEntry(baseRow));near(e.low,.1145);assert.equal(e.count,2);
});
test('finalize records completed SSE exactly once, observer clear preserves independent ledger',async()=>{
 const response=streamResponse(), ledger=createLedger({}), scope={fetch:()=>Promise.resolve(response)};
 const p=createProbe(scope,()=>{},r=>ledger.record(r));
 try{await consume(await scope.fetch(endpoint,init));await tick();p.clear();await tick();
 assert.equal(ledger.snapshot().rows[0].count,1);assert.equal(ledger.snapshot().rows[0].priced,1);
 }finally{p.stop();ledger.stop();}
});

const {countText,emptyText,countVisible,visibleConversation,addText,costAnalogy,lengthAnalogy,floatingGeometry,createFloatingLayout}=require('./prism-v0.4.2.js');
test('milestone counts only visible role text, excludes system, tool results, images, thinking and hidden blocks',()=>{
 const history=[{role:'system',content:'秘密'}, {role:'user',content:[{type:'text',text:'你好 Hello world'},{type:'tool_result',content:'SHOULD NOT COUNT'},{type:'image',source:{data:'abc'}}]}, {role:'assistant',content:[{type:'thinking',thinking:'秘密'},{type:'text',text:'中文 one'},{type:'tool_use',input:{text:'NOT VISIBLE'}}]}];
 assert.deepEqual(visibleConversation(history),{user:{han:2,latin:2,other:0},assistant:{han:2,latin:1,other:0}});
 assert.deepEqual(countVisible('Hello world!'),{han:0,latin:2,other:0});
});
test('stream word counts survive split deltas without storing text',()=>{
 const state=emptyText();for(const p of ['He','llo',' wo','rld','你好','！','it’s',' fine'])countText(state,p);
 assert.deepEqual(state,{han:2,latin:4,other:0,inWord:true});
});
test('milestone reads fresh request history, adds current visible SSE answer once, never reasoning',async()=>{
 const body=JSON.stringify({model:'claude-opus-4-6',system:'DO NOT COUNT',messages:[{role:'user',content:'你好 hello'},{role:'assistant',content:[{type:'text',text:'此前 answer'},{type:'thinking',thinking:'ignore this'}]},{role:'user',content:[{type:'tool_result',content:'ignore this text'},{type:'text',text:'再来'}]}]});
 const ev=[{type:'message_start',message:{model:'claude-opus-4-6',usage:{input_tokens:10,output_tokens:1}}},{type:'content_block_start',index:0,content_block:{type:'text',text:''}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'Good'}},{type:'content_block_delta',index:0,delta:{type:'text_delta',text:'bye 世界'}},{type:'content_block_delta',index:1,delta:{type:'thinking_delta',thinking:'NO EXTRA WORDS'}},{type:'content_block_stop',index:0},{type:'message_delta',usage:{output_tokens:10}},{type:'message_stop'}];
 const stream=ev.map(e=>'data: '+JSON.stringify(e)+'\n\n').join('');
 const scope={fetch:()=>Promise.resolve(new Response(stream,{headers:{'content-type':'text/event-stream'}}))};
 const p=createProbe(scope);
 try{
  const args={method:'POST',body};
  for(let i=0;i<2;i++){await consume(await scope.fetch(endpoint,args));await tick();}
  const rows=p.snapshot().rows;assert.equal(rows.length,2);
  for(const r of rows){
    assert.deepEqual(r.conversation,{user:{han:4,latin:1,other:0},assistant:{han:2,latin:1,other:0}});
    assert.deepEqual(r.visibleOutput,{han:2,latin:1,other:0});
    assert.deepEqual(addText(r.conversation.assistant,r.visibleOutput),{han:4,latin:2,other:0});
    assert.equal(r.status,'complete');
  }
  assert.ok(!JSON.stringify(p.snapshot()).match(/GOODBYE|ignore this|此前|你好|世界|DO NOT COUNT/i));
 }finally{p.stop();}
});
test('JSON output counts only visible content blocks',async()=>{
 const response=new Response(JSON.stringify({model:'claude-opus-4-6',usage:{input_tokens:2,output_tokens:5},content:[{type:'text',text:'hello 世界'},{type:'thinking',thinking:'ignore me'}]}),{headers:{'content-type':'application/json'}});
 const scope={fetch:()=>Promise.resolve(response)},p=createProbe(scope);
 try{await (await scope.fetch(endpoint,init)).json();await tick();
 assert.deepEqual(p.snapshot().rows[0].visibleOutput,{han:2,latin:1,other:0});}finally{p.stop();}
});
test('cost analogies use observed priced total and represent uncertain ranges',()=>{
 assert.equal(costAnalogy({priced:0,low:0,high:0}),null);
 assert.match(costAnalogy({priced:1,low:5.24,high:5.24}),/咖啡/);
 assert.match(costAnalogy({priced:1,low:2,high:4}),/矿泉水.*咖啡/);
 assert.match(costAnalogy({priced:1,low:.02,high:.02}),/不到/);
 assert.equal(lengthAnalogy(38420,'han'),'一部短篇小说');
 assert.equal(lengthAnalogy(40000,'latin'),'一部长篇小说');
});
test('floating layout remains inside viewport at corners, in landscape and when keyboard reduces height',()=>{
 for(const view of [{left:0,top:0,width:390,height:844},{left:0,top:0,width:844,height:390},{left:20,top:30,width:340,height:260}]){
   for(const pos of [{x:0,y:0},{x:1,y:1},{x:.5,y:.5},{x:1,y:0}]){
     const b={width:103,height:38};const g=floatingGeometry(view,b,pos);
     assert.ok(g.x>=view.left+8&&g.x+b.width<=view.left+view.width-8+.001);
     assert.ok(g.y>=view.top+8&&g.y+b.height<=view.top+view.height-8+.001);
     assert.ok(g.panelX>=view.left+8&&g.panelX+g.panelWidth<=view.left+view.width-8+.001);
     const py=g.side==='below'?g.y+b.height+g.gap:g.y-g.gap-g.panelHeight;
     assert.ok(py>=view.top+8-.001&&py+g.panelHeight<=view.top+view.height-8+.001);
   }
 }
});
test('drag saves normalized local position, suppresses drag-click, allows next tap, and removes listeners',()=>{
 const map=new Map(),saved=new Map();
 const fakeTarget={addEventListener(n,fn){map.set(n,fn);},removeEventListener(n){map.delete(n);}};
 const scope={innerWidth:390,innerHeight:844,addEventListener(){},removeEventListener(){},localStorage:{getItem:k=>saved.get(k)??null,setItem:(k,v)=>saved.set(k,v)}};
 const host={style:{}},panel={style:{}},badge={...fakeTarget,getBoundingClientRect:()=>({width:100,height:38}),setPointerCapture(){}};
 const l=createFloatingLayout(scope,host,badge,panel);
 try{
  const old=parseFloat(host.style.left);map.get('pointerdown')({pointerId:1,button:0,isPrimary:true,clientX:old+5,clientY:100});
  map.get('pointermove')({pointerId:1,clientX:old-85,clientY:300,cancelable:true,preventDefault(){}});
  map.get('pointerup')({pointerId:1});
  assert.ok(parseFloat(host.style.left)<old);assert.ok(saved.has('prism.position.v1'));
  let blocked=false;map.get('click')({preventDefault(){},stopImmediatePropagation(){blocked=true;}});assert.ok(blocked);
  blocked=false;map.get('pointerdown')({pointerId:2,button:0,isPrimary:true,clientX:100,clientY:100});map.get('pointerup')({pointerId:2});map.get('click')({preventDefault(){},stopImmediatePropagation(){blocked=true;}});assert.equal(blocked,false);
 }finally{l.stop();assert.equal(map.size,0);}
});

const {webcrypto}=require('node:crypto');
function localStorageMock(){
 const values=new Map();return {get length(){return values.size;},key:i=>[...values.keys()][i]??null,getItem:k=>values.get(k)??null,setItem:(k,v)=>values.set(k,String(v)),removeItem:k=>values.delete(k),values};
}
// Minimal async IDB simulator. It supports transaction completion/abort and atomic legacy moves.
function fakeEncryptedIDB(initial=[],options={}){
 const stores={daily:new Map(initial.map(e=>[e.key,e])),keys:new Map(),encrypted:new Map()};
 const fail=()=>options.failWrites;
 const db={objectStoreNames:{contains:n=>n in stores},createObjectStore:n=>{stores[n]=new Map();},close(){},transaction(names,mode){
  names=Array.isArray(names)?names:[names];let pending=0,finished=false,scheduled=false;const staged=[];
  const tx={error:null,abort(){if(finished)return;finished=true;tx.error={name:"AbortError"};queueMicrotask(()=>tx.onabort?.());},objectStore(n){
   const map=stores[n];if(!map)throw Error("missing store");return {
    getAll(){return request(()=>[...map.values()]);},
    get(k){return request(()=>map.get(k));},
    put(v){return request(()=>{if(n==="encrypted"&&fail()){finished=true;tx.error={name:"QuotaExceededError"};queueMicrotask(()=>tx.onabort?.());return;}staged.push(()=>map.set(n==="daily"?v.key:v.id,v));});},
    delete(k){return request(()=>staged.push(()=>map.delete(k)));}
   };
  }};
  function complete(){if(finished||pending||scheduled)return;scheduled=true;queueMicrotask(()=>{scheduled=false;if(finished||pending)return;finished=true;for(const f of staged)f();tx.oncomplete?.();});}
  function request(fn){
   pending++;const req={};queueMicrotask(()=>{if(finished)return;try{req.result=fn();if(!finished)req.onsuccess?.();}catch(e){req.error=e;req.onerror?.();tx.abort();}finally{pending--;complete();}});return req;
  }
  complete();return tx;
 }};
 return {open(){const req={result:db};queueMicrotask(()=>req.onsuccess?.());return req;},stores,options};
}
async function settleUntil(test,timeout=2500){
 const end=Date.now()+timeout;while(Date.now()<end){if(test())return;await new Promise(r=>setTimeout(r,5));}assert.fail("condition timed out");
}
test('non-extractable AES-GCM ledger persisted encrypted and restored on restart',async()=>{
 const ls=localStorageMock(),idb=fakeEncryptedIDB(),scope={crypto:webcrypto,localStorage:ls,indexedDB:idb};
 const l=createLedger(scope);await settleUntil(()=>l.snapshot().storage.encrypted);
 l.record(baseRow);await settleUntil(()=>l.snapshot().storage.unsaved===0&&idb.stores.encrypted.size===1);
 assert.equal(l.snapshot().rows[0].count,1);
 assert.equal(idb.stores.keys.values().next().value.key.extractable,false);
 const ciphertext=JSON.stringify([...idb.stores.encrypted.values()]);
 assert.ok(!/claude|input|2026-12-24|output|cache/.test(ciphertext));
 assert.equal(idb.stores.daily.size,0);assert.equal(ls.length,0);l.stop();
 const re=createLedger(scope);await settleUntil(()=>re.snapshot().storage.encrypted&&re.snapshot().rows.length===1);
 assert.equal(re.snapshot().rows[0].count,1);near(re.snapshot().rows[0].low,.05725);re.stop();
});
test('migrates old database and plaintext fallback, deletes only after encrypted commit, no duplicates after restart',async()=>{
 const old=costEntry(baseRow),ls=localStorageMock(),idb=fakeEncryptedIDB([old]),scope={crypto:webcrypto,localStorage:ls,indexedDB:idb};
 ls.setItem('prism-cost-fallback-v1:old-shard',JSON.stringify([old]));
 const l=createLedger(scope);await settleUntil(()=>l.snapshot().storage.encrypted&&idb.stores.encrypted.size===2);
 assert.equal(l.snapshot().rows[0].count,2);assert.equal(idb.stores.daily.size,0);assert.equal(ls.length,0);l.stop();
 const next=createLedger(scope);await settleUntil(()=>next.snapshot().storage.encrypted&&next.snapshot().rows.length===1);
 assert.equal(next.snapshot().rows[0].count,2);next.stop();
});
test('database unavailable before key load: no plaintext write even when localStorage works',async()=>{
 const ls=localStorageMock(),scope={crypto:webcrypto,localStorage:ls,get indexedDB(){throw {name:'SecurityError'};}};
 const l=createLedger(scope);l.record(baseRow);await tick();
 assert.equal(ls.length,0);assert.equal(l.snapshot().storage.encrypted,false);assert.equal(l.snapshot().storage.unsaved,1);assert.equal(l.snapshot().rows[0].count,1);l.stop();
});
test('after key load write failure uses encrypted backup only and restart reads it once',async()=>{
 const ls=localStorageMock(),opts={failWrites:false},idb=fakeEncryptedIDB([],opts),scope={crypto:webcrypto,localStorage:ls,indexedDB:idb};
 const l=createLedger(scope);await settleUntil(()=>l.snapshot().storage.encrypted);opts.failWrites=true;
 l.record(baseRow);await settleUntil(()=>l.snapshot().storage.unsaved===0&&ls.length===1);
 assert.equal(l.snapshot().rows[0].count,1);assert.ok(ls.key(0).startsWith('prism-cost-secure-v1:'));
 assert.ok(!/claude|input|2026-12-24|output|cache/.test(ls.getItem(ls.key(0))));l.stop();
 opts.failWrites=false;const reopened=createLedger(scope);await settleUntil(()=>reopened.snapshot().storage.encrypted&&reopened.snapshot().rows.length===1);
 assert.equal(reopened.snapshot().rows[0].count,1);reopened.stop();
});
test('authenticated encryption rejects tampered ledger ciphertext rather than counting invented values',async()=>{
 const ls=localStorageMock(),idb=fakeEncryptedIDB(),scope={crypto:webcrypto,localStorage:ls,indexedDB:idb};
 const l=createLedger(scope);await settleUntil(()=>l.snapshot().storage.encrypted);
 l.record(baseRow);await settleUntil(()=>idb.stores.encrypted.size===1&&l.snapshot().storage.unsaved===0);l.stop();
 const record=idb.stores.encrypted.values().next().value;const old=record.cipher;record.cipher=(old[0]==="A"?"B":"A")+old.slice(1);
 const reopened=createLedger(scope);await settleUntil(()=>reopened.snapshot().storage.error?.phase==="decrypt");
 assert.equal(reopened.snapshot().rows.length,0);reopened.stop();
});
