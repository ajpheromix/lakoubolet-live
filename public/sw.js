const SHELL_PREFIX="lakoubolet-shell-",SHELL=SHELL_PREFIX+"10",SNAPSHOT="lakoubolet-verified-snapshot-v1";
const assets=["/","/donate","/assets/flag-ht.png","/assets/flag-fr.png","/assets/flag-us.png","/assets/support-payment-qr.webp","/manifest.webmanifest","/assets/lakoubolet-logo.webp","/assets/corporate-signature.webp","/favicon.ico","/icons/favicon-32.png","/icons/apple-touch-icon.png","/icons/icon-192.png","/icons/icon-512.png"];
const staticPaths=new Set(assets.filter(p=>p!=="/"&&p!=="/donate"));
self.addEventListener("install",event=>event.waitUntil((async()=>{
 const c=await caches.open(SHELL);
 await c.addAll(assets.map(path=>new Request(new URL(path,self.location.origin),{cache:"reload"})));
 await self.skipWaiting();
})()));
self.addEventListener("activate",event=>event.waitUntil((async()=>{
 const keys=await caches.keys();
 await Promise.all(keys.filter(k=>k.startsWith(SHELL_PREFIX)&&k!==SHELL).map(k=>caches.delete(k)));
 await self.clients.claim();
})()));
async function putSafely(cache,key,res){try{await cache.put(key,res.clone())}catch{}}
async function navigation(req){
 const cache=await caches.open(SHELL),key=new URL(new URL(req.url).pathname,self.location.origin).href;
 try{const r=await fetch(req,{cache:"no-cache"});if(r.ok&&r.headers.get("content-type")?.includes("text/html")){await putSafely(cache,key,r);return r}if(r.status<500)return r}catch{}
 return (await cache.match(key))||new Response("LAKOUBOLET is offline. Reconnect to load the website.",{status:503,headers:{"Content-Type":"text/plain; charset=utf-8"}});
}
async function staticAsset(req){
 const c=await caches.open(SHELL);const hit=await c.match(req);if(hit)return hit;
 const r=await fetch(req);if(r.ok)await putSafely(c,req,r);return r;
}
async function results(req){
 const c=await caches.open(SNAPSHOT),key=new URL("/api/results",self.location.origin).href;
 try{const r=await fetch(req,{cache:"no-cache"});if(r.ok&&r.headers.get("content-type")?.includes("application/json")){await putSafely(c,key,r);return r}if(r.status<500)return r}catch{}
 const saved=await c.match(key);
 if(saved){const headers=new Headers(saved.headers);headers.set("X-Lakou-Snapshot","offline");headers.set("Cache-Control","no-store");return new Response(saved.body,{status:200,headers})}
 return new Response(JSON.stringify({error:"Verified results unavailable offline"}),{status:503,headers:{"Content-Type":"application/json","Cache-Control":"no-store"}});
}
self.addEventListener("fetch",event=>{
 const req=event.request,url=new URL(req.url);
 if(req.method!=="GET"||url.origin!==self.location.origin)return;
 if(url.pathname==="/api/results"&&!url.search){event.respondWith(results(req));return}
 if(req.mode==="navigate"&&(url.pathname==="/"||url.pathname==="/donate")){event.respondWith(navigation(req));return}
 if(staticPaths.has(url.pathname)&&!url.search)event.respondWith(staticAsset(req));
});