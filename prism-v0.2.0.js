/* Prism Inspector v0.2.0 — local Anthropic Messages observatory.
 * No extra network calls, no header capture, no persistent storage; optional temporary request previews.
 * Experimental: observes demand-driven response.body flow (including pipeThrough / async iteration).
 */
(function (root) {
  "use strict";
  const VERSION = "0.2.0";
  const SLOT = Symbol.for("prism.probe.v0.1");
  const MAX_BODY = 2_000_000, MAX_STREAM = 2_000_000, MAX_EVENT = 262_144;
  const MAX_RECORDS = 40, MAX_ACTIVE = 8, TIMEOUT = 180_000;
  const isCount = n => Number.isSafeInteger(n) && n >= 0;
  const modelName = v => typeof v === "string" && /^claude-[a-z0-9-]{1,100}$/.test(v) ? v : null;
  const keys = ["input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens"];
  function mergeUsage(dest, src) {
    if (!src || typeof src !== "object") return;
    for (const k of keys) if (isCount(src[k])) dest[k] = src[k];
    const sub = src.cache_creation;
    if (sub && typeof sub === "object") {
      for (const k of ["ephemeral_5m_input_tokens","ephemeral_1h_input_tokens"])
        if (isCount(sub[k])) dest[k] = sub[k];
    }
  }
  function totalInput(u) {
    if (!isCount(u.input_tokens)) return null;
    return u.input_tokens + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0);
  }
  function match(args) {
    const [input, init] = args;
    const url = typeof input === "string" ? input : input instanceof URL ? input.href :
      input instanceof Request ? input.url : null;
    if (!url) return false;
    const u = new URL(url, root.location?.href);
    const method = init?.method ?? (input instanceof Request ? input.method : "GET");
    return u.origin === "https://api.anthropic.com" && !u.username && !u.password &&
      u.pathname === "/v1/messages" && String(method).toUpperCase() === "POST";
  }
  const PREVIEW_TTL = 5 * 60 * 1000, PREVIEW_ROWS = 3, PREVIEW_MAX = 500_000;
  const secretKey = key => /^(?:authorization|proxyauthorization|xapikey|apikey|accesskeyid|secretaccesskey|awsaccesskeyid|awssecretaccesskey|awssessiontoken|securitytoken|sessiontoken|accesstoken|refreshtoken|token|password|passwd|secret|clientsecret|credentials?|cookie|setcookie|signature|data|base64|database64|privatekey|redactedthinking|thinking)$/i.test(String(key).replace(/[^a-z0-9]/gi,""));
  function scrubText(value) {
    return String(value)
      .replace(/\b(?:sk-ant-[A-Za-z0-9_-]{8,}|sk-[A-Za-z0-9_-]{12,}|(?:AKIA|ASIA)[A-Z0-9]{16}|gh[pousr]_[A-Za-z0-9]{15,}|github_pat_[A-Za-z0-9_]{15,})\b/g,"[redacted credential]")
      .replace(/\bBearer\s+[^\s,;"']+/gi,"Bearer [redacted]")
      .replace(/\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g,"[redacted JWT]")
      .replace(/((?:api[_ -]?key|password|secret|access[_ -]?token)\s*[:=]\s*["']?)[^\s,;"']+/gi,"$1[redacted]");
  }
  function identifier(v) {
    return typeof v === "string" && /^[a-zA-Z0-9_.:-]{1,128}$/.test(v) &&
      scrubText(v) === v ? v : null;
  }
  const numberParam = v => typeof v === "number" && Number.isFinite(v) ? v : null;
  const textSize = v => typeof v === "string" ? v.length : 0;
  function objectSize(v) {
    try { return JSON.stringify(v)?.length ?? 0; } catch { return null; }
  }
  function cacheMeta(v) {
    if (v == null || typeof v !== "object") return null;
    return {type:v.type === "ephemeral" ? "ephemeral" : "other",ttl:v.ttl === "1h" ? "1h" : v.ttl === "5m" ? "5m" : null};
  }
  function paramsFor(p) {
    const q = {};
    for (const key of ["max_tokens","temperature","top_p","top_k"]) {
      const n = numberParam(p[key]); if(n !== null) q[key] = n;
    }
    if(typeof p.stream === "boolean")q.stream=p.stream;
    if(p.thinking && typeof p.thinking==="object") {
      q.thinking = {};
      if(["enabled","disabled","adaptive"].includes(p.thinking.type))q.thinking.type=p.thinking.type;
      if(isCount(p.thinking.budget_tokens))q.thinking.budget_tokens=p.thinking.budget_tokens;
      if(["summarized","omitted","full"].includes(p.thinking.display))q.thinking.display=p.thinking.display;
    }
    if(["low","medium","high","xhigh","max"].includes(p.output_config?.effort))q.effort=p.output_config.effort;
    if(["low","medium","high","xhigh","max"].includes(p.effort))q.effort=p.effort;
    if(p.tool_choice && typeof p.tool_choice==="object"){
      q.tool_choice={type:["auto","any","tool","none"].includes(p.tool_choice.type)?p.tool_choice.type:"other"};
      if(typeof p.tool_choice.disable_parallel_tool_use==="boolean")q.tool_choice.disable_parallel_tool_use=p.tool_choice.disable_parallel_tool_use;
    }
    if(cacheMeta(p.cache_control))q.cache_control=cacheMeta(p.cache_control);
    if(["auto","standard_only","priority","standard","flex"].includes(p.service_tier))q.service_tier=p.service_tier;
    return q;
  }
  function describeRequest(p) {
    const sys = typeof p.system === "string" ? [{type:"text",text:p.system}] : Array.isArray(p.system) ? p.system : [];
    const messages = Array.isArray(p.messages) ? p.messages : [];
    const roles = {user:0,assistant:0,system:0,other:0};
    const blocks = {};
    const types = new Set(["text","thinking","redacted_thinking","tool_use","tool_result","image","document","server_tool_use","web_search_tool_result","search_result","tool_reference"]);
    const checkpoints = {tools:0,system:0,messages:0};
    for(const m of messages) {
      const role = ["user","assistant","system"].includes(m?.role) ? m.role : "other";
      roles[role]++;
      const parts = typeof m?.content === "string" ? [{type:"text"}] : Array.isArray(m?.content) ? m.content : [];
      for (const b of parts) {
        const type = types.has(b?.type) ? b.type : "other";
        blocks[type] = (blocks[type] ?? 0)+1;
        if(cacheMeta(b?.cache_control))checkpoints.messages++;
      }
    }
    for(const b of sys)if(cacheMeta(b?.cache_control))checkpoints.system++;
    const ts = Array.isArray(p.tools)?p.tools:[];
    for(const t of ts)if(cacheMeta(t?.cache_control))checkpoints.tools++;
    const toolList = ts.slice(0,150).map((t,index)=>({
      index, name:identifier(t?.name)??("(tool "+(index+1)+")"),
      descriptionChars:textSize(t?.description),
      schemaChars:t?.input_schema ? objectSize(t.input_schema) : null,
      definitionChars:objectSize(t),
      parameters:t?.input_schema?.properties && typeof t.input_schema.properties==="object"?Object.keys(t.input_schema.properties).length:null,
      cache:cacheMeta(t?.cache_control)
    }));
    return {modelRequested:modelName(p.model),systemBlocks:sys.length,systemChars:sys.reduce((n,b)=>n+textSize(b?.text),0),
      messageChars:objectSize(p.messages),toolChars:objectSize(p.tools),roleCounts:roles,blockCounts:blocks,
      checkpoints,toolList,toolListTruncated:ts.length>150,parameters:paramsFor(p)};
  }
  // The request inspector is opt-in. Only a bounded, scrubbed representation
  // of selected body fields is retained. Free text may still contain private data.
  function makePreview(p) {
    let budget=PREVIEW_MAX-20_000, nodes=20_000, truncated=false;
    function walk(v, depth=0) {
      if(--nodes<0 || budget<=0 || depth>14) { truncated=true; return "[preview limit]"; }
      if(v===null || typeof v==="boolean" || typeof v==="number") {budget-=16;return v;}
      if(typeof v==="string") {
        const cap=Math.min(40_000,Math.max(0,budget-100));
        const clipped=v.length>cap;
        if(clipped)truncated=true;
        const x=scrubText(v.slice(0,cap));
        budget-=x.length+32;
        return clipped?x+"… [truncated]":x;
      }
      if(Array.isArray(v)) {
        const out=[];
        for(let i=0;i<v.length&&i<500;i++){if(budget<=0||nodes<=0){truncated=true;break;}out.push(walk(v[i],depth+1));}
        if(out.length<v.length)truncated=true;
        return out;
      }
      if(v&&typeof v==="object"){
        if(["image","document","redacted_thinking"].includes(v.type))return {type:v.type,content:"[attachment / protected block omitted]"};
        // Suppress generated internal reasoning and its signatures.
        if(v.type==="thinking")return {type:"thinking",content:"[thinking and signature omitted]"};
        const out=Object.create(null);
        let i=0;
        for(const key of Object.keys(v)){
          if(++i>300||budget<=0||nodes<=0){truncated=true;break;}
          const safeKey=scrubText(key.slice(0,128));
          budget-=safeKey.length+10;
          if(secretKey(key)||safeKey!==key){out["[redacted field "+i+"]"]="[omitted]";continue;}
          out[safeKey]=walk(v[key],depth+1);
        }
        return out;
      }
      return null;
    }
    const sections=Object.create(null);
    // Tools and system are first, messages use remaining budget.
    for(const key of ["system","tools","messages"]){
      if(!Object.hasOwn(p,key)){sections[key]="(not present)";continue;}
      if(budget<=0||nodes<=0){sections[key]="[preview limit]";truncated=true;continue;}
      const obj=walk(p[key]);
      let text=JSON.stringify(obj,null,2);
      const available=Math.max(0,PREVIEW_MAX-Object.values(sections).reduce((n,x)=>n+x.length,0)-100);
      if(text.length>available){text=text.slice(0,available)+"\n[preview truncated]";truncated=true;}
      sections[key]=text;
    }
    return {sections,truncated};
  }

  function summarize(args, detailed=false) {
    // Never read or clone a Request body or inspect headers.
    const b = args[1]?.body;
    const out = {model:null,tools:null,messages:null,systemPresent:null,bodyObserved:false,requestBytes:null,meta:null,preview:null};
    if (typeof b === "string" && b.length <= MAX_BODY) {
      try {
        const p = JSON.parse(b);
        if (!p || typeof p !== "object" || Array.isArray(p)) return out;
        out.model = modelName(p.model);
        out.tools = Array.isArray(p.tools) ? p.tools.length : p.tools == null ? 0 : null;
        out.messages = Array.isArray(p.messages) ? p.messages.length : null;
        out.systemPresent = p.system != null;
        out.bodyObserved = true;
        out.requestBytes=new TextEncoder().encode(b).byteLength;
        out.meta=describeRequest(p);
        if(detailed)out.preview=makePreview(p);
      } catch { /* unsupported body */ }
    }
    return out;
  }
  function sse(onEvent, onLimit) {
    const decoder = new TextDecoder();
    let line = "", lines = [], size = 0, total = 0, ended = false, swallowLF = false;
    function dispatch() {
      if (!lines.length) { size = 0; return; }
      const data = lines.join("\n");
      lines = []; size = 0;
      try { onEvent(JSON.parse(data)); } catch { /* malformed/unknown; never log content */ }
    }
    function processLine() {
      if (!line) dispatch();
      else if (line.startsWith("data:")) {
        const data = line.slice(5).replace(/^ /, "");
        size += data.length + 1;
        if (size > MAX_EVENT) return limit();
        lines.push(data);
      }
      line = "";
    }
    function limit() {
      if (ended) return;
      ended = true; line = ""; lines = []; onLimit();
    }
    function scan(s) {
      for (const c of s) {
        if (ended) break;
        if (swallowLF) { swallowLF = false; if (c === "\n") continue; }
        if (c === "\r" || c === "\n") { processLine(); swallowLF = c === "\r"; }
        else { line += c; if (line.length > MAX_EVENT) limit(); }
      }
    }
    return {
      feed(chunk) {
        if (ended || !(chunk instanceof Uint8Array)) return;
        total += chunk.byteLength;
        if (total > MAX_STREAM) return limit();
        scan(decoder.decode(chunk, {stream:true}));
      },
      end() { if (!ended) { scan(decoder.decode()); if (!ended && line) processLine(); if (!ended) dispatch(); ended = true; } },
      stop() { ended = true; line = ""; lines = []; }
    };
  }

  function createProbe(scope, onChange = () => {}) {
    const previous = scope.fetch;
    if (typeof previous !== "function") throw new Error("Fetch unavailable");
    let enabled = true, dead = false, sequence = 0, skipped = 0, records = [];
    let previewUntil=0, previewTimer=null;
    const previews=new Map();
    const active = new Set();
    let dirty = false;
    function notify() {
      if (dirty || dead) return;
      dirty = true;
      // UI updates are coalesced; no promise on the chat's control path awaits the observer.
      queueMicrotask(() => { dirty = false; if (!dead) try { onChange(); } catch {} });
    }
    function clearPreviews() {
      clearTimeout(previewTimer);previewTimer=null;previewUntil=0;previews.clear();notify();
    }
    function enablePreview() {
      clearPreviews();
      previewUntil=Date.now()+PREVIEW_TTL;
      previewTimer=setTimeout(clearPreviews,PREVIEW_TTL);
      notify();
    }
    function preview(id) {
      if(!previewUntil)return null;
      if(Date.now()>=previewUntil){clearPreviews();return null;}
      return previews.get(id)??null;
    }
    function rowView(r, detailed) {
      return {id:r.id,time:r.time,model:r.model,tools:r.tools,messages:r.messages,
        systemPresent:r.systemPresent,bodyObserved:r.bodyObserved,requestBytes:r.requestBytes,status:r.status,
        transport:r.transport,http:r.http,events:r.events,capturePath:r.capturePath,chunks:r.chunks,bytes:r.bytes,
        usage:{...r.usage},inputTotal:totalInput(r.usage),durationMs:r.durationMs,
        firstEventMs:r.firstEventMs,firstTextMs:r.firstTextMs,stopReason:r.stopReason,serviceTier:r.serviceTier,
        ...(detailed ? {meta:r.meta,previewAvailable:previewUntil>Date.now()&&previews.has(r.id)} : {})};
    }
    function snapshot() {
      return {version:VERSION,enabled,attached:!dead&&scope.fetch===wrapped,skipped,
        rows:records.map(r=>rowView(r,false))};
    }
    function inspect() {
      return {...snapshot(),previewEnabled:previewUntil>Date.now(),previewUntil,
        rows:records.map(r=>rowView(r,true))};
    }
    function finalize(t, state) {
      if (!active.has(t)) return;
      active.delete(t); clearTimeout(t.timer);
      t.parser?.stop();
      try { t.cleanup?.(); } catch {}
      t.row.status = state;
      t.row.durationMs = Math.max(0, Math.round(performance.now() - t.started));
      notify();
    }
    const goodUsage = t => isCount(t.row.usage.input_tokens) && isCount(t.row.usage.output_tokens);
    function event(t, e) {
      if (!active.has(t) || !e || typeof e !== "object") return;
      const r = t.row;
      r.events++;
      if(r.firstEventMs===null)r.firstEventMs=Math.round(performance.now()-t.started);
      if(e.type==="content_block_delta"&&e.delta?.type==="text_delta"&&r.firstTextMs===null)r.firstTextMs=Math.round(performance.now()-t.started);
      if (e.type === "message_start") {
        r.model = modelName(e.message?.model) ?? r.model;
        mergeUsage(r.usage, e.message?.usage);
        r.serviceTier=identifier(e.message?.usage?.service_tier);
      } else if (e.type === "message_delta") {
        mergeUsage(r.usage, e.usage);
        if(["end_turn","max_tokens","stop_sequence","tool_use","pause_turn","refusal","model_context_window_exceeded"].includes(e.delta?.stop_reason))r.stopReason=e.delta.stop_reason;
        if (isCount(e.usage?.output_tokens)) t.finalOutputSeen = true;
      } else if (e.type === "message_stop") {
        finalize(t, goodUsage(t) && t.finalOutputSeen ? "complete" : "partial");
      } else if (e.type === "error") {
        finalize(t, "api-error");
      }
      notify();
    }
    function observeJSON(t, response) {
      const original = response.json;
      if (typeof original !== "function") return finalize(t, "unsupported");
      function observedJSON(...args) {
        const p = Reflect.apply(original, this, args);
        if (this === response && active.has(t)) {
          void p.then(value => {
            if (!active.has(t)) return;
            try {
              t.row.model = modelName(value?.model) ?? t.row.model;
              mergeUsage(t.row.usage, value?.usage);
              t.row.firstEventMs=Math.round(performance.now()-t.started);
              t.row.serviceTier=identifier(value?.usage?.service_tier);
              if(["end_turn","max_tokens","stop_sequence","tool_use","pause_turn","refusal","model_context_window_exceeded"].includes(value?.stop_reason))t.row.stopReason=value.stop_reason;
              finalize(t, goodUsage(t) ? "complete" : "partial");
            } catch { finalize(t, "partial"); }
          }, () => finalize(t, "partial")).catch(() => {});
        }
        return p;
      }
      const prevJSON = Object.getOwnPropertyDescriptor(response,"json");
      try { Object.defineProperty(response, "json", {configurable:true, writable:true, value:observedJSON}); }
      catch { return finalize(t, "unsupported"); }
      t.cleanup = () => { if (response.json === observedJSON) prevJSON ? Object.defineProperty(response,"json",prevJSON) : delete response.json; };
    }
    function observeSSE(t, response) {
      t.parser = sse(e => event(t,e), () => finalize(t,"limit"));
      // Each observed Response exposes a lazy, demand-driven pass-through body.
      // Unlike clone()/tee(), this does not independently consume the network stream.
      // The SDK can use getReader, pipeThrough, pipeTo, or async iteration.
      const seen = new WeakSet();
      let owner = null;
      function claim(branch, method) {
        if (!active.has(t)) return false;
        if (owner === null) {
          owner = branch;
          t.row.capturePath = branch.clone ? "clone:" + method : method;
          notify();
        }
        return owner === branch;
      }
      function feed(branch, bytes) {
        if (!active.has(t) || !claim(branch,"body")) return;
        try {
          if (bytes instanceof Uint8Array) {
            t.row.chunks++; t.row.bytes += bytes.byteLength;
            t.parser.feed(bytes);
          }
        } catch { finalize(t,"partial"); }
      }
      function finish(branch, status) {
        if (!active.has(t) || owner !== branch) return;
        try { if (status === "partial") t.parser.end(); }
        catch {}
        if (active.has(t)) finalize(t,status);
      }
      function attach(res, isClone = false) {
        if (!res || seen.has(res)) return;
        seen.add(res);
        const branch = {clone:isClone};
        let slot = res, desc;
        while (slot && !(desc = Object.getOwnPropertyDescriptor(slot,"body"))) slot = Object.getPrototypeOf(slot);
        if (!desc) throw new Error("Body descriptor unavailable");
        const nativeBody = () => typeof desc.get === "function" ? Reflect.apply(desc.get,res,[]) : desc.value;
        const firstBody = nativeBody();
        if (!firstBody || firstBody.locked || typeof firstBody.getReader !== "function") throw new Error("Body unavailable");
        let exposed = null, reader = null;
        const originalClone = res.clone;
        // Resolve native body lazily: native clone() can change the underlying
        // body into a different stream before consumption begins.
        function acquire() {
          if (!reader) { reader = nativeBody().getReader(); }
          return reader;
        }
        function release() {
          if (reader) try { reader.releaseLock(); } catch {}
          reader = null;
        }
        function wrapBody() {
          if (!exposed) {
            exposed = new ReadableStream({
              async pull(controller) {
                try {
                  claim(branch,"body");
                  const result = await acquire().read();
                  if (result.done) {
                    finish(branch,"partial"); release(); controller.close(); return;
                  }
                  feed(branch,result.value);
                  controller.enqueue(result.value);
                } catch (err) {
                  finish(branch,"partial"); release();
                  try { controller.error(err); } catch {}
                }
              },
              async cancel(reason) {
                claim(branch,"body");
                try { return await acquire().cancel(reason); }
                finally { finish(branch,"cancelled"); release(); }
              }
            }, {highWaterMark:0});
          }
          return exposed;
        }
        function install(name, value) {
          try { Object.defineProperty(res,name,{configurable:true,writable:true,value}); return true; }
          catch { return false; }
        }
        // Native text()/arrayBuffer() may bypass body getter entirely.
        // Observe their existing promises after consumption, never call them ourselves.
        for (const method of ["text","arrayBuffer"]) {
          const original = res[method];
          if (typeof original !== "function") continue;
          install(method,function(...args) {
            const p = Reflect.apply(original,this,args);
            if (this === res && claim(branch,method)) {
              void p.then(value => {
                if (!active.has(t)) return;
                try {
                  if (typeof value === "string" && value.length <= MAX_STREAM) feed(branch,new TextEncoder().encode(value));
                  else if (value instanceof ArrayBuffer && value.byteLength <= MAX_STREAM) feed(branch,new Uint8Array(value));
                  else { finalize(t,"limit"); return; }
                  finish(branch,"partial");
                } catch { finalize(t,"partial"); }
              }, () => finish(branch,"partial")).catch(() => {});
            }
            return p;
          });
        }
        if (typeof originalClone === "function") install("clone",function(...args) {
          const copy = Reflect.apply(originalClone,this,args);
          if (this === res && active.has(t)) try { attach(copy,true); } catch {}
          return copy;
        });
        Object.defineProperty(res,"body",{configurable:true,get:wrapBody});
        // Do not restore the body accessor while the caller is consuming its
        // pass-through stream. On pause/timeout the existing stream continues
        // unobserved and is released with the Response by normal GC.
      }
      try { attach(response); }
      catch { finalize(t,"unsupported"); }
    }
    function observe(t,response) {
      if (!active.has(t)) return;
      t.row.http = Number.isInteger(response.status) ? response.status : null;
      if (!response.ok) return finalize(t,"http-error");
      const ct = response.headers.get("content-type") || "";
      if (ct.toLowerCase().includes("text/event-stream")) {
        t.row.transport = "SSE";
        observeSSE(t,response);
      } else if (ct.toLowerCase().includes("json")) {
        t.row.transport = "JSON";
        observeJSON(t,response);
      } else return finalize(t,"unsupported");
      notify();
    }
    function begin(args) {
      if (!enabled || dead || !match(args)) return null;
      if (active.size >= MAX_ACTIVE) { skipped++; notify(); return null; }
      const id=++sequence;
      const {preview:detail,...summary}=summarize(args,previewUntil>Date.now());
      if(detail){previews.set(id,detail);while(previews.size>PREVIEW_ROWS)previews.delete(previews.keys().next().value);}
      const row = {id,time:new Date().toISOString(),...summary,
        status:"pending",transport:null,http:null,events:0,capturePath:null,chunks:0,bytes:0,usage:{},
        durationMs:null,firstEventMs:null,firstTextMs:null,stopReason:null,serviceTier:null};
      records.unshift(row); if (records.length > MAX_RECORDS) records.length = MAX_RECORDS;
      const t = {row, started:performance.now(), timer:null, parser:null, cleanup:null};
      active.add(t);
      t.timer = setTimeout(() => finalize(t,"partial"), TIMEOUT);
      notify(); return t;
    }
    function wrapped(...args) {
      let t;
      try { t = begin(args); } catch { /* never block chat */ }
      let p;
      try { p = Reflect.apply(previous,this,args); }
      catch (err) { if (t) try { finalize(t,"network-error"); } catch {} throw err; }
      if (t) {
        try {
          void p.then(r => { try { observe(t,r); } catch { finalize(t,"partial"); } },
                      () => finalize(t,"network-error")).catch(() => {});
        } catch { finalize(t,"partial"); }
      }
      return p; // same promise, original request and response
    }
    scope.fetch = wrapped;
    if (scope.fetch !== wrapped) throw new Error("Fetch hook unavailable");
    return {
      snapshot,inspect,preview,enablePreview,clearPreviews,
      pause() { enabled = false; clearPreviews(); for (const t of [...active]) finalize(t,"paused"); notify(); },
      resume() { if (!dead) { enabled = true; notify(); } },
      clear() { clearPreviews(); for (const t of [...active]) finalize(t,"cleared"); records = []; skipped = 0; notify(); },
      stop() {
        enabled = false; clearPreviews();
        for (const t of [...active]) finalize(t,"stopped");
        dead = true; records = []; skipped = 0;
        if (scope.fetch === wrapped) scope.fetch = previous;
      }
    };
  }

  function mount(scope) {
    if (scope[SLOT]) return;
    if (!scope.document?.documentElement) return;
    let host, shadow, panel, badge, list, status, pause, previewButton, probe, tabs, note, header;
    let expanded=false, selected=null, tab="requests", view="overview", section="system", compareTo=null, renderTimer=null, renderKey=null;
    const el=(tag,text,cls)=>{
      const n=document.createElement(tag);if(text!=null)n.textContent=text;if(cls)n.className=cls;return n;
    };
    const fmt=n=>isCount(n)?n.toLocaleString("en-US"):"—";
    const ms=n=>isCount(n)?(n/1000).toFixed(2)+" s":"—";
    const pct=(n,d)=>isCount(n)&&isCount(d)&&d>0?(100*n/d).toFixed(1)+"%":"—";
    const statusName=s=>({complete:"完成",pending:"读取中",partial:"不完整",limit:"超过观察上限",cancelled:"已取消",paused:"暂停",unsupported:"未覆盖","http-error":"HTTP 错误","api-error":"API 错误","network-error":"网络错误"}[s]??s);
    function action(label,cb,cls){const b=el("button",label,cls);b.type="button";b.addEventListener("click",cb);return b;}
    function kv(label,value,cls){const n=el("div",null,"kv"+(cls?" "+cls:""));n.append(el("span",label),el("strong",value));return n;}
    function group(parent,title){const e=el("section",null,"group");if(title)e.append(el("h3",title));parent.append(e);return e;}
    function pre(value){const p=el("pre",value,"code");p.tabIndex=0;return p;}
    function cards(items){const g=el("div",null,"metrics");for(const [label,v]of items){const c=el("div");c.append(el("small",label),el("b",v));g.append(c);}return g;}
    function nav(items,current,onClick){const e=el("div",null,"tabs");for(const [id,label]of items){const b=action(label,()=>onClick(id),current===id?"active":null);b.setAttribute("aria-pressed",String(current===id));e.append(b);}return e;}
    function closePanel(){expanded=false;panel.hidden=true;badge.setAttribute("aria-expanded","false");list.replaceChildren();renderKey=null;}
    function show(tabName,id=null){renderKey=null;tab=tabName;selected=id;view="overview";section="system";compareTo=null;list.scrollTop=0;render();}
    function chooseView(v){renderKey=null;view=v;section="system";compareTo=null;list.scrollTop=0;render();}
    function cacheCard(parent,row){
      const u=row.usage,n=row.inputTotal;
      const block=group(parent,"输入用量");
      block.append(cards([["Total input",fmt(n)],["Output",fmt(u.output_tokens)]]));
      if(isCount(n)&&n>0){
        const bar=el("div",null,"meter");
        for(const [value,cls] of [[u.input_tokens,"uncached"],[u.cache_creation_input_tokens,"write"],[u.cache_read_input_tokens,"read"]]){
          if(isCount(value)&&value>0){const d=el("div",null,cls);d.style.flex=String(value);bar.append(d);}
        }
        block.append(bar);
      }
      block.append(kv("未缓存输入",fmt(u.input_tokens)),kv("缓存写入",fmt(u.cache_creation_input_tokens)),kv("缓存读取",fmt(u.cache_read_input_tokens)),kv("读取占比",pct(u.cache_read_input_tokens,n)));
      if(isCount(u.ephemeral_5m_input_tokens)||isCount(u.ephemeral_1h_input_tokens))block.append(kv("5 min 写入",fmt(u.ephemeral_5m_input_tokens)),kv("1 h 写入",fmt(u.ephemeral_1h_input_tokens)));
      if(row.status!=="complete")block.append(el("p","响应未完整结束：当前计数只是已观察到的部分。","muted"));
    }
    function detailOverview(parent,row){
      cacheCard(parent,row);
      const a=group(parent,"请求摘要");
      a.append(kv("Requested model",row.meta?.modelRequested??"—"),kv("Resolved model",row.model??"—"),kv("HTTP",row.http??"—"),
        kv("消息 / 工具",fmt(row.messages)+" / "+fmt(row.tools)),kv("请求体大小",fmt(row.requestBytes)+" bytes"),
        kv("System blocks",fmt(row.meta?.systemBlocks)),kv("System 文本长度",fmt(row.meta?.systemChars)+" chars"),
        kv("Messages JSON 长度",fmt(row.meta?.messageChars)+" chars"),kv("Tools JSON 长度",fmt(row.meta?.toolChars)+" chars"));
      const b=group(parent,"响应与耗时");
      b.append(kv("响应协议",row.transport??"—"),kv("结束原因",row.stopReason??"—"),kv("Service tier",row.serviceTier??"—"),
        kv("首个 SSE 事件 / JSON",ms(row.firstEventMs)),kv("首个文本 delta",ms(row.firstTextMs)),kv("总耗时",ms(row.durationMs)),
        kv("捕获路径",row.capturePath??"—"),kv("事件 / 数据块",fmt(row.events)+" / "+fmt(row.chunks)),kv("观测字节",fmt(row.bytes)));
      if(row.capturePath===null&&row.status!=="pending")b.append(el("p","此响应的读取路径可能未被覆盖。","muted"));
    }
    function detailRequest(parent,row){
      const m=row.meta;
      if(!m){parent.append(el("p","本次请求体不可见或超过解析上限。","muted"));return;}
      parent.append(nav([["system","System"],["messages","Messages"],["tools","Tools"],["params","参数"]],section,id=>{section=id;render();}));
      if(section==="system"){
        const a=group(parent,"System");a.append(kv("文本块",fmt(m.systemBlocks)),kv("字符数",fmt(m.systemChars)),kv("缓存标记",fmt(m.checkpoints.system)));
      }else if(section==="messages"){
        const a=group(parent,"Messages");a.append(kv("消息总数",fmt(row.messages)),kv("JSON 字符数",fmt(m.messageChars)),kv("缓存标记",fmt(m.checkpoints.messages)));
        for(const [k,v] of Object.entries(m.roleCounts))a.append(kv(k,fmt(v)));
        const b=group(parent,"内容块数");for(const [k,v]of Object.entries(m.blockCounts))b.append(kv(k,fmt(v)));
      }else if(section==="tools"){
        const a=group(parent,"Tools");a.append(kv("定义数量",fmt(row.tools)),kv("JSON 字符数",fmt(m.toolChars)),kv("缓存标记",fmt(m.checkpoints.tools)));
        a.append(el("p","字符数不是 token 数；单工具精确增量需官方计数实验。","muted"));
        const seen=new Map();for(const t of m.toolList)seen.set(t.name,(seen.get(t.name)||0)+1);
        for(const t of m.toolList){
          const d=el("details",null,"tool");const title=el("summary",t.name+" · "+fmt(t.definitionChars)+" chars");
          d.append(title,kv("Description",fmt(t.descriptionChars)+" chars"),kv("Schema",fmt(t.schemaChars)+" chars"),kv("参数",fmt(t.parameters)),kv("缓存标记",t.cache?(t.cache.ttl??"default"):"—"));
          if(seen.get(t.name)>1)d.append(el("p","同名定义可能重复；未比较实际内容。","muted"));
          a.append(d);
        }
        if(m.toolListTruncated)a.append(el("p","列表仅展示前 150 个工具。","muted"));
      }else{
        const a=group(parent,"实际请求参数");a.append(pre(JSON.stringify(m.parameters,null,2)));return;
      }
      const b=group(parent,"临时正文");
      const detail=probe.preview(row.id);
      if(row.previewAvailable&&detail){
        b.append(el("p","已脱敏预览，仍可能含私人信息；仅在内存保留，未修改原始请求。"+(detail.truncated?" 部分内容已截断。":""),"muted"));
        b.append(pre(detail.sections[section]??"—"));
      }else{
        b.append(el("p","默认不保留正文。开启顶部「临时正文」后，发送正常消息即可查看之后捕获的请求。","muted"));
      }
    }
    function detailDiff(parent,row,data){
      const choices=data.rows.filter(x=>x.id!==row.id);
      if(!choices.length){parent.append(el("p","至少需要两个已捕获请求才能比较。","muted"));return;}
      const prev=choices.find(x=>x.id===compareTo)??choices.find(x=>x.id<row.id&&x.model===row.model)??choices[0];compareTo=prev.id;
      const block=group(parent,"对比请求");const select=el("select");select.setAttribute("aria-label","选择对比请求");
      for(const c of choices){const option=el("option","#"+c.id+" · "+(c.model??"unknown")+" · "+(new Date(c.time).toLocaleTimeString()));option.value=String(c.id);option.selected=c.id===prev.id;select.append(option);}
      select.addEventListener("change",()=>{compareTo=Number(select.value);render();});block.append(select);
      const a=group(parent,"计数变化");for(const [k,b,c]of [["Input",prev.inputTotal,row.inputTotal],["Tools",prev.tools,row.tools],["Messages",prev.messages,row.messages],["System chars",prev.meta?.systemChars,row.meta?.systemChars],["Tools chars",prev.meta?.toolChars,row.meta?.toolChars]]){
        const d=isCount(b)&&isCount(c)?c-b:null;a.append(kv(k,fmt(b)+" → "+fmt(c)+(d===null?"":" ("+(d>0?"+":"")+d.toLocaleString("en-US")+")")));
      }
      const ma=prev.meta,mb=row.meta;if(!ma||!mb)return;
      const params=group(parent,"参数变化");
      let changes=0;for(const key of new Set([...Object.keys(ma.parameters),...Object.keys(mb.parameters)])){
        const a=JSON.stringify(ma.parameters[key]),b=JSON.stringify(mb.parameters[key]);if(a!==b){params.append(kv(key,(a??"—")+" → "+(b??"—")));changes++;}
      }if(!changes)params.append(el("p","已记录参数无变化。","muted"));
      const tools=group(parent,"工具清单变化");
      const before=new Map(ma.toolList.map(t=>[t.name,t])),after=new Map(mb.toolList.map(t=>[t.name,t]));let n=0;
      for(const name of new Set([...before.keys(),...after.keys()])){
        const a=before.get(name),b=after.get(name);
        if(!a||!b||a.definitionChars!==b.definitionChars||a.schemaChars!==b.schemaChars||a.descriptionChars!==b.descriptionChars){tools.append(kv(name,!a?"新增":!b?"删除":fmt(a.definitionChars)+" → "+fmt(b.definitionChars)+" chars"));n++;}
      }
      if(!n)tools.append(el("p","工具名称和记录的长度无变化；不能据此证明内容完全一致。","muted"));
    }
    function detail(parent,row,data){
      const top=el("div",null,"head");
      top.append(action("‹ 请求列表",()=>show("requests"),"subtle"),el("span","#"+row.id+" · "+statusName(row.status),"state"));parent.append(top);
      parent.append(el("h2",row.model??"Claude · unknown"),el("div",new Date(row.time).toLocaleString(),"muted"));
      parent.append(nav([["overview","概览"],["request","Request"],["diff","对比"]],view,chooseView));
      if(view==="overview")detailOverview(parent,row);else if(view==="request")detailRequest(parent,row);else detailDiff(parent,row,data);
    }
    function requestList(parent,data){
      if(!data.rows.length){parent.append(el("p","发送一条正常 Claude 消息后再打开 Prism。","empty"));return;}
      for(const row of data.rows){
        const item=action("",()=>{selected=row.id;view="overview";section="system";list.scrollTop=0;render();},"request");
        const head=el("div",null,"head");head.append(el("strong",row.model??"Claude · unknown"),el("span",statusName(row.status),"state"));item.append(head);
        item.append(el("div","#"+row.id+" · "+new Date(row.time).toLocaleTimeString()+" · "+(row.transport??"…"),"muted"),
          cards([["Input",fmt(row.inputTotal)],["Output",fmt(row.usage.output_tokens)],["Tools",fmt(row.tools)]]),
          el("div","Messages "+fmt(row.messages)+" · "+ms(row.durationMs)+" · 查看详情 ›","muted"));parent.append(item);
      }
    }
    function statistics(parent,data){
      const completed=data.rows.filter(r=>r.status==="complete"&&isCount(r.inputTotal)&&isCount(r.usage.output_tokens));
      const sum=(rows,fn)=>rows.reduce((n,r)=>n+(fn(r)??0),0);
      const block=group(parent,"本次会话 · 完整请求");
      const totalInput=sum(completed,r=>r.inputTotal),totalOutput=sum(completed,r=>r.usage.output_tokens);
      block.append(cards([["Requests",fmt(completed.length)],["Input",fmt(totalInput)],["Output",fmt(totalOutput)]]),
        kv("缓存读取",fmt(sum(completed,r=>r.usage.cache_read_input_tokens))),kv("缓存写入",fmt(sum(completed,r=>r.usage.cache_creation_input_tokens))),
        kv("缓存读取占比",pct(sum(completed,r=>r.usage.cache_read_input_tokens),totalInput)));
      block.append(el("p","仅统计最近保留的完整 API 请求。"+(data.rows.length-completed.length)+" 个未完整计入；不是供应商总账单。","muted"));
      const models=group(parent,"按模型");
      for(const name of new Set(completed.map(r=>r.model??"unknown"))){
        const rs=completed.filter(r=>(r.model??"unknown")===name);const e=el("div",null,"model");e.append(el("strong",name),kv("请求数",fmt(rs.length)),kv("Input",fmt(sum(rs,r=>r.inputTotal))),kv("Output",fmt(sum(rs,r=>r.usage.output_tokens))));models.append(e);
      }
    }
    function render(){
      if(!probe||!badge)return;
      const data=probe.inspect();
      badge.textContent="Prism"+(data.rows.length?" · "+data.rows.length:"");
      if(!expanded)return;
      status.textContent=!data.attached?"Hook 已被其他扩展替换":data.enabled?"观察中 · Anthropic direct":"已暂停";
      pause.textContent=data.enabled?"暂停":"继续";
      previewButton.textContent=data.previewEnabled?"关闭临时正文":"临时正文 · 5 min";
      previewButton.setAttribute("aria-pressed",String(data.previewEnabled));
      note.textContent=data.previewEnabled?"临时正文已开启。最新 3 个新请求，最多 5 分钟，仅内存，关闭可清除。":"本地元数据 · 不读取 API Key · 不额外发送请求";
      if(data.skipped)note.textContent+=" · 跳过 "+data.skipped+" 个并发请求";
      tabs.replaceChildren(nav([["requests","Inspector"],["stats","Tokens"]],tab,id=>show(id)));
      const row=data.rows.find(r=>r.id===selected);
      // Request details are static after capture; avoid recreating long previews on every SSE delta.
      const key=tab==="requests"&&row&&view==="request" ? [row.id,section,row.previewAvailable,data.previewEnabled].join(":") : null;
      if(key!==null&&key===renderKey)return;
      renderKey=key;
      const oldScroll=list.scrollTop;
      // Preserve expanded tool rows on live metadata refresh.
      const opened=[...list.querySelectorAll("details[open] summary")].map(n=>n.textContent);
      list.replaceChildren();
      if(tab==="stats")statistics(list,data);else if(row)detail(list,row,data);else requestList(list,data);
      for(const d of list.querySelectorAll("details"))if(opened.includes(d.querySelector("summary")?.textContent))d.open=true;
      list.scrollTop=oldScroll;
    }
    function update(){if(renderTimer!==null)return;renderTimer=setTimeout(()=>{renderTimer=null;try{render();}catch{}},180);}
    function dispose(){try{clearTimeout(renderTimer);probe?.stop();}finally{host?.remove();delete scope[SLOT];}}
    try{
      probe=createProbe(scope,update);
      host=el("div");host.id="prism-probe-host-v01";
      shadow=host.attachShadow({mode:"open"});
      const style=el("style");
      style.textContent=`
        :host{all:initial;position:fixed;right:max(8px,env(safe-area-inset-right,0px));top:max(80px,18vh,calc(env(safe-area-inset-top,0px) + 56px));bottom:auto;display:flex;flex-direction:column-reverse;align-items:flex-end;gap:8px;z-index:2147483000;font:13px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:#203330}
        *{box-sizing:border-box}button,select{font:inherit;color:inherit;cursor:pointer;background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:8px 10px}button:hover{background:var(--soft)}button:focus-visible,select:focus-visible,pre:focus-visible{outline:2px solid #438b7b;outline-offset:2px}
        .badge{display:block;margin-left:auto;background:#203c39;color:#fff;border:none;padding:9px 12px;box-shadow:0 3px 14px #0003;border-radius:20px;font-weight:650}
        .panel{--surface:#fcfdfc;--soft:#eef3f1;--line:#dbe5e1;--muted:#627771;width:min(440px,calc(100vw - 24px));height:min(66vh,650px);display:flex;flex-direction:column;background:var(--surface);border:1px solid var(--line);border-radius:15px;padding:13px;box-shadow:0 10px 36px #0003;overflow:hidden}
        .panel[hidden]{display:none!important}.head,.actions{display:flex;align-items:center;justify-content:space-between;gap:7px;flex-wrap:wrap}.title{font-size:21px;letter-spacing:-.7px;font-weight:700}.muted,.note{color:var(--muted);font-size:11px;line-height:1.45}.state{font-size:10px;background:var(--soft);padding:4px 7px;border-radius:5px;white-space:nowrap}
        .actions{justify-content:flex-start;margin:9px 0;gap:5px}.actions button{font-size:11px;padding:7px 8px}.note{margin:5px 0}.tabs{display:flex;gap:5px;border-bottom:1px solid var(--line);padding:5px 0}.tabs button{flex:1;border-color:transparent;background:none;font-size:12px;font-weight:600;white-space:nowrap;min-width:0;padding:8px 4px}.tabs .active{background:var(--soft);border-color:var(--line)}
        .body{min-height:0;flex:1;overflow:auto;overscroll-behavior:contain;padding:8px 1px 10px}.request{display:block;width:100%;text-align:left;padding:12px;border:1px solid var(--line);margin:0 0 9px;background:var(--surface);border-radius:10px;overflow-wrap:anywhere}.metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin:9px 0}.metrics div{background:var(--soft);padding:8px;border-radius:7px;min-width:0}.metrics small{display:block;color:var(--muted);font-size:10px}.metrics b{display:block;font-size:15px;margin-top:3px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
        .group{border-bottom:1px solid var(--line);padding:10px 0}.group:last-child{border-bottom:none}h2{font-size:17px;line-height:1.3;overflow-wrap:anywhere;margin:10px 0 3px}h3{font-size:12px;letter-spacing:.1px;margin:0 0 8px}.kv{display:flex;justify-content:space-between;align-items:baseline;gap:12px;padding:6px 0;border-bottom:1px solid var(--line);font-size:12px;overflow-wrap:anywhere}.kv:last-child{border-bottom:0}.kv span{color:var(--muted);min-width:0}.kv strong{font-weight:600;text-align:right;max-width:62%;min-width:0;font-variant-numeric:tabular-nums}.meter{height:9px;border-radius:5px;display:flex;overflow:hidden;background:var(--soft);margin:8px 0}.meter div{min-width:0}.uncached{background:#91a5b2}.write{background:#dca578}.read{background:#6a9f88}.code{font:11px ui-monospace,SFMono-Regular,monospace;background:var(--soft);padding:9px;border-radius:8px;white-space:pre-wrap;word-break:break-word;overflow:auto;max-height:300px;margin:8px 0}.tool{padding:8px;border:1px solid var(--line);border-radius:8px;margin:5px 0}.tool summary{cursor:pointer;overflow-wrap:anywhere;font-size:12px;font-weight:600}.empty{color:var(--muted);padding:16px 4px}.subtle{padding:5px 7px}.model{padding:7px 0;margin-bottom:5px}
        @media(prefers-color-scheme:dark){:host{color:#e5eeea}.panel{--surface:#1b2825;--soft:#293b36;--line:#374d45;--muted:#a4bab3}.badge{background:#a6c7bb;color:#19342c}}
      `;
      panel=el("div",null,"panel");panel.hidden=true;panel.setAttribute("role","region");panel.setAttribute("aria-label","Prism Inspector");
      header=el("div",null,"head");header.append(el("span","Prism","title"),el("span","0.2.0","muted"),action("关闭",closePanel));
      status=el("div",null,"muted");note=el("p",null,"note");list=el("div",null,"body");tabs=el("div");
      const actions=el("div",null,"actions");
      pause=action("暂停",()=>{probe.snapshot().enabled?probe.pause():probe.resume();render();});
      previewButton=action("临时正文 · 5 min",()=>{
        if(probe.inspect().previewEnabled){probe.clearPreviews();render();return;}
        if(!probe.snapshot().enabled)return;
        if(scope.confirm("临时查看之后的请求正文（仅最新 3 次、最多 5 分钟）。自动脱敏不是完全防护，正文仍可能包含隐私。不会保存到磁盘或导出正文。开启？")){probe.enablePreview();render();}
      });
      const copy=action("复制诊断",async()=>{
        try{await navigator.clipboard.writeText(JSON.stringify(probe.snapshot(),null,2));copy.textContent="已复制";}
        catch{copy.textContent="复制失败";}
      });
      actions.append(pause,previewButton,action("清空",()=>{probe.clear();show("requests");}),copy,action("卸载",dispose));
      panel.append(header,status,note,actions,tabs,list);
      badge=action("Prism",()=>{if(expanded){closePanel();return;}expanded=true;panel.hidden=false;badge.setAttribute("aria-expanded","true");render();});
      badge.className="badge";badge.setAttribute("aria-expanded","false");
      shadow.append(style,panel,badge);document.documentElement.append(host);
      Object.defineProperty(scope,SLOT,{configurable:true,value:Object.freeze({snapshot:()=>probe.snapshot(),stop:dispose})});
      render();
    }catch{try{probe?.stop();}catch{}host?.remove();}
  }
  if (typeof module === "object" && module.exports && typeof document === "undefined") {
    module.exports={createProbe, sse, totalInput, summarize, match};
  } else {
    mount(root);
  }
})(globalThis);
