// 帳小簿銀行同步（Worker 版）— Cloudflare Browser Run in place of bank-agent/lib/browser.mjs launchBankBrowser.
// Same contract: launch(name, { viewport, userAgent }) → { browser, page, close }. Each run is a fresh browser session
// (no profile, no stored cookies); close() ends the session at once instead of waiting for keep_alive.
import puppeteer from '@cloudflare/puppeteer';
import { BankError } from '../../lib/util.mjs';
import { createFubonEgressFetcher, enableFubonEgress, FUBON_USER_AGENT } from './fubon-egress.mjs';

// The session stays up this long without CDP traffic (e.g. while a bank query is slow).
const KEEP_ALIVE_MS = 120_000;

export class BrowserBusyError extends BankError {
  constructor(message) { super(message, 'BROWSER_BUSY'); this.name = 'BrowserBusyError'; }
}

export function browserRunLauncher(env) {
  return async function launch(name, { viewport = { width: 430, height: 860, isMobile: true }, userAgent } = {}) {
    const options = { keep_alive: KEEP_ALIVE_MS };
    if (/^[A-Z]{2}$/.test(env.ZXB_BROWSER_LOCATION || '')) options.location = env.ZXB_BROWSER_LOCATION;
    let browser;
    try { browser = await puppeteer.launch(env.BROWSER, options); } catch (e) {
      // 429: the account's browser quota or concurrency is used up; the next cron run tries again.
      if (/\b429\b/.test(String(e?.message))) throw new BrowserBusyError('Cloudflare Browser Run 目前用量已滿，下次排程會再試。');
      throw new BankError(`無法啟動 Cloudflare 瀏覽器（${String(e?.message || e).slice(0, 120)}）`, 'BROWSER_LAUNCH');
    }
    let closed = false, egressStats = null;
    const close = async () => {
      if (closed) return;
      closed = true;
      if (egressStats) console.log(`台北富邦代發統計：${JSON.stringify(egressStats)}`);
      await browser.close().catch(() => undefined);
    };
    try {
      const page = (await browser.pages())[0] ?? (await browser.newPage());
      if (viewport) await page.setViewport(viewport);
      if (userAgent) await page.setUserAgent(userAgent);
      if (name === 'fubon') {
        if (!userAgent) await page.setUserAgent(FUBON_USER_AGENT);
        // 富邦檢核「起迄日不可晚於今日」採瀏覽器時區；Browser Run 預設 UTC，台灣 00:00–08:00 會誤判。
        await page.emulateTimezone?.('Asia/Taipei').catch(() => undefined);
        // 富邦會重設 Browser Run 出口的 TLS 連線（net::ERR_CONNECTION_RESET），改以 CDP Fetch + FubonEgress DO 代發。
        egressStats = await enableFubonEgress(page, env?.FUBON_EGRESS ? createFubonEgressFetcher(env.FUBON_EGRESS) : fetch);
      }
      return { browser, page, close };
    } catch (e) { await close(); throw e; }
  };
}
