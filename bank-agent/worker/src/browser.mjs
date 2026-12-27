// 帳小簿銀行同步（Worker 版）— Cloudflare Browser Run in place of bank-agent/lib/browser.mjs launchBankBrowser.
// Same contract: launch(name, { viewport, userAgent }) → { browser, page, close }. Each run is a fresh browser session
// (no profile, no stored cookies); close() ends the session at once instead of waiting for keep_alive.
import puppeteer from '@cloudflare/puppeteer';
import { BankError } from '../../lib/util.mjs';
import { createFubonEgressFetcher, EGRESS_SITES, enableFubonEgress, FUBON_USER_AGENT } from './fubon-egress.mjs';
import { createHotStore, LAST_BROWSER_LAUNCH_KEY } from './sync-state.mjs';
import { currentTrace } from './trace.mjs';

// The session stays up this long without CDP traffic (matches manual captcha wait window).
const KEEP_ALIVE_MS = 120_000;
const LAST_LAUNCH_TTL_S = 120;

export class BrowserBusyError extends BankError {
  constructor(message) { super(message, 'BROWSER_BUSY'); this.name = 'BrowserBusyError'; }
}

export class BrowserQuotaError extends BankError {
  constructor(message) { super(message, 'BROWSER_QUOTA_DAILY'); this.name = 'BrowserQuotaError'; }
}

export function isDailyBrowserQuotaError(message) {
  return /time limit exceeded|daily.*limit|quota.*exceeded.*today|exceeded for today|daily.*browser/i.test(String(message || ''));
}

export function browserRunLauncher(env) {
  const recordLaunch = () => {
    if (!env?.SYNC_STATE && !env?.STATE) return Promise.resolve();
    return createHotStore(env).put(LAST_BROWSER_LAUNCH_KEY, String(Date.now()), { expirationTtl: LAST_LAUNCH_TTL_S }).catch(() => undefined);
  };
  return async function launch(name, { viewport = { width: 430, height: 860, isMobile: true }, userAgent } = {}) {
    const options = { keep_alive: KEEP_ALIVE_MS };
    if (/^[A-Z]{2}$/.test(env.ZXB_BROWSER_LOCATION || '')) options.location = env.ZXB_BROWSER_LOCATION;
    let browser;
    const tracer = currentTrace();
    tracer?.browserLaunching();
    try {
      browser = await puppeteer.launch(env.BROWSER, options);
      tracer?.browserLaunched();
      await recordLaunch();
    } catch (e) {
      const msg = String(e?.message || e);
      tracer?.mark('browser_launch_error', msg.slice(0, 80));
      if (isDailyBrowserQuotaError(msg)) {
        throw new BrowserQuotaError('Cloudflare Browser Run 今日免費額度（10 分鐘）已用完，將於台灣時間明日 08:00 重置；已自動停止剩餘需開瀏覽器的銀行。');
      }
      // 429: transient rate limit (1 browser / 20s) or concurrency limit (3 concurrent browsers).
      if (/\b429\b/.test(msg)) {
        await recordLaunch();
        throw new BrowserBusyError('Cloudflare Browser Run 啟動頻率或並發已達上限，稍後自動重試。');
      }
      throw new BankError(`無法啟動 Cloudflare 瀏覽器（${msg.slice(0, 120)}）`, 'BROWSER_LAUNCH');
    }
    let closed = false, egressStats = null;
    const close = async () => {
      if (closed) return;
      closed = true;
      if (egressStats) console.log(`${EGRESS_SITES[name].name}代發統計：${JSON.stringify(egressStats)}`);
      await browser.close().catch(() => undefined);
      tracer?.browserClosed(egressStats);
    };
    try {
      const page = (await browser.pages())[0] ?? (await browser.newPage());
      if (viewport) await page.setViewport(viewport);
      if (userAgent) await page.setUserAgent(userAgent);
      if (name === 'fubon') {
        if (!userAgent) await page.setUserAgent(FUBON_USER_AGENT);
        // 富邦檢核「起迄日不可晚於今日」採瀏覽器時區；Browser Run 預設 UTC，台灣 00:00–08:00 會誤判。
        await page.emulateTimezone?.('Asia/Taipei').catch(() => undefined);
      }
      // 富邦與永豐會重設 Browser Run 出口的 TLS 連線（net::ERR_CONNECTION_RESET），改以 CDP Fetch + FubonEgress DO 代發。
      if (EGRESS_SITES[name]) {
        egressStats = await enableFubonEgress(page, env?.FUBON_EGRESS ? createFubonEgressFetcher(env.FUBON_EGRESS, name) : fetch, name);
      }
      return { browser, page, close };
    } catch (e) { await close(); throw e; }
  };
}
