const CACHE='moze-v27.10.14-shell-v1';
const ICON_ASSETS=['./icons/banks/bankee/bankee.webp','./icons/banks/capital/capital.webp','./icons/banks/cathay/cathay.webp','./icons/banks/cathay/cube.webp','./icons/banks/ctbc/ctbc.webp','./icons/banks/ctbc/linepay.webp','./icons/banks/ctbc/uniopen.webp','./icons/banks/dbs/AOV.webp','./icons/banks/dbs/dbs.webp','./icons/banks/easycard/easycard.webp','./icons/banks/esun/esun.webp','./icons/banks/family/family.webp','./icons/banks/feib/feib.webp','./icons/banks/fubon/fubon.webp','./icons/banks/fugle/fugle.webp','./icons/banks/garmin/garmin.webp','./icons/banks/google/google.webp','./icons/banks/jkos/jkos.webp','./icons/banks/linebank/linebank.webp','./icons/banks/mcd/mcd.webp','./icons/banks/nextbank/nextbank.webp','./icons/banks/npc/npc.webp','./icons/banks/post/post.webp','./icons/banks/richart/richart.webp','./icons/banks/sinopac/dawho.webp','./icons/banks/sinopac/sinopac.webp','./icons/banks/taishin/flygo.webp','./icons/banks/taishin/taishin.webp','./icons/banks/twm/openpossible.webp','./icons/banks/twm/twm.webp','./icons/banks/ubot/ubot.webp'];
const ASSETS=['./','./index.html','./css/app.css','./css/light.css','./js/boot.js','./js/sw-register.js','./js/sync-config.js','./js/sync.js','./js/vendor/supabase.js','./js/app.bundle.js','./js/import.js','./js/vendor/jsQR.js','./manifest.json','./changelog.json','./icons/icon-192-v2.png','./icons/icon-512-v2.png','./icons/icon-maskable-512-v2.png','./icons/apple-touch-icon-v2.png'].concat(ICON_ASSETS);
self.addEventListener('install',e=>e.waitUntil(caches.open(CACHE).then(c=>c.addAll(ASSETS.map(u=>new Request(u,{cache:'reload'})))).then(()=>self.skipWaiting())));
self.addEventListener('activate',e=>e.waitUntil(caches.keys().then(keys=>Promise.all(keys.filter(k=>k!==CACHE&&k!==FONT_CACHE).map(k=>caches.delete(k)))).then(()=>self.clients.claim()).then(()=>self.clients.matchAll({type:'window'})).then(list=>list.forEach(c=>c.postMessage({type:'moze-updated',version:CACHE.replace(/^moze-v|-shell.*$/g,'')})))));
const FONT_CACHE='moze-fonts-v1',FONT_HOSTS=['fonts.googleapis.com','fonts.gstatic.com'];
const PORTAL_RE=/\/(?:reimburse\.html|js\/reimburse-portal\.js|css\/reimburse-portal\.css)$/;
self.addEventListener('fetch',e=>{
  if(e.request.method!=='GET')return;
  const u=new URL(e.request.url);
  if(FONT_HOSTS.includes(u.hostname)){e.respondWith(caches.open(FONT_CACHE).then(cache=>cache.match(e.request).then(hit=>hit||fetch(e.request).then(r=>{if(r.ok||r.type==='opaque')cache.put(e.request,r.clone());return r}))).catch(()=>caches.match(e.request)));return}
  if(u.origin===location.origin){
    // 會計報帳網頁走網路優先，避免被主 App 離線快取誤導回 index.html
    if(PORTAL_RE.test(u.pathname)){e.respondWith(fetch(e.request).catch(()=>caches.match(e.request)));return}
    // 只存、只用成功的回應：下載失敗（404／503）若存進快取，主程式會一直壞到下次更新。index.html 只代替離線時開啟的頁面，不代替程式檔。
    e.respondWith(caches.match(e.request).then(c=>c&&c.ok?c:fetch(e.request).then(r=>{if(r.ok){const copy=r.clone();e.waitUntil(caches.open(CACHE).then(cache=>cache.put(e.request,copy)).catch(()=>{}))}return r}).catch(()=>e.request.mode==='navigate'?caches.match('./index.html').then(p=>p||Response.error()):Response.error())));
  }
});

// V27.6.0 Web Push：接收報帳已撥款推播通知，點擊直接開啟帳小簿確認收款畫面
self.addEventListener('push',e=>{
  let data={};
  try{data=e.data?e.data.json():{}}catch{try{data={body:e.data?e.data.text():''}}catch{data={}}}
  const title=String(data.title||'帳小簿 · 報帳已撥款');
  const options={
    body:String(data.body||'會計已完成報帳撥款，點此確認收款入帳。'),
    icon:'./icons/icon-192-v2.png',
    badge:'./icons/icon-192-v2.png',
    tag:String(data.tag||'moze-reimburse'),
    renotify:true,
    data:{url:String(data.url||'./index.html?reimburse=1'),payoutId:String(data.payoutId||'')},
  };
  e.waitUntil(self.registration.showNotification(title,options));
});

self.addEventListener('notificationclick',e=>{
  e.notification.close();
  const d=e.notification.data||{};
  const targetUrl=d.url||'./index.html';
  e.waitUntil((async()=>{
    const list=await self.clients.matchAll({type:'window',includeUncontrolled:true});
    for(const client of list){
      try{
        const cu=new URL(client.url);
        if(cu.origin===location.origin&&!PORTAL_RE.test(cu.pathname)){
          await client.focus();
          client.postMessage({type:'moze-open-reimburse',payoutId:d.payoutId||''});
          return;
        }
      }catch{}
    }
    if(self.clients.openWindow)return self.clients.openWindow(targetUrl);
  })());
});
