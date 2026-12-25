/* Prism v0.4.2 — local Anthropic Messages observatory.
 * No extra network calls, no header capture, local cost aggregates only; optional temporary request previews.
 * Experimental: observes demand-driven response.body flow (including pipeThrough / async iteration).
 */
(function (root) {
  "use strict";
  const VERSION = "0.4.2";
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
  // Official Anthropic standard direct API prices, USD per million tokens.
  // Snapshot: 2026-12-24. Unknown/Special-tier models aren't guessed.
  const RATE_DATE="2026-12-24";
  const RATES={
    "fable-5-2":[8,40,10,16,.20],"mythos-5-2":[8,40,10,16,.20],
    "fable-5-1":[10,50,12.5,20,.25],"mythos-5-1":[10,50,12.5,20,.25],
    "fable-5":[10,50,12.5,20,1],"mythos-5":[10,50,12.5,20,1],
    "opus-5-6":[4,20,5,8,.20],"opus-5-5":[4,20,5,8,.20],
    "opus-5":[5,25,6.25,10,.50],"opus-4-8":[5,25,6.25,10,.50],
    "opus-4-7":[5,25,6.25,10,.50],"opus-4-6":[5,25,6.25,10,.50],
    "opus-4-5":[5,25,6.25,10,.50],"opus-4-1":[15,75,18.75,30,1.50],
    "opus-4":[15,75,18.75,30,1.50],
    "sonnet-5-6":[2,10,2.5,4,.10],"sonnet-5-5":[2,10,2.5,4,.10],
    "sonnet-5":[2,10,2.5,4,.20],
    "sonnet-4-6":[3,15,3.75,6,.30],"sonnet-4-5":[3,15,3.75,6,.30],
    "sonnet-4":[3,15,3.75,6,.30],"haiku-4-5":[1,5,1.25,2,.10],
    "haiku-5-5":[.10,.50,.125,.20,.01]
  };
  const dayUTC=(t=Date.now())=>new Date(t).toISOString().slice(0,10);
  const nextUTC=(t=Date.now())=>Date.parse(dayUTC(t)+"T00:00:00Z")+86400000;
  function rateModel(model){
    const m=typeof model==="string"?model.replace(/^claude-/,"").replace(/-(?:\d{8}|latest)$/,""):"";
    return Object.prototype.hasOwnProperty.call(RATES,m)?m:null;
  }
  function costEntry(row){
    const u=row.usage??{}, p=row.meta?.parameters??{}, model=rateModel(row.model);
    const entry={day:dayUTC(Date.parse(row.time)),model:model?"claude-"+model:"unknown",
      count:1,priced:0,partial:0,unpriced:0,low:0,high:0,input:0,output:0,
      read:0,write:0,uncached:0,rateDate:RATE_DATE};
    entry.key=entry.day+"|"+entry.model+"|"+RATE_DATE;
    if(row.status!=="complete"||!isCount(u.input_tokens)||!isCount(u.output_tokens)){
      entry.partial=1;return entry;
    }
    const uncached=u.input_tokens,output=u.output_tokens,read=u.cache_read_input_tokens??0,write=u.cache_creation_input_tokens??0;
    const m5=u.ephemeral_5m_input_tokens??0,h1=u.ephemeral_1h_input_tokens??0;
    Object.assign(entry,{input:uncached+read+write,output,read,write,uncached});
    const tier=row.serviceTier??p.service_tier, speed=row.speed??p.speed, geo=row.inferenceGeo??p.inference_geo;
    if(!model||![undefined,null,"standard","auto","standard_only"].includes(tier)||
       ![undefined,null,"standard","normal"].includes(speed)||
       ![undefined,null,"global","us","not_available"].includes(geo)||
       ![read,write,m5,h1].every(isCount)||m5+h1>write){
      entry.unpriced=1;return entry;
    }
    // Cache write totals can omit the TTL split. Use bounds rather than a false point estimate.
    const [i,o,w5,w1,r]=RATES[model];
    const remaining=write-m5-h1;
    let multiplier=model==="haiku-5-5"&&entry.input>100000?5:1;
    if(geo==="us"){
      if(!/(?:-5(?:-|$)|-4-[678]$)/.test(model)){entry.unpriced=1;return entry;}
      multiplier*=1.1;
    }
    // Older long-context tiers are not safely priced from standard rates.
    if(entry.input>200000&&["opus-4","opus-4-1","opus-4-5","sonnet-4","sonnet-4-5","haiku-4-5"].includes(model)){
      entry.unpriced=1;return entry;
    }
    const known=uncached*i+output*o+read*r+m5*w5+h1*w1;
    entry.low=(known+remaining*w5)*multiplier/1e6;
    entry.high=(known+remaining*w1)*multiplier/1e6;
    entry.priced=1;
    return entry;
  }
  const sumFields=["count","priced","partial","unpriced","low","high","input","output","read","write","uncached"];
  function addCost(a,b){
    const result={...b};
    for(const k of sumFields)result[k]=(a?.[k]??0)+(b?.[k]??0);
    return result;
  }
  // AES-GCM ledger journal. Only validated numeric aggregates go into ciphertext.
  // The non-extractable device key is structured-cloned in IndexedDB; no raw key,
  // plaintext fallback, chat text, or external transmission is used.
  function createLedger(scope,onChange=()=>{}){
    const oldPrefix="prism-cost-fallback-v1:",securePrefix="prism-cost-secure-v1:",keyId="ledger-aes-gcm-v1";
    let db=null,key=null,primary="loading",lastError=null,localError=null,localReadable=false,closed=false,refreshing=false;
    let encryptedDB=new Map(),encryptedLocal=new Map(),legacyDB=new Map(),legacyLocal=new Map(),pending=new Map(),decrypted=new Map(),writing=new Set(),migrating=false,verified=false;
    const notify=()=>{if(!closed)try{onChange();}catch{}};
    const name=e=>typeof e?.name==="string"&&/^[A-Za-z][A-Za-z0-9]{0,48}$/.test(e.name)?e.name:"UnknownError";
    const issue=(phase,e)=>({phase,name:name(e)});
    const enc=new TextEncoder(),dec=new TextDecoder();
    const c=scope.crypto;
    function validEntry(e){
      if(!e||typeof e!=="object"||!/^\d{4}-\d{2}-\d{2}$/.test(e.day)||!/^\d{4}-\d{2}-\d{2}$/.test(e.rateDate)||
         typeof e.model!=="string"||!/^(?:unknown|claude-[a-z0-9-]{1,80})$/.test(e.model)||
         e.key!==e.day+"|"+e.model+"|"+e.rateDate||!sumFields.every(k=>typeof e[k]==="number"&&Number.isFinite(e[k])&&e[k]>=0))return null;
      const v={key:e.key,day:e.day,model:e.model,rateDate:e.rateDate};for(const k of sumFields)v[k]=e[k];return v;
    }
    const b64=bytes=>{let s="";for(let i=0;i<bytes.length;i+=8192)s+=String.fromCharCode(...bytes.subarray(i,i+8192));return scope.btoa?scope.btoa(s):root.btoa(s);};
    const un64=s=>Uint8Array.from(scope.atob?scope.atob(s):root.atob(s),v=>v.charCodeAt(0));
    const randomId=()=>{try{return Array.from(c.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,"0")).join("");}catch{return "ram-"+Date.now().toString(36)+"-"+Math.random().toString(36).slice(2);}};
    const aad=id=>enc.encode("prism-ledger-v1|"+id);
    async function seal(id,rows){
      if(!key||!c?.subtle)throw {name:"EncryptionUnavailable"};
      const iv=c.getRandomValues(new Uint8Array(12));
      const payload=enc.encode(JSON.stringify(rows.map(validEntry).filter(Boolean)));
      const cipher=await c.subtle.encrypt({name:"AES-GCM",iv,additionalData:aad(id),tagLength:128},key,payload);
      return {id,v:1,iv:b64(iv),cipher:b64(new Uint8Array(cipher))};
    }
    async function unseal(record){
      if(!record||record.v!==1||typeof record.id!=="string"||!/^([a-f0-9]{32}|ls-[a-f0-9]{64})$/.test(record.id)||typeof record.iv!=="string"||typeof record.cipher!=="string")throw {name:"InvalidRecord"};
      const cached=decrypted.get(record.id);
      if(cached?.cipher===record.cipher&&cached.iv===record.iv)return cached.rows;
      if(!key)throw {name:"EncryptionUnavailable"};
      const iv=un64(record.iv);if(iv.length!==12)throw {name:"InvalidRecord"};
      const plain=await c.subtle.decrypt({name:"AES-GCM",iv,additionalData:aad(record.id),tagLength:128},key,un64(record.cipher));
      const array=JSON.parse(dec.decode(plain));if(!Array.isArray(array))throw {name:"InvalidRecord"};
      const rows=array.map(validEntry);if(rows.some(e=>!e))throw {name:"InvalidRecord"};
      decrypted.set(record.id,{cipher:record.cipher,iv:record.iv,rows});return rows;
    }
    async function legacyLocalId(k){
      const hash=await c.subtle.digest("SHA-256",enc.encode(k));
      return "ls-"+Array.from(new Uint8Array(hash),v=>v.toString(16).padStart(2,"0")).join("");
    }
    function readStore(store){
      return new Promise((resolve,reject)=>{
        try{if(!db)throw {name:"StorageUnavailable"};const tx=db.transaction(store,"readonly"),req=tx.objectStore(store).getAll();
          let result;req.onsuccess=()=>{result=req.result;};tx.oncomplete=()=>resolve(result??[]);tx.onabort=()=>reject(tx.error??{name:"AbortError"});req.onerror=()=>reject(req.error);
        }catch(e){reject(e);}
      });
    }
    function putEncrypted(record){
      return new Promise((resolve,reject)=>{
        try{if(!db)throw {name:"StorageUnavailable"};const tx=db.transaction("encrypted","readwrite");tx.objectStore("encrypted").put(record);
          tx.oncomplete=()=>resolve();tx.onabort=()=>reject(tx.error??{name:"AbortError"});
        }catch(e){reject(e);}
      });
    }
    async function loadKey(){
      if(!c?.subtle||!c.getRandomValues)throw {name:"EncryptionUnavailable"};
      // Generate outside the transaction; serialize the first writer through a
      // read-write transaction so two PWA windows always choose the same key.
      const existing=(await readStore("keys")).find(v=>v?.id===keyId);
      const candidate=existing?.key??await c.subtle.generateKey({name:"AES-GCM",length:256},false,["encrypt","decrypt"]);
      const selected=await new Promise((resolve,reject)=>{
        try{const tx=db.transaction("keys","readwrite"),store=tx.objectStore("keys"),req=store.get(keyId);let selected;
          req.onsuccess=()=>{try{selected=req.result?.key??candidate;if(!req.result)store.put({id:keyId,key:selected});}catch{tx.abort();}};
          tx.oncomplete=()=>resolve(selected);tx.onabort=()=>reject(tx.error??{name:"AbortError"});
        }catch(e){reject(e);}
      });
      if(!selected||selected.type!=="secret"||selected.extractable!==false||selected.algorithm?.name!=="AES-GCM"||!selected.usages.includes("encrypt")||!selected.usages.includes("decrypt"))throw {name:"InvalidKey"};
      key=selected;
    }
    async function readLocal(){
      try{
        const ls=scope.localStorage;if(!ls)throw {name:"StorageUnavailable"};
        const nextOld=new Map(),nextSecure=new Map(),priorSecure=new Set(encryptedLocal.keys());
        if(localError?.phase==="fallback-read")localError=null;
        const keys=[];for(let i=0;i<ls.length;i++){const k=ls.key(i);if(k?.startsWith(oldPrefix)||k?.startsWith(securePrefix))keys.push(k);}
        for(const k of keys){
          try{
            const raw=ls.getItem(k);if(raw==null)continue;
            if(k.startsWith(oldPrefix)){
              const a=JSON.parse(raw);if(!Array.isArray(a))throw {name:"InvalidRecord"};
              const rows=a.map(validEntry);if(rows.some(e=>!e))throw {name:"InvalidRecord"};
              const id=key?await legacyLocalId(k):k;nextOld.set(k,{raw,rows,id});
            }else if(key){const envelope=JSON.parse(raw);if(k!==securePrefix+envelope.id)throw {name:"InvalidRecord"};nextSecure.set(envelope.id,await unseal(envelope));}
          }catch(e){localError=issue("fallback-read",e);}
        }
        for(const [id,rows]of encryptedLocal)if(!priorSecure.has(id)&&!nextSecure.has(id))nextSecure.set(id,rows);
        legacyLocal=nextOld;encryptedLocal=nextSecure;localReadable=true;
      }catch(e){localReadable=false;localError=issue("fallback-read",e);}
    }
    function migrateDaily(old,record){
      return new Promise((resolve,reject)=>{
        try{const tx=db.transaction(["daily","encrypted"],"readwrite"),daily=tx.objectStore("daily"),encrypted=tx.objectStore("encrypted"),req=daily.get(old.key);let migrated=false;
          req.onsuccess=()=>{try{const latest=validEntry(req.result);if(latest&&JSON.stringify(latest)===JSON.stringify(old)){encrypted.put(record);daily.delete(old.key);migrated=true;}}catch{tx.abort();}};
          tx.oncomplete=()=>resolve(migrated);tx.onabort=()=>reject(tx.error??{name:"AbortError"});
        }catch(e){reject(e);}
      });
    }
    async function migrate(){
      if(!db||!key||migrating)return;
      migrating=true;
      try{
        const rows=await readStore("daily");legacyDB=new Map();
        let invalid=false;
        for(const raw of rows){const e=validEntry(raw);if(e)legacyDB.set(e.key,e);else invalid=true;}
        for(const e of [...legacyDB.values()]){
          const record=await seal(randomId(),[e]);
          if(await migrateDaily(e,record)){encryptedDB.set(record.id,[e]);legacyDB.delete(e.key);}
        }
        await readLocal();
        for(const [k,old]of [...legacyLocal]){
          const record=await seal(old.id,old.rows);
          await putEncrypted(record);encryptedDB.set(record.id,old.rows);
          // Stable opaque ID makes a crash between commit and removal idempotent.
          try{if(scope.localStorage.getItem(k)===old.raw){scope.localStorage.removeItem(k);legacyLocal.delete(k);}}catch(e){localError=issue("legacy-remove",e);}
        }
        verified=!invalid&&legacyDB.size===0&&legacyLocal.size===0&&localReadable&&!localError;
      }catch(e){verified=false;lastError=issue("migration",e);}
      finally{migrating=false;notify();}
    }
    async function refresh(){
      if(refreshing||closed)return;refreshing=true;
      try{
        await readLocal();
        if(db&&key){
          const prior=new Set(encryptedDB.keys()),records=await readStore("encrypted"),next=new Map();
          for(const record of records){try{next.set(record.id,await unseal(record));}catch(e){lastError=issue("decrypt",e);}}
          for(const [id,rows]of encryptedDB)if(!prior.has(id)&&!next.has(id))next.set(id,rows);
          encryptedDB=next;primary="ready";
          if(!verified||legacyLocal.size)await migrate();
        }
      }catch(e){primary="read-error";lastError=issue("read",e);}
      finally{refreshing=false;notify();}
    }
    async function persist(id,rows){
      if(!key||writing.has(id))return;
      writing.add(id);
      try{
        const record=await seal(id,rows);
        try{await putEncrypted(record);encryptedDB.set(id,rows);pending.delete(id);if(lastError?.phase==="write")lastError=null;}
        catch(e){
          lastError=issue("write",e);
          // If the key is loaded, the backup itself can also be encrypted.
          // Without the key we never create a plaintext fallback.
          try{const ls=scope.localStorage;if(!ls)throw {name:"StorageUnavailable"};ls.setItem(securePrefix+id,JSON.stringify(record));encryptedLocal.set(id,rows);pending.delete(id);}
          catch(err){localError=issue("fallback-write",err);}
        }
      }catch(e){lastError=issue("encrypt",e);}
      finally{writing.delete(id);notify();}
    }
    const ready=new Promise(resolve=>{
      let settled=false,timer;
      const done=()=>{if(settled)return;settled=true;clearTimeout(timer);resolve();notify();};
      const fail=e=>{primary="unavailable";lastError=issue("open",e);done();notify();};
      void readLocal().catch(()=>{});
      try{
        if(!scope.indexedDB){fail({name:"StorageUnavailable"});return;}
        const req=scope.indexedDB.open("prism-cost-v1",2);
        timer=setTimeout(()=>fail({name:"TimeoutError"}),10000);
        req.onupgradeneeded=()=>{
          const d=req.result;
          if(!d.objectStoreNames.contains("daily"))d.createObjectStore("daily",{keyPath:"key"});
          if(!d.objectStoreNames.contains("keys"))d.createObjectStore("keys",{keyPath:"id"});
          if(!d.objectStoreNames.contains("encrypted"))d.createObjectStore("encrypted",{keyPath:"id"});
        };
        req.onsuccess=()=>{void(async()=>{
          if(closed){req.result.close();done();return;}
          db=req.result;db.onversionchange=()=>{try{db?.close();}catch{}db=null;fail({name:"VersionChange"});};
          try{await loadKey();primary="ready";lastError=null;await refresh();done();
            for(const [id,rows]of pending)void persist(id,rows);
          }catch(e){primary="unavailable";lastError=issue("key",e);await readLocal();done();notify();}
        })().catch(e=>fail(e));};
        req.onerror=()=>fail(req.error);req.onblocked=()=>fail({name:"BlockedError"});
      }catch(e){fail(e);}
    });
    function record(row){
      let e;try{e=costEntry(row);}catch{return;}
      const id=randomId();pending.set(id,[e]);notify();
      void ready.then(()=>persist(id,[e])).catch(e=>{lastError=issue("encrypt",e);notify();});
    }
    function snapshot(){
      const all=new Map(),merge=rows=>{for(const e of rows)all.set(e.key,addCost(all.get(e.key),e));};
      const journal=new Map([...encryptedDB,...encryptedLocal]);
      for(const [id,rows]of pending)if(!journal.has(id))journal.set(id,rows);
      for(const rows of journal.values())merge(rows);
      merge(legacyDB.values());
      for(const old of legacyLocal.values())if(!journal.has(old.id))merge(old.rows);
      let unsaved=0;for(const [id,rows]of pending)if(!encryptedDB.has(id)&&!encryptedLocal.has(id))for(const e of rows)unsaved+=e.count;
      const encrypted=!!key&&verified&&legacyDB.size===0&&legacyLocal.size===0;
      const state=primary==="loading"?"loading":unsaved?(key&&writing.size===pending.size?"saving":"memory"):primary==="ready"?"persistent":key?"fallback":"memory";
      return {state,rows:[...all.values()],storage:{primary,error:lastError,localError,localReadable,encrypted,unsaved,legacyRecords:legacyDB.size+legacyLocal.size}};
    }
    return {record,snapshot,refresh,stop(){closed=true;}};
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
    if(typeof p.service_tier==="string")q.service_tier=["auto","standard_only","priority","standard","flex"].includes(p.service_tier)?p.service_tier:"other";
    if(typeof p.speed==="string")q.speed=["normal","standard","fast"].includes(p.speed)?p.speed:"other";
    if(typeof p.inference_geo==="string")q.inference_geo=["global","us"].includes(p.inference_geo)?p.inference_geo:"other";
    return q;
  }
  // Only numeric text counters are retained. Never buffer visible output or store message text.
  const emptyText=()=>({han:0,latin:0,other:0,inWord:false});
  const textCounts=c=>({han:c.han,latin:c.latin,other:c.other});
  function countText(state,text){
    if(typeof text!=="string")return;
    for(const char of text){
      if(/\p{Script=Han}/u.test(char)){state.han++;state.inWord=false;}
      else if(/[\p{Script=Latin}\p{Number}]/u.test(char)){if(!state.inWord)state.latin++;state.inWord=true;}
      else if(/[\p{Mark}'’\-]/u.test(char)&&state.inWord){}
      else{if(/\p{Letter}/u.test(char))state.other++;state.inWord=false;}
    }
  }
  function countVisible(content){
    const s=emptyText();
    if(typeof content==="string")countText(s,content);
    else if(Array.isArray(content))for(const block of content){
      if(block?.type==="text"){s.inWord=false;countText(s,block.text);}
    }
    return textCounts(s);
  }
  function addText(a,b){return {han:(a?.han??0)+(b?.han??0),latin:(a?.latin??0)+(b?.latin??0),other:(a?.other??0)+(b?.other??0)};}
  function visibleConversation(messages){
    if(!Array.isArray(messages))return null;
    const c={user:textCounts(emptyText()),assistant:textCounts(emptyText())};
    for(const m of messages)if(m?.role==="user"||m?.role==="assistant")c[m.role]=addText(c[m.role],countVisible(m.content));
    return c;
  }
  function costAnalogy(e){
    if(!e?.priced||!Number.isFinite(e.high)||e.high<=0)return null;
    const tiers=[[0,"不到一颗糖果 🍬"],[.10,"一颗糖果 🍬"],[1,"一瓶矿泉水 💧"],[3,"一杯咖啡 ☕️"],[7,"一份三明治 🥪"],[15,"一张电影票 🎟️"],[25,"一顿餐厅晚餐 🍽️"],[50,"一篮杂货 🛒"],[100,"一次短途旅行 🧳"]];
    const at=n=>tiers.reduce((r,t)=>n>=t[0]?t[1]:r,tiers[0][1]);
    const low=at(e.low),high=at(e.high);
    return "约相当于 "+(low===high?low:low+" – "+high);
  }
  function lengthAnalogy(n,lang){
    if(n<=0)return null;
    const tiers=lang==="han"?[[0,"几句话"],[100,"一篇帖子"],[500,"一篇短文"],[1500,"一篇长文"],[5000,"一篇短篇故事"],[20000,"一部短篇小说"],[60000,"一部中篇小说"],[100000,"一部长篇小说"]]:
    [[0,"几句话"],[50,"一篇帖子"],[250,"一篇短文"],[1000,"一篇长文"],[3000,"一篇短篇故事"],[7500,"一部短篇小说"],[17500,"一部中篇小说"],[40000,"一部长篇小说"]];
    return tiers.reduce((r,t)=>n>=t[0]?t[1]:r,tiers[0][1]);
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
        out.conversation=visibleConversation(p.messages);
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

  function createProbe(scope, onChange = () => {}, onFinish = () => {}) {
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
        conversation:r.conversation?{user:{...r.conversation.user},assistant:{...r.conversation.assistant}}:null,visibleOutput:textCounts(r.visibleOutput),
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
      try { onFinish(t.row); } catch {}
      notify();
    }
    const goodUsage = t => isCount(t.row.usage.input_tokens) && isCount(t.row.usage.output_tokens);
    function billingMeta(r,u){
      if(!u||typeof u!=="object")return;
      if(typeof u.service_tier==="string")r.serviceTier=identifier(u.service_tier)??"other";
      if(typeof u.speed==="string")r.speed=["standard","normal","fast"].includes(u.speed)?u.speed:"other";
      if(typeof u.inference_geo==="string")r.inferenceGeo=["global","us","not_available"].includes(u.inference_geo)?u.inference_geo:"other";
    }
    function event(t, e) {
      if (!active.has(t) || !e || typeof e !== "object") return;
      const r = t.row;
      r.events++;
      if(r.firstEventMs===null)r.firstEventMs=Math.round(performance.now()-t.started);
      if(e.type==="content_block_delta"&&e.delta?.type==="text_delta"&&r.firstTextMs===null)r.firstTextMs=Math.round(performance.now()-t.started);
      if(e.type==="content_block_start"&&e.content_block?.type==="text"){
        r.visibleOutput.inWord=false;countText(r.visibleOutput,e.content_block.text);
      }else if(e.type==="content_block_delta"&&e.delta?.type==="text_delta"){
        countText(r.visibleOutput,e.delta.text);
      }else if(e.type==="content_block_stop"){r.visibleOutput.inWord=false;}
      if (e.type === "message_start") {
        r.model = modelName(e.message?.model) ?? r.model;
        mergeUsage(r.usage, e.message?.usage);
        billingMeta(r,e.message?.usage);
      } else if (e.type === "message_delta") {
        mergeUsage(r.usage, e.usage);
        billingMeta(r,e.usage);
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
              Object.assign(t.row.visibleOutput,countVisible(value?.content));
              t.row.firstEventMs=Math.round(performance.now()-t.started);
              billingMeta(t.row,value?.usage);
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
        status:"pending",transport:null,http:null,events:0,capturePath:null,chunks:0,bytes:0,usage:{},visibleOutput:emptyText(),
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

  /* Embedded Prism Wordmark subset derived from Allura-Regular.ttf.
   * Original source: https://github.com/google/fonts/tree/main/ofl/allura
   * Font software (including the renamed subset) remains under SIL OFL 1.1.
   * No external font request is made. Full license follows:
Copyright 2010 The Allura Project Authors (https://github.com/googlefonts/allura)

This Font Software is licensed under the SIL Open Font License, Version 1.1.
This license is copied below, and is also available with a FAQ at:
http://scripts.sil.org/OFL


-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded, 
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.

  */
  const WORDMARK_FONT = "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";
  const clamp=(n,lo,hi)=>Math.max(lo,Math.min(hi,n));
  function floatingGeometry(view,button,position){
    const margin=8,gap=8;
    const left=view.left+margin,top=view.top+margin;
    const right=Math.max(left,view.left+view.width-margin-button.width);
    const bottom=Math.max(top,view.top+view.height-margin-button.height);
    const x=left+(right-left)*clamp(position.x,0,1),y=top+(bottom-top)*clamp(position.y,0,1);
    const panelWidth=Math.max(0,Math.min(440,view.width-margin*2));
    const below=Math.max(0,view.top+view.height-margin-(y+button.height+gap)),above=Math.max(0,y-top-gap);
    const desired=Math.min(650,view.height*.66);
    const side=below>=desired||below>=above?"below":"above";
    const panelHeight=Math.min(desired,side==="below"?below:above);
    const panelX=clamp(x+button.width-panelWidth,left,Math.max(left,view.left+view.width-margin-panelWidth));
    return {x,y,left,top,right,bottom,panelX,panelWidth,panelHeight,side,gap};
  }
  function createFloatingLayout(scope,host,badge,panel){
    const key="prism.position.v1";
    let position={x:1,y:.17},drag=null,suppressUntil=0,observer=null;
    try{const p=JSON.parse(scope.localStorage.getItem(key));if(p&&Number.isFinite(p.x)&&Number.isFinite(p.y))position={x:clamp(p.x,0,1),y:clamp(p.y,0,1)};}catch{}
    function geometry(){
      const v=scope.visualViewport;
      const view={left:v?.offsetLeft??0,top:v?.offsetTop??0,width:v?.width??scope.innerWidth,height:v?.height??scope.innerHeight};
      const r=badge.getBoundingClientRect();
      return floatingGeometry(view,{width:r.width||90,height:r.height||38},position);
    }
    function update(){
      const g=geometry();
      host.style.left=g.x+"px";host.style.top=g.y+"px";host.style.right="auto";host.style.bottom="auto";
      panel.style.width=g.panelWidth+"px";panel.style.height=g.panelHeight+"px";
      panel.style.left=(g.panelX-g.x)+"px";
      panel.style.top=g.side==="below"?"calc(100% + 8px)":"auto";
      panel.style.bottom=g.side==="above"?"calc(100% + 8px)":"auto";
    }
    function down(e){
      if(e.button!==0||e.isPrimary===false||drag)return;
      // A new real press should never be swallowed by the prior drag.
      suppressUntil=0;
      const g=geometry();drag={id:e.pointerId,dx:e.clientX,dy:e.clientY,x:g.x,y:g.y,moved:false};
      try{badge.setPointerCapture(e.pointerId);}catch{}
    }
    function move(e){
      if(!drag||drag.id!==e.pointerId)return;
      const dx=e.clientX-drag.dx,dy=e.clientY-drag.dy;
      if(!drag.moved&&Math.hypot(dx,dy)<7)return;
      drag.moved=true;
      if(e.cancelable)e.preventDefault();
      const g=geometry();
      position={x:g.right===g.left?position.x:clamp((drag.x+dx-g.left)/(g.right-g.left),0,1),
                y:g.bottom===g.top?position.y:clamp((drag.y+dy-g.top)/(g.bottom-g.top),0,1)};
      update();
    }
    function up(e){
      if(!drag||drag.id!==e.pointerId)return;
      const moved=drag.moved;drag=null;
      if(moved){suppressUntil=Date.now()+750;try{scope.localStorage.setItem(key,JSON.stringify(position));}catch{}}
    }
    function click(e){if(Date.now()<suppressUntil){e.preventDefault();e.stopImmediatePropagation();suppressUntil=0;}}
    const listeners=[["pointerdown",down],["pointermove",move],["pointerup",up],["pointercancel",up],["lostpointercapture",up]];
    for(const [name,fn]of listeners)badge.addEventListener(name,fn);
    badge.addEventListener("click",click,true);
    scope.addEventListener("resize",update);
    scope.visualViewport?.addEventListener("resize",update);
    scope.visualViewport?.addEventListener("scroll",update);
    try{observer=new scope.ResizeObserver(update);observer.observe(badge);}catch{}
    update();
    return {update,stop(){for(const [name,fn]of listeners)badge.removeEventListener(name,fn);badge.removeEventListener("click",click,true);scope.removeEventListener("resize",update);scope.visualViewport?.removeEventListener("resize",update);scope.visualViewport?.removeEventListener("scroll",update);observer?.disconnect();}};
  }
  function mount(scope) {
    if (scope[SLOT]) return;
    if (!scope.document?.documentElement) return;
    let host, shadow, panel, badge, list, status, pause, previewButton, probe, tabs, note, header;
    let ledger, wordmarkFont, floating, costDay=null, costClock=null;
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
    function show(tabName,id=null){renderKey=null;tab=tabName;if(tab==="cost")ledger?.refresh();selected=id;view="overview";section="system";compareTo=null;list.scrollTop=0;render();}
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
      if(row.status!=="complete")block.append(el("p","已获取部分用量。","muted"));
    }
    function detailOverview(parent,row){
      cacheCard(parent,row);
      milestoneBlock(parent,row);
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
        const seen=new Map();for(const t of m.toolList)seen.set(t.name,(seen.get(t.name)||0)+1);
        for(const t of m.toolList){
          const d=el("details",null,"tool");const title=el("summary",t.name+" · "+fmt(t.definitionChars)+" chars");
          d.append(title,kv("Description",fmt(t.descriptionChars)+" chars"),kv("Schema",fmt(t.schemaChars)+" chars"),kv("参数",fmt(t.parameters)),kv("缓存标记",t.cache?(t.cache.ttl??"default"):"—"));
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
        b.append(el("p","默认不保留正文。开启上方「临时正文」后，发送正常消息即可查看之后捕获的请求。","muted"));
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
      if(!n)tools.append(el("p","工具名称和记录的长度无变化。","muted"));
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
      block.append(el("p","仅统计最近保留的完整 API 请求。"+(data.rows.length-completed.length)+" 个未完整计入。","muted"));
      const models=group(parent,"按模型");
      for(const name of new Set(completed.map(r=>r.model??"unknown"))){
        const rs=completed.filter(r=>(r.model??"unknown")===name);const e=el("div",null,"model");e.append(el("strong",name),kv("请求数",fmt(rs.length)),kv("Input",fmt(sum(rs,r=>r.inputTotal))),kv("Output",fmt(sum(rs,r=>r.usage.output_tokens))));models.append(e);
      }
    }
    function milestoneBlock(parent,row){
      const block=group(parent,"对话里程碑");
      if(!row?.conversation){block.append(el("p","本次请求的消息正文不可观察，无法推算完整长度。","muted"));return;}
      const user=row.conversation.user,assistant=addText(row.conversation.assistant,row.visibleOutput),total=addText(user,assistant);
      const card=el("div",null,"cost-summary");
      card.append(el("div","当前捕获的对话文字","cost-label"));
      if(total.han)card.append(el("div",fmt(total.han)+" 字","milestone-total"),el("div","约相当于"+lengthAnalogy(total.han,"han"),"muted"));
      if(total.latin)card.append(el("div",fmt(total.latin)+" 词","milestone-total"),el("div","约相当于"+lengthAnalogy(total.latin,"latin"),"muted"));
      if(!total.han&&!total.latin)card.append(el("div","暂无中文或英文文字","muted"));
      if(total.other)card.append(el("div","其他文字 "+fmt(total.other)+" 字符","muted"));
      block.append(card);
      const label=c=>[c.han?fmt(c.han)+" 字":null,c.latin?fmt(c.latin)+" 词":null,c.other?fmt(c.other)+" 其他字符":null].filter(Boolean).join(" · ")||"0";
      block.append(kv("你的文字",label(user)),kv("AI 的文字（含本次回复）",label(assistant)));
      if(row.status!=="complete")block.append(el("p","当前答复尚未完整捕获，数字可能继续变化。","muted"));
    }
    function milestoneView(parent,data){
      const row=data.rows[0];
      if(!row){parent.append(el("p","发送一条 Claude 消息后查看里程碑。","empty"));return;}
      parent.append(el("div","最近捕获 · "+new Date(row.time).toLocaleString(),"muted"));
      milestoneBlock(parent,row);
      parent.append(el("p","此处显示最近一次实际 API 请求所带的对话。更多请求的里程碑可在 Inspector 详情查看。","muted"));
    }
    const dollars=n=>"$"+n.toFixed(n>0&&n<.01?4:2);
    const costLabel=e=>e.count>0&&!e.priced?"未计价":Math.abs(e.high-e.low)<1e-10?dollars(e.low):dollars(e.low)+" – "+dollars(e.high);
    function costView(parent,data){
      const ledgerData=ledger.snapshot(), today=dayUTC(), yesterday=dayUTC(Date.now()-86400000);
      const day=costDay??today;
      const dates=[...new Set([today,yesterday,day,...ledgerData.rows.map(e=>e.day)])].sort().reverse();
      const top=group(parent,null);top.classList.add("cost-overview");
      const controls=el("div",null,"head cost-controls");
      const picker=el("select");picker.setAttribute("aria-label","账本日期");
      const current=el("option","今日 · "+today);current.value="today";picker.append(current);
      for(const d of dates.filter(d=>d!==today)){const op=el("option",(d===yesterday?"昨日 · ":"")+d);op.value=d;picker.append(op);}
      picker.value=costDay===null||day===today?"today":day;
      picker.addEventListener("change",()=>{costDay=picker.value==="today"?null:picker.value;render();});
      controls.append(picker,el("span","UTC 00:00 换日","muted"));top.append(controls);
      const rows=ledgerData.rows.filter(e=>e.day===day);
      const sum=rows.reduce(addCost,addCost(null,{}));
      const label=day===today?"今日估算费用":day+" 估算费用";
      const summary=el("div",null,"cost-summary");
      summary.append(el("div",label,"cost-label"),el("div",ledgerData.state==="loading"?"读取中…":costLabel(sum),"cost-total"));
      const analogy=ledgerData.state!=="loading"?costAnalogy(sum):null;
      if(analogy)summary.append(el("div",analogy,"cost-analogy"));
      if(day===today)summary.append(el("div","下次换日（当地时间） "+new Date(nextUTC()).toLocaleTimeString([],{hour:"2-digit",minute:"2-digit"}),"muted"));
      else summary.append(el("div",day+" · UTC","muted"));
      top.append(summary);
      if(ledgerData.state==="memory"&&ledgerData.storage.unsaved)top.append(el("p","⚠ 本地数据库不可用或部分写入失败；当前数字可能不完整，未保存的记录重启会丢失。","muted"));
      else if(ledgerData.state==="memory")top.append(el("p","本地数据库暂不可用。","muted"));
      else if(ledgerData.state==="fallback")top.append(el("p","加密备用存储 · 原账本暂不可见","muted"));
      else if(ledgerData.storage.error?.phase==="write")top.append(el("p","部分请求已存入加密备用存储。","muted"));
      else if(ledgerData.storage.error||ledgerData.storage.localError)top.append(el("p","账本读取或迁移异常","muted"));
      if(data.rows.some(r=>r.status==="pending"))top.append(el("p","正在读取的请求将在结束后入账。","muted"));
      const counts=el("div",null,"cost-counts");
      counts.append(el("span",fmt(sum.count)+" 次请求"),el("span",fmt(sum.priced)+" 已计价"));
      if(sum.partial+sum.unpriced)counts.append(el("span",fmt(sum.partial+sum.unpriced)+" 未计价","cost-incomplete"));
      top.append(counts);
      if(sum.partial||sum.unpriced)top.append(el("p",fmt(sum.partial)+" 个未完整结束 · "+fmt(sum.unpriced)+" 个费率未知或特殊计费。未加入金额。","muted"));
      const tokens=group(parent,"Token 明细 · 完整请求");
      tokens.append(kv("未缓存输入",fmt(sum.uncached)),kv("缓存写入",fmt(sum.write)),kv("缓存读取",fmt(sum.read)),kv("输出",fmt(sum.output)));
      const models=group(parent,"按模型");
      const modelRows=new Map();
      for(const e of rows)modelRows.set(e.model,addCost(modelRows.get(e.model),e));
      for(const e of [...modelRows.values()].sort((a,b)=>b.high-a.high)){
        models.append(kv(e.model+(e.unpriced||e.partial?" · 部分未计价":""),costLabel(e)+" · "+fmt(e.count)+" 次"));
      }
      if(!rows.length)models.append(el("p","当天暂无 Prism 记录。","muted"));
      const history=group(parent,"最近 7 天");
      for(let i=0;i<7;i++){
        const d=dayUTC(Date.now()-i*86400000),v=ledgerData.rows.filter(e=>e.day===d).reduce(addCost,addCost(null,{}));
        const b=action("",()=>{costDay=i?d:null;render();},"cost-day");
        b.setAttribute("aria-pressed",String(day===d));
        b.append(el("span",i===0?"今日 · "+d:i===1?"昨日 · "+d:d),el("strong",costLabel(v)));history.append(b);
      }
      const about=el("details",null,"cost-about");
      about.append(el("summary","计费与存储说明","muted"),el("p","按请求开始时间归日；不含税、额外工具费用、Bedrock、未观察到的请求。缓存 TTL 不明时显示区间。费率版本 "+RATE_DATE+"；历史金额不重新计算。清空 Inspector 不影响账本。","muted"));
      parent.append(about);
    }
    const FOLIO_DEFAULT_FONT='FolioQuotes,FolioHyphen,FolioFigures,"Sorts Mill Goudy",FolioRU,FolioKO,FolioJP,"Songti SC","宋体-简","STSongti-SC-Regular","STSong",Georgia,"Apple Color Emoji",serif';
    function syncPanelFont(){
      if(!panel)return;
      let family=FOLIO_DEFAULT_FONT;
      try{
        const selectors=['[data-element-id="chat-input-textbox"]','[data-element-id="current-chat-title"]','[data-element-id="model-picker-menu-button"]','body'];
        for(const selector of selectors){
          const node=scope.document.querySelector(selector);
          if(!node)continue;
          const computed=scope.getComputedStyle(node).fontFamily;
          // Recognize Folio's own stack, not unrelated icon fonts or app styles.
          if(typeof computed==="string"&&computed.length<1000&&/FolioQuotes|FolioHyphen|FolioFigures|Sorts Mill Goudy|IM Fell English|Huiwen-mincho|FolioLocalCN/i.test(computed)){
            family=computed;break;
          }
        }
      }catch{}
      if(panel.style.getPropertyValue("--prism-panel-font")!==family)panel.style.setProperty("--prism-panel-font",family);
    }
    function render(){
      if(!probe||!badge)return;
      const data=probe.inspect();
      badge.setAttribute("aria-label","Prism"+(data.rows.length?" · "+data.rows.length+" 个请求":""));
      badge.title="Prism"+(data.rows.length?" · "+data.rows.length:"");
      if(!expanded)return;
      floating?.update();
      syncPanelFont();
      panel.dataset.tab=tab;panel.dataset.preview=String(data.previewEnabled);
      status.textContent=!data.attached?"Hook 已被其他扩展替换":data.enabled?"观察中 · Anthropic direct":"已暂停";
      pause.textContent=data.enabled?"暂停":"继续";
      previewButton.textContent=data.previewEnabled?"关闭临时正文":"临时正文";
      previewButton.setAttribute("aria-pressed",String(data.previewEnabled));
      note.textContent=data.previewEnabled?"临时正文已开启。最新 3 个新请求，最多 5 分钟，仅内存，关闭可清除。":ledger.snapshot().storage.encrypted?"本地元数据 · 已做加密处理":"本地元数据";
      if(data.skipped)note.textContent+=(note.textContent?" · ":"")+"跳过 "+data.skipped+" 个并发请求";
      note.hidden=!note.textContent;
      tabs.replaceChildren(nav([["requests","Inspector"],["stats","Tokens"],["cost","Cost"],["milestone","里程碑"]],tab,id=>show(id)));
      const row=data.rows.find(r=>r.id===selected);
      // Request details are static after capture; avoid recreating long previews on every SSE delta.
      const key=tab==="requests"&&row&&view==="request" ? [row.id,section,row.previewAvailable,data.previewEnabled].join(":") : null;
      if(key!==null&&key===renderKey)return;
      renderKey=key;
      const oldScroll=list.scrollTop;
      // Preserve expanded tool rows on live metadata refresh.
      const opened=[...list.querySelectorAll("details[open] summary")].map(n=>n.textContent);
      list.replaceChildren();
      if(tab==="cost")costView(list,data);else if(tab==="milestone")milestoneView(list,data);else if(tab==="stats")statistics(list,data);else if(row)detail(list,row,data);else requestList(list,data);
      for(const d of list.querySelectorAll("details"))if(opened.includes(d.querySelector("summary")?.textContent))d.open=true;
      list.scrollTop=oldScroll;
    }
    function update(){if(renderTimer!==null)return;renderTimer=setTimeout(()=>{renderTimer=null;try{render();}catch{}},180);}
    function dropWordmark(){try{if(wordmarkFont)scope.document.fonts?.delete(wordmarkFont);}catch{}wordmarkFont=null;}
    function dispose(){try{clearTimeout(renderTimer);clearInterval(costClock);probe?.stop();ledger?.stop();}finally{floating?.stop();dropWordmark();host?.remove();delete scope[SLOT];}}
    try{
      ledger=createLedger(scope,update);
      probe=createProbe(scope,update,row=>ledger.record(row));
      costClock=setInterval(()=>{if(expanded&&tab==="cost"){ledger.refresh();update();}},15000);
      host=el("div");host.id="prism-probe-host-v01";
      shadow=host.attachShadow({mode:"open"});
      // Use an in-memory binary FontFace rather than an external URL, even in Safari/PWA.
      try {
        if(typeof scope.FontFace==="function" && scope.document.fonts && typeof scope.atob==="function"){
          const bytes=Uint8Array.from(scope.atob(WORDMARK_FONT),c=>c.charCodeAt(0));
          wordmarkFont=new scope.FontFace("Prism Wordmark 032",bytes);
          scope.document.fonts.add(wordmarkFont);
          void wordmarkFont.load().catch(()=>{});
        }
      }catch{dropWordmark();}
      const style=el("style");
      style.textContent=`
        :host{all:initial;position:fixed;right:8px;top:18vh;bottom:auto;display:block;width:max-content;max-width:calc(100vw - 16px);z-index:2147483000;font:13px -apple-system,BlinkMacSystemFont,system-ui,sans-serif;color:#203330}
        *{box-sizing:border-box}button,select{font:inherit;color:inherit;cursor:pointer;background:var(--surface);border:1px solid var(--line);border-radius:8px;padding:8px 10px}button:hover{background:var(--soft)}button:focus-visible,select:focus-visible,pre:focus-visible{outline:2px solid #438b7b;outline-offset:2px}
        .badge{--badge-glass:rgba(237,246,244,.42);--badge-rim:rgba(135,155,173,.48);--badge-glow:rgba(50,83,88,.16);--badge-letters:#425650;--badge-highlight:rgba(255,255,255,.75);--badge-inner:rgba(255,255,255,.5);position:relative;display:flex;align-items:center;gap:6px;margin-left:auto;flex:none;width:auto;height:38px;padding:0 12px 0 9px;border-radius:20px;border:1px solid var(--badge-rim);background:linear-gradient(154deg,var(--badge-highlight) 0%,transparent 54%),var(--badge-glass);color:var(--badge-letters);-webkit-backdrop-filter:blur(14px) saturate(1.2);backdrop-filter:blur(14px) saturate(1.2);box-shadow:0 3px 12px var(--badge-glow),inset 0 1px 2px var(--badge-inner),inset 0 -2px 4px rgba(117,149,168,.08);white-space:nowrap;transition:box-shadow .16s;touch-action:none;user-select:none;-webkit-user-select:none;-webkit-touch-callout:none}
        .badge:hover,.badge[aria-expanded="true"]{background:linear-gradient(154deg,var(--badge-highlight) 0%,transparent 54%),var(--badge-glass);box-shadow:0 4px 15px var(--badge-glow),inset 0 1px 2px var(--badge-inner),inset 0 -2px 4px rgba(117,149,168,.08)}
        .prism-mark{display:block;width:25px;height:24px;position:relative;flex:none;color:var(--badge-rim);pointer-events:none}
        .prism-stroke{position:absolute;display:block;left:var(--x);top:var(--y);width:var(--length);height:1.15px;background:currentColor;border-radius:1px;transform:translateY(-50%) rotate(var(--angle));transform-origin:left center}
        .prism-rear{height:.85px;opacity:.60}
        .prism-wordmark{display:block;white-space:nowrap;line-height:1;font:400 23px "Prism Wordmark 032","Snell Roundhand","Apple Chancery","Brush Script MT",cursive;padding-right:2px;pointer-events:none}
        @media(prefers-reduced-motion:reduce){.badge{transition:none}}
        .panel{position:absolute;font-family:var(--prism-panel-font,"Sorts Mill Goudy","Songti SC","宋体-简",Georgia,serif);font-variant-numeric:lining-nums;font-feature-settings:"lnum" 1,"onum" 0;--surface:#fcfdfc;--soft:#eef3f1;--line:#dbe5e1;--muted:#627771;width:min(440px,calc(100vw - 24px));height:min(66vh,650px);display:flex;flex-direction:column;background:var(--surface);border:1px solid var(--line);border-radius:15px;padding:13px;box-shadow:0 10px 36px #0003;overflow:hidden}
        .panel[hidden],.note[hidden]{display:none!important}.head,.actions{display:flex;align-items:center;justify-content:space-between;gap:7px;flex-wrap:wrap}.brand{display:flex;align-items:baseline;gap:8px;min-width:0}.version{white-space:nowrap}.title{font:600 29px "Prism Wordmark 032","Snell Roundhand","Apple Chancery",cursive;letter-spacing:0;line-height:1.05}.muted,.note{color:var(--muted);font-size:11px;line-height:1.45}.state{font-size:10px;background:var(--soft);padding:4px 7px;border-radius:5px;white-space:nowrap}
        .actions{justify-content:flex-start;margin:9px 0;gap:5px}.actions button{font-size:11px;padding:7px 8px}.actions .preview-link{font-size:10px;color:var(--muted);padding:7px 3px;border:none;background:transparent;border-radius:0;text-decoration:underline;text-underline-offset:2px;white-space:nowrap}.actions .preview-link:hover{color:inherit;background:transparent}.actions .preview-link[aria-pressed="true"]{font-weight:600}.actions .clear-records{margin-left:auto;color:#a73b40;border-color:#e6b1af;background:#fff2f0}.actions .clear-records:hover{background:#fce1de}.note{margin:5px 0}.tabs{display:flex;gap:5px;border-bottom:1px solid var(--line);padding:5px 0}.tabs button{flex:1;border-color:transparent;background:none;font-size:12px;font-weight:600;white-space:nowrap;min-width:0;padding:8px 4px}.tabs .active{background:var(--soft);border-color:var(--line)}
        .body{min-height:0;flex:1;overflow:auto;overscroll-behavior:contain;padding:8px 1px 10px}.request{display:block;width:100%;text-align:left;padding:12px;border:1px solid var(--line);margin:0 0 9px;background:var(--surface);border-radius:10px;overflow-wrap:anywhere}.metrics{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;margin:9px 0}.metrics div{background:var(--soft);padding:8px;border-radius:7px;min-width:0}.metrics small{display:block;color:var(--muted);font-size:10px}.metrics b{display:block;font-size:15px;margin-top:3px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
        .group{border-bottom:1px solid var(--line);padding:10px 0}.group:last-child{border-bottom:none}h2{font-size:17px;line-height:1.3;overflow-wrap:anywhere;margin:10px 0 3px}h3{font-size:12px;letter-spacing:.1px;margin:0 0 8px}.kv{display:flex;justify-content:space-between;align-items:baseline;gap:12px;padding:6px 0;border-bottom:1px solid var(--line);font-size:12px;overflow-wrap:anywhere}.kv:last-child{border-bottom:0}.kv span{color:var(--muted);min-width:0}.kv strong{font-weight:600;text-align:right;max-width:62%;min-width:0;font-variant-numeric:tabular-nums}.meter{height:9px;border-radius:5px;display:flex;overflow:hidden;background:var(--soft);margin:8px 0}.meter div{min-width:0}.uncached{background:#91a5b2}.write{background:#dca578}.read{background:#6a9f88}.code{font:11px ui-monospace,SFMono-Regular,monospace;background:var(--soft);padding:9px;border-radius:8px;white-space:pre-wrap;word-break:break-word;overflow:auto;max-height:300px;margin:8px 0}.tool{padding:8px;border:1px solid var(--line);border-radius:8px;margin:5px 0}.tool summary{cursor:pointer;overflow-wrap:anywhere;font-size:12px;font-weight:600}.empty{color:var(--muted);padding:16px 4px}.subtle{padding:5px 7px}.model{padding:7px 0;margin-bottom:5px}
        @media(prefers-color-scheme:dark){:host{color:#e5eeea}.panel{--surface:#1b2825;--soft:#293b36;--line:#374d45;--muted:#a4bab3}.actions .clear-records{color:#f3aaa7;border-color:#825254;background:#3d2a2d}.actions .clear-records:hover{background:#523339}.badge{--badge-glass:rgba(178,204,207,.09);--badge-rim:rgba(203,222,236,.38);--badge-glow:rgba(0,0,0,.30);--badge-letters:#e2ede8;--badge-highlight:rgba(219,241,241,.18);--badge-inner:rgba(230,247,246,.09)}}
        .panel[data-tab="cost"][data-preview="false"] .actions,.panel[data-tab="milestone"][data-preview="false"] .actions{display:none}
        .cost-overview{padding-top:4px}.cost-controls{gap:8px;margin-bottom:9px}.cost-controls select{max-width:65%;font-size:12px;padding:6px 8px;background:var(--surface)}
        .cost-summary{padding:13px 14px 12px;border:1px solid var(--line);border-radius:10px;background:var(--soft)}
        .cost-label{font-size:11px;color:var(--muted)}.cost-total{font-size:24px;line-height:1.25;font-weight:650;letter-spacing:-.55px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere;margin:4px 0 7px}
        .cost-counts{display:flex;align-items:center;flex-wrap:wrap;gap:6px 12px;padding:9px 1px 0;color:var(--muted);font-size:11px;font-variant-numeric:tabular-nums}.cost-incomplete{color:inherit;border-bottom:1px dotted currentColor}
        .cost-day{display:flex;justify-content:space-between;align-items:center;width:100%;gap:8px;margin:0;text-align:left;font-size:12px;padding:9px 6px;border:0;border-bottom:1px solid var(--line);border-radius:0;background:none}.cost-day:last-child{border-bottom:none}.cost-day[aria-pressed="true"]{background:var(--soft);border-radius:6px}.cost-day span{color:var(--muted)}.cost-day strong{font-weight:600;font-variant-numeric:tabular-nums}
        .cost-analogy{font-size:13px;margin:3px 0 8px;color:var(--muted)}.milestone-total{font-size:24px;font-weight:650;font-variant-numeric:tabular-nums;margin:7px 0 3px;overflow-wrap:anywhere}
        .cost-about{padding:11px 0 0}.cost-about summary{cursor:pointer}
      `;
      panel=el("div",null,"panel");panel.hidden=true;panel.setAttribute("role","region");panel.setAttribute("aria-label","Prism Inspector");
      header=el("div",null,"head");const brand=el("div",null,"brand");brand.append(el("span","Prism","title"),el("span",VERSION,"muted version"));header.append(brand,action("关闭",closePanel));
      status=el("div",null,"muted");note=el("p",null,"note");list=el("div",null,"body");tabs=el("div");
      const actions=el("div",null,"actions");
      pause=action("暂停",()=>{probe.snapshot().enabled?probe.pause():probe.resume();render();});
      previewButton=action("临时正文",()=>{
        if(probe.inspect().previewEnabled){probe.clearPreviews();render();return;}
        if(!probe.snapshot().enabled)return;
        if(scope.confirm("开启临时正文？仅在内存保留最近 3 次新请求，最多 5 分钟。")){probe.enablePreview();render();}
      },"preview-link");
      const copy=action("复制诊断",async()=>{
        try{await navigator.clipboard.writeText(JSON.stringify({...probe.snapshot(),costStorage:ledger.snapshot().storage},null,2));copy.textContent="已复制";}
        catch{copy.textContent="复制失败";}
      });
      const clearRecords=action("清空记录",()=>{probe.clear();show("requests");},"clear-records");
      clearRecords.title="清空 Inspector 记录，不影响 Cost 账本";
      actions.append(pause,copy,action("卸载",dispose),previewButton,clearRecords);
      panel.append(header,status,note,actions,tabs,list);
      badge=action("",()=>{if(expanded){closePanel();return;}expanded=true;panel.hidden=false;badge.setAttribute("aria-expanded","true");if(tab==="cost")ledger.refresh();render();});
      badge.className="badge";badge.setAttribute("aria-expanded","false");badge.setAttribute("aria-label","Prism");
      const mark=el("span",null,"prism-mark");mark.setAttribute("aria-hidden","true");
      const rearEdges=[[12.500,1.000,11.546,121.154],[12.500,1.000,11.546,58.846],[4.852,9.876,1.953,30.964],[20.092,9.876,1.905,148.173],[6.527,10.881,11.947,0.000],[6.527,10.881,11.468,118.811],[18.473,10.881,11.468,61.189],[6.527,10.881,11.834,59.685],[18.473,10.881,11.834,120.315],[1.000,20.930,11.501,0.834],[12.500,21.097,11.501,-0.834],[12.500,21.097,2.010,90.000]];
      const frontEdges=[[12.500,1.000,11.717,130.749],[4.852,9.876,11.705,109.213],[1.000,20.930,11.704,10.720],[12.500,23.107,11.704,-10.720],[24.000,20.930,11.724,-109.470],[20.092,9.876,11.680,-130.542],[4.852,9.876,15.240,0.000],[4.852,9.876,15.282,59.970],[20.092,9.876,15.254,119.849]];
      function edge([x,y,length,angle],rear){
        const stroke=el("span",null,"prism-stroke"+(rear?" prism-rear":""));
        stroke.style.setProperty("--x",x+"px");stroke.style.setProperty("--y",y+"px");
        stroke.style.setProperty("--length",length+"px");stroke.style.setProperty("--angle",angle+"deg");
        mark.append(stroke);
      }
      rearEdges.forEach(e=>edge(e,true));frontEdges.forEach(e=>edge(e,false));
      const wordmark=el("span","Prism","prism-wordmark");wordmark.setAttribute("aria-hidden","true");
      badge.append(mark,wordmark);
      shadow.append(style,panel,badge);document.documentElement.append(host);
      floating=createFloatingLayout(scope,host,badge,panel);
      Object.defineProperty(scope,SLOT,{configurable:true,value:Object.freeze({snapshot:()=>probe.snapshot(),stop:dispose})});
      render();
    }catch{try{clearInterval(costClock);probe?.stop();ledger?.stop();}catch{}floating?.stop();dropWordmark();host?.remove();}
  }
  if (typeof module === "object" && module.exports && typeof document === "undefined") {
    module.exports={createProbe, sse, totalInput, summarize, match, costEntry,addCost,dayUTC,nextUTC,createLedger,countText,emptyText,countVisible,visibleConversation,addText,costAnalogy,lengthAnalogy,floatingGeometry,createFloatingLayout};
  } else {
    mount(root);
  }
})(globalThis);
