// 帳小簿銀行同步（Worker 版）— 台北富邦網銀 CDP Fetch 代發通道。
// 台北富邦網銀（ebank.taipeifubon.com.tw）會重設 Cloudflare Browser Run 出口的 TLS 連線（net::ERR_CONNECTION_RESET），
// 但接受 Cloudflare Worker fetch()。因此在瀏覽器端以 CDP Fetch 攔截請求，改由 Worker fetch() 代發並把狀態碼、
// 標頭（含多筆 Set-Cookie）與內容以原生 Buffer base64 回填給瀏覽器；其他網站與非驗證碼圖片／字型／媒體一律中止。
// Ported from ALL SET / 不用記帳 (github.com/TedLin1993/all-set-tw, MIT License, apps/worker/src/sources/fubon/egress.ts).

export const FUBON_EGRESS_ORIGIN = 'https://ebank.taipeifubon.com.tw';
export const FUBON_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36';

const FUBON_HOST = new URL(FUBON_EGRESS_ORIGIN).hostname;
const CAPTCHA_PATH = '/B2C/captchaImage';
const CLICK_TRACKING_PATH = '/B2C/click';
const PROXIED_TYPES = new Set(['document', 'script', 'xhr', 'fetch', 'stylesheet']);
const ALLOWED_METHODS = new Set(['GET', 'POST']);

const DROPPED_REQUEST_HEADERS = new Set([
  'host', 'cookie', 'connection', 'content-length', 'keep-alive',
  'proxy-connection', 'transfer-encoding', 'upgrade', 'te', 'trailer', 'accept-encoding',
]);
const DROPPED_RESPONSE_HEADERS = new Set([
  'set-cookie', 'content-encoding', 'content-length', 'transfer-encoding',
  'connection', 'keep-alive', 'alt-svc',
]);

const STATIC_CACHE_MAX_BYTES = 8 * 1024 * 1024;
const staticCache = new Map();
let staticCacheBytes = 0;

export function classifyFubonRequest(url, resourceType, method) {
  let parsed;
  try { parsed = new URL(url); } catch { return 'abort'; }
  if (parsed.protocol !== 'https:' || parsed.hostname !== FUBON_HOST || (parsed.port !== '' && parsed.port !== '443')) {
    return 'abort';
  }
  if (!ALLOWED_METHODS.has(String(method || '').toUpperCase())) return 'abort';
  const type = String(resourceType || '').toLowerCase();
  if (type === 'image') return parsed.pathname === CAPTCHA_PATH ? 'proxy' : 'abort';
  return PROXIED_TYPES.has(type) ? 'proxy' : 'abort';
}

export function isFubonClickTracking(url, method) {
  try {
    const parsed = new URL(url);
    return String(method || '').toUpperCase() === 'POST' && parsed.hostname === FUBON_HOST && parsed.pathname === CLICK_TRACKING_PATH;
  } catch {
    return false;
  }
}

export function isStaticCacheable(url, resourceType, method) {
  const type = String(resourceType || '').toLowerCase();
  if (String(method || '').toUpperCase() !== 'GET') return false;
  if (type !== 'script' && type !== 'stylesheet') return false;
  try { return /\.(?:js|css)$/i.test(new URL(url).pathname); } catch { return false; }
}

export function buildForwardHeaders(headers = {}, cookie = '') {
  const forwarded = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (DROPPED_REQUEST_HEADERS.has(key) || key.startsWith(':')) continue;
    forwarded.set(key, value);
  }
  if (cookie) forwarded.set('cookie', cookie);
  return forwarded;
}

export function buildBrowserResponseHeaders(response) {
  const entries = [];
  response.headers.forEach((value, name) => {
    const key = name.toLowerCase();
    if (DROPPED_RESPONSE_HEADERS.has(key)) return;
    entries.push({ name: key, value });
  });
  const setCookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : [];
  for (const value of setCookies) entries.push({ name: 'set-cookie', value });
  return entries;
}

export function cookieHeader(cookies = []) {
  return [...cookies]
    .sort((a, b) => (b.path?.length ?? 0) - (a.path?.length ?? 0))
    .map(c => `${c.name}=${c.value}`)
    .join('; ');
}

function pausedRequestBody(request) {
  if (request.postDataEntries?.length) {
    return Buffer.concat(request.postDataEntries.map(entry => Buffer.from(entry.bytes ?? '', 'base64')));
  }
  return request.postData;
}

function rememberStatic(url, entry) {
  const size = entry.body.length;
  if (size > STATIC_CACHE_MAX_BYTES / 4) return;
  while (staticCacheBytes + size > STATIC_CACHE_MAX_BYTES && staticCache.size > 0) {
    const oldest = staticCache.keys().next().value;
    staticCacheBytes -= staticCache.get(oldest)?.body.length ?? 0;
    staticCache.delete(oldest);
  }
  staticCache.set(url, entry);
  staticCacheBytes += size;
}

export function clearFubonStaticCache() {
  staticCache.clear();
  staticCacheBytes = 0;
}

export async function enableFubonEgress(page, outbound = fetch) {
  const stats = { proxied: 0, cached: 0, aborted: 0, failed: 0 };
  const session = await page.createCDPSession();
  session.on('Fetch.requestPaused', event => {
    void handlePaused(session, event, outbound, stats);
  });
  await session.send('Fetch.enable', {
    patterns: [{ urlPattern: '*', requestStage: 'Request' }],
  });
  return stats;
}

async function handlePaused(session, event, outbound, stats) {
  const { requestId, request } = event;
  const url = request.url;
  const method = String(request.method || 'GET').toUpperCase();
  const type = String(event.resourceType || '').toLowerCase();

  if (url.startsWith('data:') || url.startsWith('blob:')) {
    await session.send('Fetch.continueRequest', { requestId }).catch(() => undefined);
    return;
  }
  if (isFubonClickTracking(url, method)) {
    stats.aborted++;
    await session.send('Fetch.fulfillRequest', { requestId, responseCode: 204 }).catch(() => undefined);
    return;
  }
  if (classifyFubonRequest(url, type, method) === 'abort') {
    stats.aborted++;
    await session.send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' }).catch(() => undefined);
    return;
  }
  const cacheable = isStaticCacheable(url, type, method);
  const cached = cacheable ? staticCache.get(url) : undefined;
  if (cached) {
    stats.cached++;
    await session.send('Fetch.fulfillRequest', {
      requestId,
      responseCode: cached.status,
      responseHeaders: cached.headers,
      body: cached.body,
    }).catch(() => undefined);
    return;
  }

  let fulfilled = false;
  try {
    const { cookies } = await session.send('Network.getCookies', { urls: [url] });
    const requestBody = method === 'POST' ? pausedRequestBody(request) : undefined;
    const response = await outbound(new Request(url, {
      method,
      headers: buildForwardHeaders(request.headers, cookieHeader(cookies)),
      body: requestBody,
      redirect: 'manual',
    }));
    stats.proxied++;
    const headers = buildBrowserResponseHeaders(response);
    const body = Buffer.from(await response.arrayBuffer()).toString('base64');
    if (
      cacheable
      && response.status === 200
      && !headers.some(h => h.name === 'set-cookie')
      && !/no-store|private/i.test(response.headers.get('cache-control') ?? '')
    ) {
      rememberStatic(url, { status: response.status, headers, body });
    }
    fulfilled = true;
    await session.send('Fetch.fulfillRequest', {
      requestId,
      responseCode: response.status,
      responseHeaders: headers,
      body,
    });
  } catch {
    if (!fulfilled) {
      stats.failed++;
      await session.send('Fetch.failRequest', { requestId, errorReason: 'ConnectionFailed' }).catch(() => undefined);
    }
  }
}
