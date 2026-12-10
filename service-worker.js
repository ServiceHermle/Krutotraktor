// Offline-first; five independently confirmed missing deployments disable the local app.
const BUILD_ID="ba1b38dc9231e216";
const ASSETS=["./index.html", "./secure-app-ba1b38dc9231e216.bin", "./manifest.json", "./icon-192.png", "./icon-512.png", "./machine-icon.svg", "./whats-new.json", "./help.json", "./service-worker.js"];
const SCOPE=self.registration.scope;
const CACHE_PREFIX='krut-secure-offline-v1:'+SCOPE+':';
const CACHE_NAME=CACHE_PREFIX+BUILD_ID+':availability-v1';
const CONTROL='krut-availability-v1:'+SCOPE;
const STATE=new URL('./__krut_availability_state__',SCOPE).href;
const INDEX=new URL('./index.html',SCOPE).href;
const ROOT=new URL('./',SCOPE).href;
const KNOWN=new Set(ASSETS.map(p=>new URL(p,SCOPE).href));
const INTERVAL=60000;
let queue=Promise.resolve();
function serial(fn){const job=queue.then(fn,fn);queue=job.catch(()=>{});return job;}
async function readState(){const c=await caches.open(CONTROL);const r=await c.match(STATE);return r?await r.json():{count:0,blocked:false,last:0};}
async function writeState(s){const c=await caches.open(CONTROL);await c.put(STATE,new Response(JSON.stringify(s),{headers:{'Content-Type':'application/json'}}));}
async function boundedFetch(request,options={}){
 const controller=new AbortController();const timer=setTimeout(()=>controller.abort(),8000);
 try{return await fetch(request,{...options,signal:controller.signal,cache:'no-store',redirect:'error'});}finally{clearTimeout(timer);}
}
async function refill(){const c=await caches.open(CACHE_NAME);await c.addAll(ASSETS.map(p=>new Request(new URL(p,SCOPE),{cache:'reload'})));}
self.addEventListener('install',event=>event.waitUntil(refill()));
function homeURL(u){const x=new URL(u);x.search='';x.hash='';return x.href===ROOT||x.href===INDEX;}
async function refreshClients(){for(const c of await self.clients.matchAll({type:'window'})){if(homeURL(c.url)){try{await c.navigate(c.url);}catch(e){}}}}
self.addEventListener('activate',event=>event.waitUntil((async()=>{
 const s=await readState();
 // A complete freshly installed release is eligible to replace a disabled copy.
 if(s.blocked){const r=await boundedFetch(INDEX,{method:'HEAD'}).catch(()=>null);if(r&&r.status===200)await writeState({count:0,blocked:false,last:Date.now()});}
 for(const k of await caches.keys())if(k.startsWith(CACHE_PREFIX)&&k!==CACHE_NAME)await caches.delete(k);
 await self.clients.claim();
})()));
self.addEventListener('message',e=>{if(e.data?.type==='KRUT_RECOVER_WAITING')e.waitUntil((async()=>{if((await readState()).blocked)await self.skipWaiting();})());});
function errorPage(){return new Response(`<!doctype html><html lang="cs"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>404 – aplikace nedostupná</title><style>body{font:17px system-ui;background:#101419;color:#f5f6f7;padding:32px;max-width:480px;margin:auto}h1{font-size:52px;color:#ed3544;margin-bottom:8px}a{color:white;display:block;padding:15px;background:#a91f2d;border-radius:10px;text-align:center;text-decoration:none;margin-top:24px}</style><h1>404</h1><h2>Aplikace není dostupná</h2><p>Web aplikace byl opakovaně nedostupný (404). Offline kopie byla odstraněna. Uživatelská data zůstala zachována.</p><p>Po obnovení webu se aplikace znovu stáhne. Připojte se k internetu a otevřete ji znovu.</p><a href="./?retry=1">Zkusit znovu</a><script>navigator.serviceWorker?.addEventListener("controllerchange",()=>location.reload());</script></html>`,{status:404,headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}});}
async function probe(force=false){return serial(async()=>{
 let s=await readState();const now=Date.now();
 if(!s.blocked&&now-s.last<INTERVAL)return;
 if(s.blocked&&!force&&now-s.last<INTERVAL)return;
 // A network failure, timeout, redirect, or 5xx is not evidence of deletion.
 let r;try{r=await boundedFetch(INDEX,{method:'HEAD'});}catch(e){return;}
 if(r.status===404||r.status===410){
  if(s.blocked)return;
  s={count:Math.min(5,s.count+1),blocked:s.count+1>=5,last:now};await writeState(s);
  if(s.blocked){await caches.delete(CACHE_NAME);await refreshClients();}return;
 }
 if(r.status!==200)return;
 if(!s.blocked){await writeState({count:0,blocked:false,last:now});return;}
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
  const s=await readState();if(s.blocked)return home?errorPage():new Response('',{status:404});
  const cache=await caches.open(CACHE_NAME);const hit=await cache.match(target);if(hit)return hit;
  try{return await boundedFetch(req);}catch(e){return home?new Response('Aplikace není zatím uložená offline. Připojte se k internetu.',{status:503,headers:{'Content-Type':'text/plain; charset=utf-8'}}):Response.error();}
 })();
 event.respondWith(result);
 if(navigation)event.waitUntil(result.then(()=>probe(retry)).catch(()=>{}));
});
