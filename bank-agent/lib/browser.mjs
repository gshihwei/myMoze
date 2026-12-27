// 帳小簿銀行同步 — shared browser helpers for the connectors that log in through a bank web page (esun, taishin, ...).
// Every run gets its own throw-away Edge profile, so the user's own Edge windows, bookmarks and sign-ins are never touched.
// waitForManualLogin() lets the user finish the login (picture code, OTP) by hand in a visible window: nothing here reads,
// solves or fills in a verification code.
import fs from 'node:fs';
import path from 'node:path';
import { BankError, NeedUserError, str } from './util.mjs';

const wait = ms => new Promise(r => setTimeout(r, ms));

export function findEdge() {
  const c = [process.env.ZXB_BROWSER, 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe', 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', path.join(process.env.LOCALAPPDATA || '', 'Google\\Chrome\\Application\\chrome.exe'), '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser'];
  return c.find(p => p && fs.existsSync(p)) || null;
}

// Starts Edge with a fresh profile in <DIR>/browser-<name>. close() closes the browser and deletes that profile; it is safe to call twice.
export async function launchBankBrowser(name, { headless = false, viewport = { width: 430, height: 860, isMobile: true }, userAgent } = {}) {
  const exe = findEdge(); if (!exe) throw new NeedUserError('找不到 Edge 或 Chrome。可以設定環境變數 ZXB_BROWSER 指到瀏覽器執行檔。', 'NO_BROWSER');
  let puppeteer; try { puppeteer = (await import('puppeteer-core')).default; } catch { throw new NeedUserError('還沒安裝 puppeteer-core：請在 bank-agent 資料夾執行 npm install。', 'NO_PUPPETEER'); }
  const { DIR } = await import('./secure-store.mjs');
  const profile = path.join(DIR, `browser-${String(name).replace(/[^\w-]/g, '_')}`); fs.rmSync(profile, { recursive: true, force: true });
  const args = ['--no-first-run', '--no-default-browser-check', '--disable-extensions', '--disable-sync'];
  if (!headless && viewport) args.push(`--window-size=${viewport.width + 16},${viewport.height + 120}`);
  const browser = await puppeteer.launch({ executablePath: exe, headless, userDataDir: profile, defaultViewport: viewport || null, args });
  let closed = false;
  const close = async () => {
    if (closed) return; closed = true;
    await browser.close().catch(() => undefined);
    try { fs.rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Edge may still hold a file for a moment */ }
  };
  try {
    const page = (await browser.pages())[0] ?? (await browser.newPage());
    if (viewport) await page.setViewport(viewport);
    if (userAgent) await page.setUserAgent(userAgent);
    return { browser, page, close };
  } catch (e) { await close(); throw e; }
}

// Opens a bank's login page. A dropped connection (net::ERR_*) is tried once more: nothing has been typed yet, so this can
// not count as a failed login. If it stays down, the error carries Chrome's own code instead of blaming a site change.
export async function openLoginPage(page, url, name, { log, browser, retryDelayMs = 2000, timeoutMs = 30000 } = {}) {
  for (let attempt = 1; ; attempt++) {
    try { return await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs }); } catch (e) {
      const code = str(e?.message).match(/net::(ERR_[A-Z0-9_]+)/)?.[1];
      if (!code || browser?.connected === false) throw e;
      if (attempt >= 2) throw new BankError(`連不上${name}網銀（${code}），還沒有送出帳號密碼。可能是銀行暫停服務或拒絕這個網路的連線，請稍後再試。`, 'BANK_UNREACHABLE');
      log?.(`${name}：連線失敗（${code}），重試一次`);
      await wait(retryDelayMs);
    }
  }
}

// What a page without a login form says: 'blocked' (the bank's firewall refused this browser), 'maintenance', or ''.
export function loginNoticeKind(text) {
  const t = str(text).replace(/\s+/g, ' ');
  if (/you have been blocked|you are unable to access|access denied/i.test(t)) return 'blocked';
  if (/暫停.{0,12}服務|(系統|網銀|網站|服務).{0,8}(維護|維修)|(維護|維修)(中|期間|作業)/.test(t)) return 'maintenance';
  return '';
}

// Call when the login fields are missing (or with blockedOnly before they had time to appear: a working login page may
// announce maintenance too). Throws a BankError (never "needs user", which would pause the bank in the
// Worker) when the page is a firewall refusal or a maintenance notice; returns otherwise.
export async function assertLoginPageAvailable(page, name, { blockedOnly = false } = {}) {
  const text = str(await Promise.resolve().then(() => page.evaluate(() => document.body?.innerText || '')).catch(() => '')), kind = loginNoticeKind(text);
  if (kind === 'blocked') throw new BankError(`${name}的網站防護拒絕了這次連線，沒有顯示登入頁，也沒有送出帳號密碼。請稍後再試，或改用電腦版同步。`, 'BANK_BLOCKED');
  if (kind === 'maintenance' && !blockedOnly) {
    const line = text.split('\n').map(s => s.trim()).find(s => loginNoticeKind(s) === 'maintenance') || '';
    throw new BankError(`${name}網銀目前暫停服務，沒有送出帳號密碼，請等銀行恢復後再同步。${line ? `\n銀行公告：${line.slice(0, 160)}` : ''}`, 'BANK_MAINTENANCE');
  }
}

// true, or a non-empty object: a plain object or array with entries, or any class instance (e.g. a puppeteer Frame).
function loggedIn(v) {
  if (v === true) return true;
  if (!v || typeof v !== 'object') return false;
  if (Array.isArray(v)) return v.length > 0;
  const proto = Object.getPrototypeOf(v);
  return (proto !== Object.prototype && proto !== null) || Object.keys(v).length > 0;
}

// Polls checkFn() until it returns true or a non-empty object (which is returned). Stops at once when the user closes the window.
export async function waitForManualLogin(browser, checkFn, { timeoutMs = 180000, pollMs = 1200, label = '銀行' } = {}) {
  const end = Date.now() + timeoutMs;
  const cancelled = () => new NeedUserError(`已取消${label}登入。`, 'LOGIN_CANCELLED');
  for (;;) {
    if (browser?.connected === false) throw cancelled();
    let v; try { v = await checkFn(); } catch { v = undefined; } // the page may be navigating
    if (loggedIn(v)) return v;
    if (browser?.connected === false) throw cancelled();
    const left = end - Date.now();
    if (left <= 0) throw new NeedUserError(`等待${label}登入逾時，請重新執行同步。`, 'LOGIN_TIMEOUT');
    await wait(Math.min(pollMs, left));
  }
}
