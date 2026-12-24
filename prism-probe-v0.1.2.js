/* Prism Probe v0.1.2 — foreground Anthropic Messages observer.
 * No extra network calls, credentials, chat text, or persistent storage.
 * Experimental: observes demand-driven response.body flow (including pipeThrough / async iteration).
 */
(function (root) {
  "use strict";
  const VERSION = "0.1.2";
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
  function summarize(args) {
    // Deliberately do NOT read or clone a Request body, inspect headers, or retain a payload.
    const b = args[1]?.body;
    const out = { model: null, tools: null, messages: null, systemPresent: null, bodyObserved: false };
    if (typeof b === "string" && b.length <= MAX_BODY) {
      try {
        const p = JSON.parse(b);
        if (!p || typeof p !== "object" || Array.isArray(p)) return out;
        out.model = modelName(p.model);
        out.tools = Array.isArray(p.tools) ? p.tools.length : p.tools == null ? 0 : null;
        out.messages = Array.isArray(p.messages) ? p.messages.length : null;
        out.systemPresent = p.system != null;
        out.bodyObserved = true;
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
    const active = new Set();
    let dirty = false;
    function notify() {
      if (dirty || dead) return;
      dirty = true;
      // UI updates are coalesced; no promise on the chat's control path awaits the observer.
      queueMicrotask(() => { dirty = false; if (!dead) try { onChange(); } catch {} });
    }
    function snapshot() {
      return {version: VERSION, enabled, attached: !dead && scope.fetch === wrapped,
        skipped, rows: records.map(r => ({
          id:r.id, time:r.time, model:r.model, tools:r.tools, messages:r.messages,
          systemPresent:r.systemPresent, bodyObserved:r.bodyObserved, status:r.status,
          transport:r.transport, http:r.http, events:r.events, capturePath:r.capturePath, chunks:r.chunks, bytes:r.bytes, usage:{...r.usage},
          inputTotal:totalInput(r.usage), durationMs:r.durationMs
        }))};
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
      if (e.type === "message_start") {
        r.model = modelName(e.message?.model) ?? r.model;
        mergeUsage(r.usage, e.message?.usage);
      } else if (e.type === "message_delta") {
        mergeUsage(r.usage, e.usage);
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
      const row = {id:++sequence, time:new Date().toISOString(), ...summarize(args),
        status:"pending", transport:null, http:null, events:0, capturePath:null, chunks:0, bytes:0, usage:{}, durationMs:null};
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
      snapshot,
      pause() { enabled = false; for (const t of [...active]) finalize(t,"paused"); notify(); },
      resume() { if (!dead) { enabled = true; notify(); } },
      clear() { for (const t of [...active]) finalize(t,"cleared"); records = []; skipped = 0; notify(); },
      stop() {
        enabled = false;
        for (const t of [...active]) finalize(t,"stopped");
        dead = true; records = []; skipped = 0;
        if (scope.fetch === wrapped) scope.fetch = previous;
      }
    };
  }

  function mount(scope) {
    if (scope[SLOT]) return;
    if (!scope.document?.documentElement) return;
    let host, shadow, panel, badge, list, status, pause, note, totals, probe;
    let expanded = false;
    const el = (tag, text, cls) => {
      const n = document.createElement(tag);
      if (text != null) n.textContent = text;
      if (cls) n.className = cls;
      return n;
    };
    const fmt = n => isCount(n) ? n.toLocaleString("en-US") : "—";
    function update() {
      if (!probe || !badge) return;
      const data = probe.snapshot(), latest = data.rows[0];
      badge.textContent = "Prism" + (data.rows.length ? " · " + data.rows.length : "");
      status.textContent = !data.attached ? "Hook 已被其他扩展替换" : data.enabled ? "观察中 · Anthropic direct" : "已暂停";
      pause.textContent = data.enabled ? "暂停" : "继续";
      totals.textContent = latest ? fmt(latest.inputTotal) : "—";
      note.textContent = data.rows.length ? "最近 " + data.rows.length + " 个匹配请求 · 仅内存" :
        "发送一条正常 Claude 消息；若无记录，请核对是否直连 Anthropic。";
      if (data.skipped) note.textContent += " · 跳过 " + data.skipped + " 个并发请求";
      list.replaceChildren();
      for (const row of data.rows) {
        const item = el("section",null,"record");
        const head = el("div",null,"head");
        head.append(el("strong",row.model ?? "Claude · model unknown"),el("span",row.status,"state"));
        item.append(head,el("div",new Date(row.time).toLocaleTimeString()+"  ·  "+(row.transport??"等待响应")+" · HTTP "+(row.http??"—"),"muted"));
        const grid = el("div",null,"metrics");
        for (const [label,value] of [
          ["Total input",row.inputTotal],["Output",row.usage.output_tokens],
          ["Uncached",row.usage.input_tokens],["Cache write",row.usage.cache_creation_input_tokens],
          ["Cache read",row.usage.cache_read_input_tokens],["Tools",row.tools]
        ]) {
          const cell = el("div"); cell.append(el("small",label),el("b",fmt(value))); grid.append(cell);
        }
        item.append(grid,el("div","Messages: "+fmt(row.messages)+" · Events: "+fmt(row.events)+(row.bodyObserved?"":" · 请求体未读取"),"muted"));
        list.append(item);
      }
    }
    function action(label,cb) { const b=el("button",label); b.type="button"; b.addEventListener("click",cb); return b; }
    function dispose() { try { probe?.stop(); } finally { host?.remove(); delete scope[SLOT]; } }
    try {
      probe=createProbe(scope,update);
      host=el("div"); host.id="prism-probe-host-v01";
      shadow=host.attachShadow({mode:"open"});
      const style=el("style");
      style.textContent=`
        :host{all:initial;position:fixed;right:max(8px,env(safe-area-inset-right,0px));top:max(80px,18vh,calc(env(safe-area-inset-top,0px) + 56px));bottom:auto;display:flex;flex-direction:column-reverse;align-items:flex-end;gap:8px;z-index:2147483000;font:13px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:#243337}
        *{box-sizing:border-box} button{font:inherit;color:inherit;cursor:pointer;background:#fff;border:1px solid #d9e1df;border-radius:9px;padding:7px 11px} button:hover{background:#edf3f1} button:focus-visible{outline:2px solid #438b7b;outline-offset:2px}
        .badge{display:block;margin-left:auto;background:#203c39;color:#fff;border:none;padding:9px 12px;box-shadow:0 3px 14px #0003;border-radius:20px;font-weight:650}
        .panel{width:min(360px,calc(100vw - 32px));max-height:min(58vh,600px);overflow:auto;background:#f9fbfa;border:1px solid #d9e1df;border-radius:16px;padding:15px;box-shadow:0 10px 36px #0003;margin:0}
        .panel[hidden]{display:none!important}.head,.actions{display:flex;align-items:center;justify-content:space-between;gap:7px;flex-wrap:wrap}.title{font-size:20px;letter-spacing:-.6px;font-weight:700}.muted{color:#657573;font-size:11px;line-height:1.5}.state{font:10px ui-monospace,monospace;background:#e8efed;padding:3px 6px;border-radius:5px}
        .total{font-size:32px;letter-spacing:-1px;font-weight:650;font-variant-numeric:tabular-nums;margin:5px 0}.record{border-top:1px solid #dce5e2;padding:13px 0;overflow-wrap:anywhere}.metrics{display:grid;grid-template-columns:repeat(3,1fr);gap:8px;margin:10px 0}.metrics div{background:#eef3f1;padding:7px;border-radius:7px}.metrics small{display:block;color:#60716d;font-size:10px}.metrics b{display:block;font-size:15px;margin-top:3px;font-variant-numeric:tabular-nums}.actions{justify-content:flex-start;margin:12px 0}.note{margin:8px 0;color:#657573;line-height:1.5}
        @media(prefers-color-scheme:dark){:host{color:#e5eeea}.panel{background:#1b2825;border-color:#324541}.muted,.note,.metrics small{color:#a4bab3}.metrics div,.state{background:#30423d}.record{border-color:#384a45}button{background:#293a35;border-color:#465f57}button:hover{background:#3b5049}.badge{background:#a6c7bb;color:#19342c}}
      `;
      panel=el("div",null,"panel");panel.hidden=true; panel.setAttribute("role","region");panel.setAttribute("aria-label","Prism Probe");
      const head=el("div",null,"head");head.append(el("span","Prism","title"),el("span","PROBE 0.1.2","muted"),action("关闭",()=>{expanded=false;panel.hidden=true;badge.setAttribute("aria-expanded","false");}));
      status=el("div",null,"muted");totals=el("div",null,"total");note=el("p",null,"note");list=el("div");
      const actions=el("div",null,"actions");
      pause=action("暂停",()=>{probe.snapshot().enabled?probe.pause():probe.resume();update();});
      const copy = action("复制诊断",async()=>{
        // Only opt-in export of allowlisted, in-memory metadata. Never full request/response.
        const value=JSON.stringify(probe.snapshot(),null,2);
        try { await navigator.clipboard.writeText(value);copy.textContent="已复制"; }
        catch { copy.textContent="复制不可用"; }
      });
      actions.append(pause,action("清空",()=>probe.clear()),copy,action("卸载",dispose));
      panel.append(head,status,el("div","最近请求 · 实际输入","muted"),totals,note,actions,list,
        el("div","不读取密钥 · 不保存正文 · 不额外发送请求","muted"));
      badge=action("Prism",()=>{expanded=!expanded;panel.hidden=!expanded;badge.setAttribute("aria-expanded",String(expanded));update();});
      badge.className="badge";badge.setAttribute("aria-expanded","false");
      shadow.append(style,panel,badge);document.documentElement.append(host);
      Object.defineProperty(scope,SLOT,{configurable:true,value:Object.freeze({
        snapshot:()=>probe.snapshot(), stop:dispose
      })});
      update();
    } catch {
      try { probe?.stop(); } catch {}
      host?.remove();
      // Fail open. Avoid console output containing app data.
    }
  }
  if (typeof module === "object" && module.exports && typeof document === "undefined") {
    module.exports={createProbe, sse, totalInput, summarize, match};
  } else {
    mount(root);
  }
})(globalThis);
