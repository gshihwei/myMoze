// 帳小簿銀行同步（Worker 版）— 強一致性即時協調狀態（SQLite Durable Object）。
// 取代 Workers KV 存放高頻即時狀態（run、challenge、challenge:reply、cancel、otp、browser:last-launch）：
//   1. 徹底消除 KV 60 秒邊緣快取與負快取（驗證碼顯示、送出回應、狀態切換與取消全部即時生效）。
//   2. 支援長輪詢即時喚醒（waitForKey），使用者送出驗證碼或按停止後 <50ms 立即喚醒 Queue Consumer，
//      避免瀏覽器在等 KV 過期時空燒 Cloudflare Browser Run 每日 10 分鐘免費額度。
//   3. 不再消耗 KV 每日 1,000 次寫入額度；當測試或環境未綁定 SYNC_STATE 時自動退回 env.STATE。

const DO_ORIGIN = 'https://sync-state.internal';
const MAX_WAIT_SLICE_MS = 25_000;
export const LAST_BROWSER_LAUNCH_KEY = 'browser:last-launch';

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

export class SyncState {
  constructor(ctx) {
    this.ctx = ctx;
    this.waiters = new Map();
  }

  async readKey(key) {
    if (!key) return null;
    const entry = await this.ctx.storage.get(key);
    if (entry == null) return null;
    if (typeof entry === 'string') return entry;
    if (entry.exp && Date.now() >= entry.exp) {
      await this.ctx.storage.delete(key).catch(() => undefined);
      return null;
    }
    return typeof entry.v === 'string' ? entry.v : null;
  }

  async writeKey(key, value, expirationTtl) {
    if (!key) return;
    const strVal = String(value);
    const ttl = Number(expirationTtl);
    const exp = Number.isFinite(ttl) && ttl > 0 ? Date.now() + ttl * 1000 : null;
    await this.ctx.storage.put(key, { v: strVal, exp });
    this.notify(key, strVal);
  }

  async writeMany(entries) {
    const valid = [];
    for (const e of entries || []) {
      if (!e?.key) continue;
      const strVal = String(e.value);
      const ttl = Number(e.expirationTtl);
      const exp = Number.isFinite(ttl) && ttl > 0 ? Date.now() + ttl * 1000 : null;
      valid.push({ key: String(e.key), v: strVal, exp });
    }
    if (!valid.length) return;
    await Promise.all(valid.map(e => this.ctx.storage.put(e.key, { v: e.v, exp: e.exp })));
    for (const e of valid) this.notify(e.key, e.v);
  }

  async deleteKey(key) {
    if (!key) return;
    await this.ctx.storage.delete(key);
  }

  notify(key, value) {
    const set = this.waiters.get(key);
    if (!set || !set.size) return;
    this.waiters.delete(key);
    for (const resolve of [...set]) resolve({ key, value });
  }

  async waitForKeys(keys, timeoutMs) {
    const list = keys.filter(Boolean);
    for (const k of list) {
      const v = await this.readKey(k);
      if (v !== null) return { key: k, value: v };
    }
    const waitMs = Math.max(0, Math.min(Number(timeoutMs) || 0, MAX_WAIT_SLICE_MS));
    if (!list.length || waitMs <= 0) return null;
    return new Promise(resolve => {
      let done = false;
      const cleanup = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        for (const k of list) {
          const set = this.waiters.get(k);
          if (set) {
            set.delete(onHit);
            if (!set.size) this.waiters.delete(k);
          }
        }
      };
      const onHit = hit => {
        if (done) return;
        cleanup();
        resolve(hit);
      };
      const timer = setTimeout(() => {
        if (done) return;
        cleanup();
        resolve(null);
      }, waitMs);
      for (const k of list) {
        if (!this.waiters.has(k)) this.waiters.set(k, new Set());
        this.waiters.get(k).add(onHit);
      }
    });
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === 'GET' && url.pathname === '/kv') {
      const key = url.searchParams.get('key') || '';
      return json({ value: await this.readKey(key) });
    }
    if (request.method === 'POST' && url.pathname === '/kv/mget') {
      const body = await request.json().catch(() => ({}));
      const keys = Array.isArray(body?.keys) ? body.keys.map(String).filter(Boolean) : [];
      const vals = await Promise.all(keys.map(k => this.readKey(k)));
      const values = {};
      keys.forEach((k, i) => { values[k] = vals[i]; });
      return json({ values });
    }
    if (request.method === 'PUT' && url.pathname === '/kv') {
      const body = await request.json().catch(() => ({}));
      if (Array.isArray(body?.entries)) {
        await this.writeMany(body.entries);
      } else if (body?.key) {
        await this.writeKey(String(body.key), body.value ?? '', body.expirationTtl);
      }
      return json({ ok: true });
    }
    if (request.method === 'DELETE' && url.pathname === '/kv') {
      const key = url.searchParams.get('key') || '';
      await this.deleteKey(key);
      return json({ ok: true });
    }
    if (request.method === 'GET' && url.pathname === '/wait') {
      const key = url.searchParams.get('key') || '';
      const cancelKey = url.searchParams.get('cancelKey') || '';
      const consume = url.searchParams.get('consume') === '1';
      const timeoutMs = Number(url.searchParams.get('timeoutMs')) || MAX_WAIT_SLICE_MS;
      const hit = await this.waitForKeys([key, cancelKey], timeoutMs);
      if (hit && consume && hit.key === key) {
        await this.deleteKey(key);
      }
      return json(hit || { key: null, value: null });
    }
    return new Response('Not found', { status: 404 });
  }
}

export function createHotStore(env) {
  const ns = env?.SYNC_STATE;
  if (ns) {
    const stub = typeof ns.getByName === 'function'
      ? ns.getByName('default', { locationHint: 'apac' })
      : ns.get(ns.idFromName('default'), { locationHint: 'apac' });
    const call = async (path, init) => {
      const res = await stub.fetch(new Request(`${DO_ORIGIN}${path}`, init));
      if (!res.ok) throw new Error(`SyncState HTTP ${res.status}`);
      return res.json();
    };
    return {
      isStrong: true,
      async get(key) {
        const d = await call(`/kv?key=${encodeURIComponent(key)}`);
        return d?.value ?? null;
      },
      async mget(keys) {
        const list = (keys || []).filter(Boolean);
        if (!list.length) return {};
        const d = await call('/kv/mget', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ keys: list }),
        });
        return d?.values || {};
      },
      async put(key, value, opts = {}) {
        await call('/kv', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ key, value: String(value), expirationTtl: opts?.expirationTtl }),
        });
      },
      async putMany(entries) {
        if (!entries?.length) return;
        await call('/kv', {
          method: 'PUT',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ entries }),
        });
      },
      async delete(key) {
        await call(`/kv?key=${encodeURIComponent(key)}`, { method: 'DELETE' });
      },
      async wait(key, { cancelKey = '', consume = false, timeoutMs = MAX_WAIT_SLICE_MS } = {}) {
        const qs = new URLSearchParams({ key, timeoutMs: String(Math.min(timeoutMs, MAX_WAIT_SLICE_MS)) });
        if (cancelKey) qs.set('cancelKey', cancelKey);
        if (consume) qs.set('consume', '1');
        return call(`/wait?${qs.toString()}`);
      },
    };
  }
  const kv = env?.STATE;
  return {
    isStrong: false,
    async get(key) {
      return kv.get(key);
    },
    async mget(keys) {
      const list = (keys || []).filter(Boolean);
      const vals = await Promise.all(list.map(k => kv.get(k)));
      const out = {};
      list.forEach((k, i) => { out[k] = vals[i]; });
      return out;
    },
    async put(key, value, opts) {
      return kv.put(key, value, opts);
    },
    async putMany(entries) {
      await Promise.all((entries || []).map(e => kv.put(e.key, String(e.value), e.expirationTtl ? { expirationTtl: e.expirationTtl } : undefined)));
    },
    async delete(key) {
      return kv.delete(key);
    },
    wait: null,
  };
}
