// 帳小簿銀行同步 — writes the bank feed into the user's own Supabase rows (same project, same RLS as the app).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolved on use: in the Cloudflare Worker (bank-agent/worker) this module is bundled and there is no file path.
const agentDir = () => path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// URL and publishable key come from env, the app's js/sync-config.js, or standalone sync-config.json.
export function readSyncConfig(root) {
  let url = process.env.ZXB_SUPABASE_URL || '', key = process.env.ZXB_SUPABASE_KEY || '';
  if (!url || !key) {
    const jsPath = path.join(root, 'js', 'sync-config.js');
    if (fs.existsSync(jsPath)) {
      const s = fs.readFileSync(jsPath, 'utf8');
      url = /url:\s*["']([^"']+)["']/.exec(s)?.[1] || '';
      key = /publishableKey:\s*["']([^"']+)["']/.exec(s)?.[1] || '';
    } else {
      const jsonPath = [path.join(root, 'sync-config.json'), path.join(agentDir(), 'sync-config.json')].find(p => fs.existsSync(p));
      if (jsonPath) {
        const c = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        url = String(c?.url || ''); key = String(c?.key || '');
      }
    }
  }
  if (!url || !key) throw new Error('讀不到 js/sync-config.js 或 sync-config.json 的 Supabase 設定');
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/.test(url)) throw new Error('Supabase 網址格式不對');
  return { url, key };
}

export class Supa {
  constructor({ url, key, fetch = (...a) => globalThis.fetch(...a) }) { this.url = url; this.key = key; this.fetch = fetch; this.access = ''; this.refreshToken = ''; this.user = null; }
  async call(p, init = {}, auth = true) {
    const headers = { apikey: this.key, 'content-type': 'application/json', ...(auth && this.access ? { authorization: `Bearer ${this.access}` } : {}), ...(init.headers || {}) };
    const ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 30000);
    try {
      const r = await this.fetch(this.url + p, { ...init, headers, signal: ctl.signal }), text = await r.text();
      let data = null; try { data = text ? JSON.parse(text) : null; } catch { data = null; }
      if (!r.ok) { const msg = data?.error_description || data?.msg || data?.message || `HTTP ${r.status}`; const e = new Error(`雲端：${msg}`); e.status = r.status; throw e; }
      return data;
    } finally { clearTimeout(timer); }
  }
  takeSession(d) {
    if (!d?.access_token || !d?.refresh_token || !d?.user?.id) throw new Error('雲端登入沒有回傳完整的工作階段');
    this.access = d.access_token; this.refreshToken = d.refresh_token; this.user = { id: d.user.id, email: d.user.email || '' }; return this.user;
  }
  async signIn(email, password) { return this.takeSession(await this.call('/auth/v1/token?grant_type=password', { method: 'POST', body: JSON.stringify({ email, password }) }, false)); }
  async refresh(token) { return this.takeSession(await this.call('/auth/v1/token?grant_type=refresh_token', { method: 'POST', body: JSON.stringify({ refresh_token: token }) }, false)); }
  async getRecord(entity, id) {
    const l = await this.call(`/rest/v1/moze_records?select=record_id,data,version,deleted&entity=eq.${encodeURIComponent(entity)}&record_id=eq.${encodeURIComponent(id)}`);
    return Array.isArray(l) && l[0] ? l[0] : null;
  }
  async writeRecord(entity, id, data, baseVersion) {
    return this.call('/rest/v1/rpc/moze_write_record', { method: 'POST', body: JSON.stringify({ p_entity: entity, p_record_id: id, p_data: data, p_deleted: false, p_base_version: baseVersion, p_device_id: 'bank-agent' }) });
  }
  // Read-modify-write with the app's optimistic version check; retries when another device wrote in between.
  async update(entity, id, make) {
    for (let i = 0; i < 4; i++) {
      const cur = await this.getRecord(entity, id), data = make(cur && !cur.deleted ? cur.data : null);
      const r = await this.writeRecord(entity, id, data, cur ? Number(cur.version) || 0 : 0);
      if (r?.status === 'applied') return r.row;
    }
    throw new Error('雲端資料一直在變更，稍後再試');
  }
}
