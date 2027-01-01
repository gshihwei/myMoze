// Service Worker 快取 tests：下載失敗的程式檔不能留在快取裡. Run: node --test   (from repo root)
'use strict';
const test = require('node:test'), assert = require('node:assert/strict'), fs = require('node:fs'), path = require('node:path'), vm = require('node:vm');
function sw(fetchImpl, seed = {}) {
  const store = new Map(Object.entries(seed)), on = {}, key = r => (typeof r === 'string' ? r : r.url), cache = { match: async r => store.get(key(r)), put: async (r, v) => { store.set(key(r), v); } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '..', 'sw.js'), 'utf8'), { self: { addEventListener: (k, f) => { on[k] = f; } }, caches: { open: async () => cache, match: cache.match }, location: { origin: 'https://a.test' }, fetch: fetchImpl, URL, Response, Promise });
  const get = async (url, mode = 'no-cors') => { let out; const waits = []; on.fetch({ request: { url, method: 'GET', mode }, respondWith: p => { out = p; }, waitUntil: p => waits.push(p) }); const r = await out; await Promise.all(waits); return r; };
  return { get, store };
}
const JS = 'https://a.test/js/app.bundle.js';
test('失敗的回應不存進快取，恢復後就能載入', async () => {
  let status = 503; const s = sw(async () => new Response('x', { status }));
  assert.equal((await s.get(JS)).status, 503); assert.equal(s.store.has(JS), false);
  status = 200; assert.equal((await s.get(JS)).status, 200); assert.equal(s.store.has(JS), true);
});
test('快取裡已經有失敗的回應時改向網路取得', async () => {
  const s = sw(async () => new Response('ok'), { [JS]: new Response('x', { status: 503 }) });
  assert.equal((await s.get(JS)).status, 200); assert.equal(s.store.get(JS).status, 200);
});
test('離線時只有開啟頁面會改用 index.html，程式檔不會拿到 HTML', async () => {
  const s = sw(async () => { throw new TypeError('offline'); }, { './index.html': new Response('<html>') });
  assert.equal((await s.get(JS)).type, 'error'); assert.equal(await (await s.get('https://a.test/x', 'navigate')).text(), '<html>');
});
test('資料載入前就執行設定初始化：有範本也不會中斷啟動', () => {
  const { bundle } = require('./_bundle.js'), b = bundle({ accounts: [], categories: [{ id: 'f', name: 'F', icon: '🍜', kind: 'expense' }], projects: [], transactions: [], budgets: [], loans: [], recurring: [] });
  b.run("var keep=state,calls=[];prefsCache={...prefsDefaults(),templates:[{id:'t',name:'早餐',data:{category:'f'}}]};renderTemplates=()=>{calls.push('t:'+cat('f').name)};renderModes=()=>{calls.push('m')};state=undefined;settingsRenderData()");
  assert.deepEqual(b.J('calls'), ['m']); // 範本失敗，後面的仍會執行
  b.run('state=keep;calls=[];settingsRenderData()'); assert.deepEqual(b.J('calls'), ['t:F', 'm']);
});
