// Offline-first; five independently confirmed missing deployments disable the local app.
const BUILD_ID="d16de81645057a53";
const ASSETS=["./index.html", "./secure-app-d16de81645057a53.bin", "./manifest.json", "./icon-192.png", "./icon-512.png", "./machine-icon.svg", "./whats-new.json", "./help.json", "./service-worker.js"];
const EXPECTED={"help.json": "8d342deec8e87bf7e07ddfbd300f5f07520012bbbe3ca47032e3633ae66e0681", "icon-192.png": "d2bd88d96b8b1d62c629ebf9da76f39a7fdc3ec20cfa9cadd7d8095c6874b1cd", "icon-512.png": "768d13627095985b5867324520b6b1ba7be6d63ae0f8d6027a2f6a836d21333a", "index.html": "42a68f3e1a3bafb3863ef1a08f079635446f1a020b9959558102ad13259a94d1", "machine-icon.svg": "877489759e9dc0331a2a9cc6d0270d9e14a32e9599e97a96d2192ceed8960646", "manifest.json": "56e570c5e76505ba736f1856925ee2737adaaa626b6e6a867402bf7a71f6e933", "secure-app-d16de81645057a53.bin": "7366c46a3bd80b3f4916f585bedc65345b6cc6153a385fdaf1c6e5ed82a5c41a", "whats-new.json": "b4fd4af3db34efccb415b8c0843905e1c8c9ef6785b554f398bd91281cd232bf"};
const SCOPE=self.registration.scope;
const CACHE_PREFIX='krut-secure-offline-v1:'+SCOPE+':';
const CACHE_NAME=CACHE_PREFIX+BUILD_ID+':availability-v1';
const CONTROL='krut-availability-v1:'+SCOPE;
const STATE=new URL('./__krut_availability_state__',SCOPE).href;
const INDEX=new URL('./index.html',SCOPE).href;
const WORKER=new URL('./service-worker.js',SCOPE).href;
const ROOT=new URL('./',SCOPE).href;
const KNOWN=new Set(ASSETS.map(p=>new URL(p,SCOPE).href));
const INTERVAL=60000;
// The device lock is stored separately so removing the offline files cannot reset it.
async function deviceLocked(){
  return new Promise((resolve,reject)=>{
    const req=indexedDB.open('krut_secure_device_v6_fresh',1);
    req.onupgradeneeded=()=>{if(!req.result.objectStoreNames.contains('secure'))req.result.createObjectStore('secure',{keyPath:'id'})};
    req.onerror=()=>reject(req.error);req.onblocked=()=>reject(Error('Device check blocked'));
    req.onsuccess=()=>{
      const db=req.result;
      try{
        const t=db.transaction('secure','readonly'),q=t.objectStore('secure').get('unlock-lock-v1');
        t.oncomplete=()=>{db.close();resolve(q.result?.locked===true||q.result?.count>=10)};
        t.onabort=()=>{db.close();reject(Error('Device check aborted'))};
      }catch(e){db.close();reject(e)}
    };
  });
}
async function retire(){
  for(const name of await caches.keys())if(name.startsWith(CACHE_PREFIX)||name===CONTROL)await caches.delete(name);
  try{await self.registration.unregister()}catch{}
}
async function requireActive(){
  if(await deviceLocked()){await retire();throw Error('Local installation locked')}
}
let queue=Promise.resolve();
function serial(fn){const job=queue.then(fn,fn);queue=job.catch(()=>{});return job;}
async function readState(){const c=await caches.open(CONTROL);const r=await c.match(STATE);return r?await r.json():{count:0,blocked:false,last:0};}
async function writeState(s){const c=await caches.open(CONTROL);await c.put(STATE,new Response(JSON.stringify(s),{headers:{'Content-Type':'application/json'}}));}
async function boundedFetch(request,options={}){
 const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),8000);
 try{return await fetch(request,{...options,signal:controller.signal,cache:'no-store',redirect:'error'});}finally{clearTimeout(timer);}
}
// Repair missing cache entries on online launches, not only on installation.
async function cacheComplete(){
 if(!(await caches.keys()).includes(CACHE_NAME))return false;
 const c=await caches.open(CACHE_NAME);
 const hits=await Promise.all([...KNOWN].map(url=>c.match(url)));
 return hits.every(r=>r&&r.ok);
}
function correctWorker(s){return s.includes('const BUILD_ID='+JSON.stringify(BUILD_ID)+';')}
function correctIndex(html){return html.includes('const BUILD_ID = '+JSON.stringify(BUILD_ID)+';');}
let refillJob=null;
function refill(){
 if(refillJob)return refillJob;
 refillJob=(async()=>{
  await requireActive();
  const urls=[...KNOWN];
  // Fetch and validate the whole release before touching the live cache.
  const responses=await Promise.all(urls.map(url=>boundedFetch(url)));
  if(responses.some(r=>r.status!==200))throw Error('Incomplete offline release');
  const html=await responses[urls.indexOf(INDEX)].clone().text();
  if(!correctIndex(html))throw Error('Different release');
  const embedded=/const APP_DATA_B64 = "([A-Za-z0-9+/=]+)";/.exec(html);
  if(!embedded)throw Error('Missing embedded application');
  if(embedded){
   const binURL=new URL('./secure-app-'+BUILD_ID+'.bin',SCOPE).href;
   const i=urls.indexOf(binURL);if(i<0)throw Error('Missing encrypted file');
   const bytes=new Uint8Array(await responses[i].clone().arrayBuffer());
   const expected=atob(embedded[1]);
   if(bytes.length!==expected.length)throw Error('Encrypted file mismatch');
   for(let j=0;j<bytes.length;j++)if(bytes[j]!==expected.charCodeAt(j))throw Error('Encrypted file mismatch');
  }
  const hashes=Object.fromEntries(await Promise.all(urls.map(async(url,i)=>[url,await digest(responses[i].clone())])));
  for(const [file,expected] of Object.entries(EXPECTED)){
    if(hashes[new URL(file,SCOPE).href]!==expected)throw Error('Release fingerprint mismatch');
  }
  if(!correctWorker(await responses[urls.indexOf(WORKER)].clone().text()))throw Error('Worker version mismatch');
  const previous=await readMeta();
  if(previous.hashes?.[WORKER]&&previous.hashes[WORKER]!==hashes[WORKER])throw Error('Worker changed within release');
  await requireActive();
  const c=await caches.open(CACHE_NAME);
  // Keep the existing start page until all supporting files have been written.
  await Promise.all(urls.map((url,i)=>url===INDEX?Promise.resolve():c.put(url,responses[i])));
  await c.put(INDEX,responses[urls.indexOf(INDEX)]);
  // Read back all nine saved files before dating this particular download.
  const saved=await inspectFiles(c,hashes);
  if(saved.verified!==KNOWN.size)throw Error('Cache write incomplete');
  await requireActive();
  const downloadedAt=Date.now();
  await writeMeta({
    build:BUILD_ID,hashes,downloadedAt,activated:previous.activated||null,
    firstDownloadedAt:previous.firstDownloadedAt||previous.downloadedAt||downloadedAt
  });
  await requireActive();
 })().finally(()=>{refillJob=null;});
 return refillJob;
}
async function repair(){try{if(!await cacheComplete())await refill();}catch(e){/* preserve the usable local copy; retry on a later launch */}}
self.addEventListener('install',event=>event.waitUntil(refill()));
function homeURL(u){const x=new URL(u);x.search='';x.hash='';return x.href===ROOT||x.href===INDEX;}
async function refreshClients(){for(const c of await self.clients.matchAll({type:'window'})){if(homeURL(c.url)){try{await c.navigate(c.url);}catch(e){}}}}
self.addEventListener('activate',event=>event.waitUntil((async()=>{
 await requireActive();
 const s=await readState();
 // A complete freshly installed release is eligible to replace a disabled copy.
 if(s.blocked){const r=await boundedFetch(INDEX,{method:'HEAD'}).catch(()=>null);if(r&&r.status===200)await writeState({count:0,blocked:false,last:Date.now()});}
 if(await cacheComplete())for(const k of await caches.keys())if(k.startsWith(CACHE_PREFIX)&&k!==CACHE_NAME)await caches.delete(k);
 try{const meta=await readMeta();if(meta.downloadedAt&&!meta.activated)await writeMeta({...meta,activated:Date.now()});}catch{}
 await self.clients.claim();
})()));
self.addEventListener('message',e=>{if(e.data?.type==='KRUT_RECOVER_WAITING')e.waitUntil((async()=>{if((await readState()).blocked)await self.skipWaiting();})());});
function errorPage(){return new Response(`<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>404 – aplikace nedostupná</title><style>body{font:17px system-ui;background:#101419;color:#f5f6f7;padding:32px;max-width:480px;margin:auto}h1{font-size:52px;color:#ed3544;margin-bottom:8px}a{color:white;display:block;padding:15px;background:#a91f2d;border-radius:10px;text-align:center;text-decoration:none;margin-top:24px}</style><h1>404</h1><h2>Aplikace není dostupná</h2><p>Web aplikace byl opakovaně nedostupný (404). Offline kopie byla odstraněna. Uživatelská data zůstala zachována.</p><p>Po obnovení webu se aplikace znovu stáhne. Připojte se k internetu a otevřete ji znovu.</p><a href="./?retry=1">Zkusit znovu</a><script>navigator.serviceWorker?.addEventListener("controllerchange",()=>location.reload());</script></html>`,{status:404,headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}});}
async function probe(force=false){return serial(async()=>{
 await requireActive();
 let s=await readState();const now=Date.now();
 if(!s.blocked&&now-s.last<INTERVAL){await repair();return;}
 if(s.blocked&&!force&&now-s.last<INTERVAL)return;
 // A network failure, timeout, redirect, or 5xx is not evidence of deletion.
 let r;try{r=await boundedFetch(INDEX,{method:'HEAD'});}catch(e){return;}
 if(r.status===404||r.status===410){
  if(s.blocked)return;
  s={count:Math.min(5,s.count+1),blocked:s.count+1>=5,last:now};await writeState(s);
  if(s.blocked){await caches.delete(CACHE_NAME);await refreshClients();}return;
 }
 if(r.status!==200)return;
 if(!s.blocked){await writeState({count:0,blocked:false,last:now});await repair();return;}
 // Do not reopen from an incomplete or different build. A newer worker must install first.
 try{
  const response=await boundedFetch(INDEX);if(!response.ok)return;
  const html=await response.text();
  if(!html.includes('const BUILD_ID = '+JSON.stringify(BUILD_ID)+';')){
   await self.registration.update();if(self.registration.waiting)self.registration.waiting.postMessage({type:'KRUT_RECOVER_WAITING'});return;
  }
  await refill();
  // Recheck the cached index, since a deployment may have changed during refill.
  const c=await caches.open(CACHE_NAME);const cached=await c.match(INDEX);
  if(!cached||!(await cached.text()).includes('const BUILD_ID = '+JSON.stringify(BUILD_ID)+';')){await caches.delete(CACHE_NAME);return;}
  await writeState({count:0,blocked:false,last:now});await refreshClients();
 }catch(e){/* remain blocked until a complete release is available */}
});}
self.addEventListener('fetch',event=>{
 const req=event.request;if(req.method!=='GET')return;const url=new URL(req.url);if(url.origin!==self.location.origin)return;
 const retry=url.searchParams.has('retry');url.search='';url.hash='';const canonical=url.href;const home=canonical===ROOT||canonical===INDEX;const target=home?INDEX:canonical;if(!KNOWN.has(target))return;
 const navigation=home&&req.mode==='navigate';
 const result=(async()=>{
  if(home&&(await deviceLocked().catch(()=>false))){await retire();return new Response('Instalace je zablokovaná.',{status:403,headers:{'Content-Type':'text/plain; charset=utf-8','Cache-Control':'no-store'}})}
  const s=await readState();if(s.blocked)return home?errorPage():new Response('',{status:404});
  const cache=await caches.open(CACHE_NAME);const hit=await cache.match(target);if(hit)return hit;
  try{
   const response=await boundedFetch(home?INDEX:req);
   if(home&&response.status===200){
    try{if(correctIndex(await response.clone().text())&&await digest(response.clone())===EXPECTED['index.html'])await cache.put(INDEX,response.clone());}catch(e){/* online launch must remain available */}
   }
   return response;
  }catch(e){return home?new Response('Aplikace není zatím uložená offline. Připojte se k internetu.',{status:503,headers:{'Content-Type':'text/plain; charset=utf-8'}}):Response.error();}
 })();
 event.respondWith(result);
 if(navigation)event.waitUntil(result.then(()=>probe(retry)).catch(()=>{}));
});

// The receipt belongs to this build, even while the worker is waiting to activate.
// The second copy lets a lost control entry or a missing receipt be recovered offline.
const META=new URL('./__krut_diagnostic_'+BUILD_ID+'__',SCOPE).href;
function validTime(t){return Number.isSafeInteger(t)&&t>0&&t<=8640000000000000;}
async function readMeta(){
 const names=await caches.keys();
 for(const name of [CACHE_NAME,CONTROL]){
  if(!names.includes(name))continue;
  try{
   const entry=await (await caches.open(name)).match(META);
   if(!entry)continue;
   const m=await entry.json();
   if(m.build===BUILD_ID&&validTime(m.downloadedAt)&&validTime(m.firstDownloadedAt)&&
      /^[0-9a-f]{64}$/.test(m.hashes?.[WORKER])&&
      Object.entries(EXPECTED).every(([file,hash])=>m.hashes[new URL(file,SCOPE).href]===hash))return m;
  }catch{}
 }
 return {};
}
async function writeMeta(m){
 const message=JSON.stringify(m);
 const store=async name=>(await caches.open(name)).put(META,new Response(message,{headers:{'Content-Type':'application/json'}}));
 await store(CACHE_NAME);
 try{await store(CONTROL);}catch{/* The build cache still carries the verified receipt. */}
}
async function digest(response){const a=await response.arrayBuffer();if(!a.byteLength)throw Error('Empty asset');return Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',a)),x=>x.toString(16).padStart(2,'0')).join('');}
async function inspectFiles(cache,hashes){
 const result={verified:0,changed:[]};
 for(const url of KNOWN){
  const response=await cache.match(url);
  if(!response?.ok)continue;
  const name=url.slice(SCOPE.length),expected=EXPECTED[name]||hashes?.[url];
  if(!expected)continue;
  if(await digest(response).catch(()=>null)===expected)result.verified++;
  else result.changed.push(name);
 }
 return result;
}
async function verifyOffline(){
 const result={complete:false,verified:0,total:KNOWN.size,changed:[],activated:null,downloadedAt:null,firstDownloadedAt:null};
 try{
  if(!(await caches.keys()).includes(CACHE_NAME))return result;
  const m=await readMeta();
  result.activated=m.activated||null;
  result.downloadedAt=m.downloadedAt||null;
  result.firstDownloadedAt=m.firstDownloadedAt||null;
  Object.assign(result,await inspectFiles(await caches.open(CACHE_NAME),m.hashes));
  result.complete=!!result.downloadedAt&&result.verified===result.total;
  // The worker contains the release hashes of the remaining eight files.
  if(result.complete)result.fingerprint=m.hashes[WORKER].slice(0,16);
 }catch{}
 return result;
}
self.addEventListener('message',e=>{
 if(e.data?.type!=='KRUT_DIAGNOSTIC_V2'||!e.ports?.[0])return;
 const port=e.ports[0];e.waitUntil(serial(async()=>{
  let local=await verifyOffline();let network=false,repaired=false,remoteStatus=null;
  const state=await readState();
  if(e.data.progress===true&&e.data.offline!==true){
    port.postMessage({...local,stage:'local',network:null,blocked:state.blocked,missingCount:state.count,build:BUILD_ID});
  }
  if(e.data.offline!==true){
    try{const r=await boundedFetch(INDEX,{method:'HEAD'});remoteStatus=r.status;network=r.status===200;}catch{}
  }
  if(e.data.repair===true&&network&&!state.blocked&&!local.complete){try{await refill();local=await verifyOffline();repaired=local.complete;}catch{}}
  port.postMessage({...local,network,remoteStatus,repaired,blocked:state.blocked,missingCount:state.count,build:BUILD_ID});
 }).catch(()=>{port.postMessage({error:true,build:BUILD_ID});}));
});
