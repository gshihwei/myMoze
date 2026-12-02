// 帳小簿銀行同步 — shared browser helpers for the connectors that log in through a bank web page (esun, taishin, ...).
// Every run gets its own throw-away Edge profile, so the user's own Edge windows, bookmarks and sign-ins are never touched.
// waitForManualLogin() lets the user finish the login (picture code, OTP) by hand in a visible window: nothing here reads,
// solves or fills in a verification code.
import fs from 'node:fs';
import path from 'node:path';
import { NeedUserError } from './util.mjs';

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
