// 帳小簿銀行同步（Worker 版）— 圖形驗證碼改由使用者在帳小簿 App 畫面親手看圖輸入（完全不使用 AI／OCR 辨識）。
// 運作流程：
//   1. 網銀頁已由連接器填好身分證／代號／密碼後，擷取驗證碼圖片並寫入 KV（challenge:current，TTL 4 分鐘）。
//   2. 帳小簿 App 透過 GET /status 取得圖片並顯示輸入框；使用者輸入後由 POST /challenge 寫入 challenge:reply:<id>。
//   3. 支援「送出（submit）」、「換一張（refresh）」、「略過這家（skip）」；輸錯驗證碼會換新圖讓使用者重打（最多 3 次）。
//   4. 任何帳密錯誤、鎖定訊息或不明畫面一律立刻停止並暫停該銀行；使用者略過或逾時則不暫停。
import { BankError, NeedUserError } from '../../lib/util.mjs';
import { createHotStore } from './sync-state.mjs';
import { currentTrace } from './trace.mjs';

export const CHALLENGE_KEY = 'challenge:current';
export const challengeReplyKey = id => `challenge:reply:${id}`;

const MAX_SUBMITS = 3;
const MAX_REFRESHES = 8;
const WAIT_USER_MS = 120_000;
const USER_POLL_MS = 2_000;
const WAIT_SLICE_MS = 20_000;
const READY_WAIT_MS = 15_000;
const READY_POLL_MS = 400;
const RESULT_WAIT_MS = 35_000;
const RESULT_POLL_MS = 1_000;
const CHALLENGE_TTL_S = 180;

// 各銀行驗證碼欄位、圖片與登入按鈕選擇器（未命中時退回以名稱與距離尋找）。
export const MANUAL_SPECS = {
  sinopac: { name: '永豐銀行', image: 'img[name="imgCode"]', input: '#CheckValidateNumber', button: '#MMA_Login', password: 'input[type="password"]', hint: '6 位數字' },
  taishin: { name: '台新銀行', image: 'img._field_item__verify-code', button: 'input.js-btn-submit, #loginBtn', buttonText: '登入網銀', password: 'input[placeholder*="密碼"]', hint: '數字' },
  fubon: { name: '台北富邦銀行', image: '#m1_captchaImage', input: '#m1_userCaptcha', button: '#tab1 a[onclick*="doLogin"], #tab1 button[onclick*="doLogin"], #tab1 input[onclick*="doLogin"], #tab1 .login_btn', password: '#tab1 input.m1_password', hint: '6 位數字' },
  ubot: { name: '聯邦銀行', input: '#CAPTCHA', password: 'input[type="password"]', hint: '4 到 6 碼英數' },
  cathay: { name: '國泰世華銀行', captcha: false, button: '.js-login', hint: '' },
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stop = (spec, why) => new NeedUserError(`${spec.name}登入停止：${why}。請先用銀行網銀或 App 確認可以登入。`, 'AUTO_LOGIN_UNKNOWN');

// 只有明確指出「驗證碼錯誤」（且無密碼／身分證／鎖定字樣）時才允許換新圖讓使用者重輸入。
export function isWrongCaptcha(text) {
  const t = String(text || '').replace(/\s+/g, '');
  if (/密碼|代號|代碼|身分證|鎖|停用/.test(t)) return false;
  return /(驗證碼|圖形驗證|檢核碼|圖形碼)[^。]{0,10}(錯誤|有誤|不符|不正確)|(錯誤|不正確)的?(圖形)?(驗證碼|檢核碼)/.test(t);
}

// 在網銀頁面（或 iframe）內標記驗證碼輸入框、驗證碼圖片與登入按鈕。
function pageTagLogin({ image, input, button: buttonSel, buttonText, captcha }) {
  const visible = e => {
    if (!e || e.hidden) return false;
    const r = e.getBoundingClientRect(), s = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const names = e => {
    const explicit = e.id ? document.querySelector(`label[for="${CSS.escape(e.id)}"]`)?.innerText : '';
    const parent = e.parentElement?.innerText ?? '';
    return [
      e.id, e.getAttribute('name'), e.getAttribute('placeholder'), e.getAttribute('aria-placeholder'),
      e.getAttribute('alt'), e.getAttribute('src'), e.className, e.getAttribute('aria-label'),
      explicit, e.closest('label')?.innerText, parent.length <= 24 ? parent : '',
    ].filter(Boolean).join(' ');
  };
  const centre = e => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const distance = (a, b) => {
    if (!a || !b) return 0;
    const [x, y] = centre(a), [u, v] = centre(b);
    return Math.hypot(x - u, y - v);
  };
  document.querySelectorAll('[data-zxb]').forEach(e => e.removeAttribute('data-zxb'));
  const allInputs = [...document.querySelectorAll('input')];
  const inputs = allInputs.filter(i => visible(i) && !i.disabled && i.type !== 'hidden');
  const password = inputs.find(i => i.type === 'password') || inputs.find(i => /使用者密碼|password|passwd/i.test(names(i))) || null;

  let picture = null;
  if (captcha !== false) {
    picture = (image ? [...document.querySelectorAll(image)].find(visible) : null) || null;
  }

  let code = null;
  if (captcha !== false) {
    const directCode = input ? [...document.querySelectorAll(input)].find(e => visible(e) && !e.disabled) : null;
    code = directCode
      || inputs.find(i => i !== password && /驗證碼|captcha|validate|check.?code|verif/i.test(names(i)))
      || inputs.find(i => i !== password && i.maxLength >= 4 && i.maxLength <= 8 && (i.inputMode === 'numeric' || (i.pattern || '').includes('\\d')))
      || (picture ? inputs.filter(i => i !== password && ['', 'text', 'tel', 'number'].includes(i.type) && distance(i, picture) < 280).sort((a, b) => distance(a, picture) - distance(b, picture))[0] : null)
      || null;
  }

  const anchor = code || password || picture;
  if (code && !picture) {
    const sized = [...document.querySelectorAll('img, canvas')].filter(e => {
      const r = e.getBoundingClientRect();
      return visible(e) && r.width >= 45 && r.width <= 360 && r.height >= 16 && r.height <= 140;
    });
    const named = sized.filter(e => /captcha|valid|verif|check|code|驗證/i.test(names(e)));
    picture = (named.length ? named : sized.filter(e => distance(e, code) < 300)).sort((a, b) => distance(a, code) - distance(b, code))[0] || null;
  }
  code?.setAttribute('data-zxb', 'code');
  picture?.setAttribute('data-zxb', 'image');

  const norm = v => String(v || '').replace(/\s+/g, '').trim();
  const label = e => norm(e.tagName === 'INPUT' ? e.value : (e.innerText || e.getAttribute('aria-label') || e.getAttribute('alt') || e.title || ''));
  const directBtns = buttonSel ? [...document.querySelectorAll(buttonSel)] : [];
  let button = directBtns.find(e => visible(e) && !e.disabled && e.getAttribute('aria-disabled') !== 'true') || null;

  // 若銀行指定精確按鈕文字（例如台新的「登入網銀」），比照 all-set-tw 直接在所有可見元素中找按鈕或最內層節點。
  if (!button && buttonText) {
    const want = norm(buttonText);
    const hits = [...document.querySelectorAll('body *')].filter(e => {
      if (!visible(e) || e.disabled || e.getAttribute('aria-disabled') === 'true') return false;
      return [label(e), norm(e.getAttribute('aria-label')), norm(e.title)].includes(want);
    });
    button = hits.find(e => e.matches('button, a, input[type="button"], input[type="submit"], [role="button"], [class*="btn"], [class*="button"]'))
      || hits.at(-1)
      || null;
  }

  const btns = [...document.querySelectorAll('button, a, input[type="submit"], input[type="button"], input[type="image"], [role="button"], [class*="btn"], [class*="button"]')]
    .filter(e => visible(e) && !e.disabled && e.getAttribute('aria-disabled') !== 'true');
  if (!button) {
    const forbid = /忘記|清除|取消|重設|註冊|開戶|申請|換一張|重新產生|語音|返回|關閉|忘記密碼/i;
    const exactRe = /^(登入網銀|登入|立即登入|確認登入|確認|送出|Login|SignIn)$/i;
    const exact = btns.filter(e => exactRe.test(label(e)));
    const fuzzy = exact.length ? exact : btns.filter(e => {
      const l = label(e);
      if (!l || l.length > 14 || forbid.test(l)) return false;
      return /登入|login/i.test(l) || (e.type === 'submit' && (!anchor || distance(e, anchor) < 360));
    });
    button = fuzzy.sort((a, b) => distance(a, anchor) - distance(b, anchor))[0] || null;
  }
  if (!button) {
    const exactRe = /^(登入網銀|登入|立即登入|確認登入|Login|SignIn)$/i;
    const hits = [...document.querySelectorAll('body *')].filter(e => visible(e) && !e.disabled && e.getAttribute('aria-disabled') !== 'true' && exactRe.test(label(e)));
    button = hits.at(-1) || null;
  }
  button?.setAttribute('data-zxb', 'button');
  return {
    code: !!code,
    image: !!picture,
    button: !!button,
    anchor: !!anchor,
    totalInputs: allInputs.length,
    visibleInputs: inputs.length,
    readyState: document.readyState,
    labels: btns.slice(0, 12).map(e => label(e).slice(0, 16)).filter(Boolean),
  };
}

const pageText = () => (document.body?.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);

function sanitizeNotice(lines) {
  const text = (lines || [])
    .filter(Boolean)
    .join(' ')
    .replace(/[A-Z][12]\d{8}/gi, '[身分證已遮罩]')
    .replace(/\d(?:[ -]?\d){7,}/g, '[號碼已遮罩]')
    .replace(/\s+/g, ' ')
    .trim();
  return text.slice(0, 100);
}

async function fillCode(box, code) {
  await box.evaluate((e, v) => {
    const fireInput = val => {
      try { e.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, data: val, inputType: 'insertText' })); }
      catch { e.dispatchEvent(new Event('input', { bubbles: true })); }
    };
    e.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(e, '');
    e.value = '';
    fireInput('');
    if (setter) setter.call(e, v);
    else e.value = v;
    if (e.value !== v) e.value = v;
    fireInput(v);
    e.dispatchEvent(new Event('change', { bubbles: true }));
  }, code);
}

export async function waitForUserReply(env, id, { isCancelled, cancelKey = '', store, waitMs = WAIT_USER_MS, pollMs = USER_POLL_MS } = {}) {
  const hot = store || createHotStore(env);
  const key = challengeReplyKey(id);
  const deadline = Date.now() + waitMs;
  if (typeof hot.wait === 'function') {
    while (Date.now() < deadline) {
      const left = deadline - Date.now();
      if (left <= 0) break;
      const hit = await hot.wait(key, { cancelKey, consume: true, timeoutMs: Math.min(WAIT_SLICE_MS, left) }).catch(() => null);
      if (hit?.key && cancelKey && hit.key === cancelKey) return { action: 'skip', cancelled: true };
      if (hit?.key === key && hit.value) {
        try { return JSON.parse(hit.value); } catch { return { action: 'skip' }; }
      }
      if (!cancelKey && await isCancelled?.()) return { action: 'skip', cancelled: true };
    }
    return { action: 'timeout' };
  }
  let tick = 0;
  while (Date.now() < deadline) {
    const raw = await hot.get(key);
    if (raw) {
      await hot.delete(key);
      try { return JSON.parse(raw); } catch { return { action: 'skip' }; }
    }
    if (tick++ % 2 === 0 && await isCancelled?.()) return { action: 'skip', cancelled: true };
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
  return { action: 'timeout' };
}

function safeUrlPath(raw) {
  try { const u = new URL(String(raw || '')); return `${u.host}${u.pathname}`; } catch { return ''; }
}

// 永豐送出登入後，若 form#m_login 已消失且仍在 *.sinopac.com（例如跳轉到 mma.sinopac.com 或登入後公告頁），
// 比照 all-set-tw 視為登入成功，讓 sinopac.mjs 直接取 Cookie 讀資料。
async function isSinopacPostLoginDone(page) {
  const raw = String(page.url?.() || '');
  let host = '';
  try { host = new URL(raw).hostname.toLowerCase(); } catch { return false; }
  if (!host.endsWith('.sinopac.com') && host !== 'sinopac.com') return false;
  return page.evaluate(() => {
    if (document.readyState === 'loading') return false;
    const form = document.querySelector('form#m_login');
    if (form) {
      const s = getComputedStyle(form), r = form.getBoundingClientRect();
      if (s.display !== 'none' && s.visibility !== 'hidden' && r.width > 0 && r.height > 0) return false;
    }
    return true;
  }).catch(() => false);
}

// 國泰世華：登入前公告（#divSystemLoginMsgList）、登入表單送出（NormalDataCheck / .js-login）、
// 密碼變更提醒（暫不變更）與 Email／簡訊 OTP 雙重驗證互動。
async function dismissCathayPreLoginModal(page) {
  const clicked = await page.evaluate(() => {
    const modal = document.querySelector('#divSystemLoginMsgList');
    const btn = modal?.querySelector('button.btn-fill');
    if (!modal || !btn) return false;
    const s = getComputedStyle(modal);
    if (s.display === 'none' || s.visibility === 'hidden' || s.opacity === '0') return false;
    btn.click();
    return true;
  }).catch(() => false);
  if (clicked) await sleep(600);
}

async function dismissCathayPasswordNotice(page) {
  const clicked = await page.evaluate(() => {
    const t = (document.body?.innerText || '').replace(/\s+/g, '');
    if (!/密碼已超過.*未更新/.test(t)) return false;
    const skip = [...document.querySelectorAll('a, button, input[type="button"], [role="button"]')].find(el => {
      const r = el.getBoundingClientRect();
      const txt = `${el.textContent || ''} ${el.getAttribute('value') || ''}`;
      return r.width > 0 && r.height > 0 && /暫不變更/.test(txt);
    });
    if (!skip) return false;
    skip.click();
    return true;
  }).catch(() => false);
  if (clicked) await sleep(1000);
  return clicked;
}

const CATHAY_OTP_INPUT_SEL = '.js-otp-view input:not([type="hidden"]), .login-otp input:not([type="hidden"]), input[autocomplete="one-time-code"], input[inputmode="numeric"], input[name*="otp" i], input[id*="otp" i], input[placeholder*="後6位數字"]';

async function detectCathayOtpScreen(page) {
  return page.evaluate(sel => {
    const visible = el => {
      if (!el || el.hidden) return false;
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const body = (document.body?.innerText || '').replace(/\r/g, '');
    const isTwoStepText = /登入兩步驟驗證|簡訊動態密碼|Email動態密碼|已傳送(?:簡訊|Email)?動態密碼|不在您的信任清單中/i.test(body);
    const hasSend = Boolean(document.querySelector('#js-otp-email-send, #js-otp-send, .js-otp-change-view'));
    const editableInput = el => visible(el) && !el.disabled && !el.readOnly && ['', 'text', 'tel', 'number'].includes(el.type);
    const hasInput = [...document.querySelectorAll(sel)].some(editableInput)
      || (isTwoStepText && [...document.querySelectorAll('input')].some(editableInput));
    if (!hasSend && !hasInput && !isTwoStepText) return null;
    const lines = body.split('\n').map(s => s.trim()).filter(Boolean);
    const sentLine = lines.find(l => /已傳送.*動態密碼/.test(l)) || '';
    const prefix = (body.match(/\b([A-Z]{3,6}-)/) || [])[1] || '';
    const hint = [sentLine, prefix ? `識別碼 ${prefix}` : ''].filter(Boolean).join('・');
    return { hasSend, hasInput, hint };
  }, CATHAY_OTP_INPUT_SEL).catch(() => null);
}

async function sendCathayOtp(page, channel) {
  const selector = channel === 'email' ? '#js-otp-email-send' : '#js-otp-send';
  await page.evaluate(ch => {
    const sel = ch === 'email' ? '#js-otp-email-send' : '#js-otp-send';
    const target = document.querySelector(sel);
    if (target) {
      const r = target.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) return;
    }
    const want = ch === 'email' ? /Email|電子信箱/i : /簡訊|手機/;
    const toggles = [...document.querySelectorAll('.js-otp-change-view')];
    (toggles.find(t => want.test(t.innerText || '')) ?? toggles[0])?.click();
  }, channel);
  await page.waitForSelector?.(selector, { visible: true, timeout: 15_000 }).catch(() => undefined);
  await page.click(selector);
  await page.waitForSelector?.(CATHAY_OTP_INPUT_SEL, { timeout: 15_000 }).catch(() => undefined);
}

async function submitCathayOtpInput(page, rawCode) {
  const m = String(rawCode || '').trim().toUpperCase().match(/^(?:[A-Z]{2,8}-)?(\d{4,8})$/);
  if (!m) return { ok: false, error: '請輸入驗證碼後 4 至 8 位數字（英文前綴可省略）' };
  const otp = m[1];
  const tagged = await page.evaluate(sel => {
    const visible = el => {
      if (!el || el.hidden) return false;
      const r = el.getBoundingClientRect(), s = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden';
    };
    const editable = el => visible(el) && !el.disabled && !el.readOnly && ['', 'text', 'tel', 'number'].includes(el.type);
    document.querySelectorAll('[data-zxb-otp]').forEach(e => e.removeAttribute('data-zxb-otp'));
    const specific = [...document.querySelectorAll(sel)].filter(editable);
    const allInputs = [...document.querySelectorAll('input')].filter(editable);
    const pool = specific.length ? specific : allInputs;
    const input = pool.find(c => /後\s*6\s*位數字|動態密碼|驗證碼/.test(`${c.placeholder || ''} ${c.name || ''} ${c.id || ''}`))
      || pool.find(c => c.maxLength >= 4 && c.maxLength <= 8)
      || pool[0];
    if (!input) return { input: false, submit: false };
    input.setAttribute('data-zxb-otp', 'input');
    const root = input.closest('form, [role="dialog"], main, section') || document;
    const controls = [...root.querySelectorAll('button, a, input[type="submit"], input[type="button"], [role="button"], [class*="btn"]')].filter(visible);
    const textOf = c => (c.tagName === 'INPUT' ? c.value : (c.innerText || c.textContent || '')).replace(/\s+/g, '');
    const submit = controls.find(c => /^(確定|確認|驗證|送出|下一步|登入)$/.test(textOf(c)))
      || controls.find(c => /確定|確認|驗證|送出|登入|下一步/.test(textOf(c)) && !/重新發送|重新寄送|改用|換|取消|返回/.test(textOf(c)));
    if (submit) submit.setAttribute('data-zxb-otp', 'submit');
    return { input: true, submit: !!submit };
  }, CATHAY_OTP_INPUT_SEL);
  if (!tagged.input || !tagged.submit) return { ok: false, error: '找不到國泰驗證碼輸入欄位或確定按鈕' };
  const box = await page.$('[data-zxb-otp="input"]');
  await fillCode(box, otp);
  await (await page.$('[data-zxb-otp="submit"]')).click();
  return { ok: true };
}

async function handleCathayOtpFlow(env, page, check, { runId, onPhase, isCancelled, cancelKey, store, log, waitMs, pollMs, resultWaitMs, resultPollMs }) {
  const hot = store || createHotStore(env);
  const tracer = currentTrace();
  let screen = await detectCathayOtpScreen(page);
  if (!screen) return null;
  if (!screen.hasInput && screen.hasSend) {
    const chId = crypto.randomUUID();
    await hot.put(CHALLENGE_KEY, JSON.stringify({
      id: chId, runId, bank: 'cathay', name: '國泰世華銀行', kind: 'otp_channel',
      hint: '請選擇 Email 或簡訊接收雙重驗證碼', error: '', attempt: 1, maxAttempts: MAX_SUBMITS, submitting: false,
      expiresAt: new Date(Date.now() + waitMs).toISOString(),
    }), { expirationTtl: CHALLENGE_TTL_S });
    tracer?.mark('otp_channel_sent', '等待選擇 Email／簡訊驗證');
    await onPhase?.('waiting_captcha');
    log?.('國泰世華銀行：需要雙重驗證，等待使用者選擇 Email 或簡訊寄送驗證碼…');
    const choice = await waitForUserReply(env, chId, { isCancelled, cancelKey, store: hot, waitMs, pollMs });
    tracer?.mark('otp_channel_reply', `使用者選擇 ${choice.action}`);
    if (choice.action === 'timeout') throw new NeedUserError('國泰世華銀行等待選擇驗證方式逾時，下次需要時再重新同步即可。', 'CAPTCHA_TIMEOUT');
    if (choice.action === 'skip') throw new NeedUserError('已略過國泰世華銀行的雙重驗證。', 'CAPTCHA_SKIPPED');
    const channel = choice.action === 'sms' ? 'sms' : 'email';
    await sendCathayOtp(page, channel);
    screen = (await detectCathayOtpScreen(page)) || screen;
    log?.(`國泰世華銀行：已寄出 ${channel === 'sms' ? '簡訊' : 'Email'} 驗證碼，等待使用者輸入…`);
  }

  let otpError = '';
  for (let tries = 0; tries < MAX_SUBMITS; tries++) {
    const id = crypto.randomUUID();
    const hintText = screen?.hint
      ? `${sanitizeNotice([screen.hint])}，請輸入後 6 位數字（英文前綴可省略）`
      : '請輸入收到的簡訊／Email 驗證碼後 6 位數字（英文前綴可省略）';
    await hot.put(CHALLENGE_KEY, JSON.stringify({
      id, runId, bank: 'cathay', name: '國泰世華銀行', kind: 'otp',
      hint: hintText, error: otpError, attempt: tries + 1, maxAttempts: MAX_SUBMITS, submitting: false,
      expiresAt: new Date(Date.now() + waitMs).toISOString(),
    }), { expirationTtl: CHALLENGE_TTL_S });
    tracer?.mark('otp_sent', `第 ${tries + 1} 次等待輸入雙重驗證碼`);
    await onPhase?.('waiting_captcha');
    log?.(`國泰世華銀行：等待使用者輸入雙重驗證碼（${hintText}）…`);
    const reply = await waitForUserReply(env, id, { isCancelled, cancelKey, store: hot, waitMs, pollMs });
    tracer?.mark('otp_reply', `收到回覆 ${reply.action}`);
    if (reply.action === 'timeout') throw new NeedUserError('國泰世華銀行等待輸入驗證碼逾時，下次需要時再重新同步即可。', 'CAPTCHA_TIMEOUT');
    if (reply.action === 'skip') throw new NeedUserError('已略過國泰世華銀行的雙重驗證。', 'CAPTCHA_SKIPPED');
    await onPhase?.('verifying');
    const res = await submitCathayOtpInput(page, reply.code);
    if (!res.ok) { otpError = res.error; continue; }
    for (let waited = 0; waited < resultWaitMs; waited += resultPollMs) {
      await sleep(resultPollMs);
      await dismissCathayPasswordNotice(page);
      const ok = await Promise.resolve().then(check).catch(() => undefined);
      if (ok) {
        tracer?.mark('login_ok', '雙重驗證登入完成');
        log?.(`國泰世華銀行：雙重驗證登入完成（目前頁面：${safeUrlPath(page.url?.())}）`);
        await onPhase?.('fetching');
        return ok;
      }
    }
    const stillOtp = await detectCathayOtpScreen(page);
    if (!stillOtp?.hasInput) break;
    screen = stillOtp;
    otpError = '驗證碼不正確或尚未通過，請重新輸入';
  }
  return null;
}

// 許多網銀 SPA（例如台新）在 DOM 插入 <input> 後還需要 1～3 秒才會把表單與驗證碼圖顯示出來（rect.width > 0）；
// 這裡最多等 readyWaitMs，同時在原本 frame 被重建或未就緒時也會掃描其他仍附著的 frame。
async function waitForLoginElements(page, target, spec, bank, { readyWaitMs = READY_WAIT_MS, readyPollMs = READY_POLL_MS } = {}) {
  const args = { image: spec.image, input: spec.input, button: spec.button, buttonText: spec.buttonText, captcha: spec.captcha };
  const isReady = f => Boolean(f && (bank === 'cathay' || f.button) && (spec.captcha === false || (f.code && f.image)));
  const deadline = Date.now() + Math.max(0, readyWaitMs);
  let active = target;
  let lastFound = null;
  while (true) {
    const candidates = [];
    if (active && active.detached !== true) candidates.push(active);
    for (const f of page.frames?.() || []) {
      if (f && f !== active && f.detached !== true) candidates.push(f);
    }
    if (!candidates.length && active) candidates.push(active);
    for (const frame of candidates) {
      const f = await frame.evaluate(pageTagLogin, args).catch(() => null);
      if (!f) continue;
      if (isReady(f)) return { target: frame, found: f };
      if (!lastFound || (f.visibleInputs || 0) > (lastFound.visibleInputs || 0) || (f.labels?.length || 0) > (lastFound.labels?.length || 0)) {
        lastFound = f;
        active = frame;
      }
    }
    const left = deadline - Date.now();
    if (left <= 0) return { target: active, found: lastFound || { code: false, image: false, button: false, labels: [] } };
    await sleep(Math.min(readyPollMs, left));
  }
}

const PAGE_LOAD_WAIT_MS = 25_000;
const IMAGE_WAIT_MS = 10_000;
const IMAGE_RELOADS = 2;

async function refreshPicture(target, picture, bank) {
  const src = { fubon: ['#m1_captchaImage', '/B2C/captchaImage?timestamp='], sinopac: ['img[name="imgCode"]', '/Share/OnlineService/ValidateNumber.ashx?'] }[bank];
  if (src) await target.evaluate((sel, url) => { const img = document.querySelector(sel); if (img) img.src = url + Date.now(); }, ...src).catch(() => undefined);
  else await picture.click().catch(() => undefined);
}

// 確認驗證碼圖真的載入後才回傳，避免把破圖傳給使用者。此時帳密還沒送出，載入失敗不需暫停銀行。
async function loadedPicture(target, spec, bank, log) {
  const wait = (fn, timeout) => {
    const p = target.waitForFunction?.(fn, { timeout });
    return p ? p.then(() => true, () => false) : Promise.resolve(true);
  };
  // 永豐在 window load 時才放上驗證碼；太早自行載入的圖會被它換掉，和使用者看到的不一致。
  if (bank === 'sinopac' && !(await wait(() => document.readyState === 'complete', PAGE_LOAD_WAIT_MS))) {
    throw new BankError(`${spec.name}登入頁載入太慢，還沒有送出帳號密碼，請稍後再試。`, 'CAPTCHA_IMAGE');
  }
  for (let reloads = 0; ; reloads++) {
    const ok = await wait(() => {
      const e = document.querySelector('[data-zxb="image"]');
      return e && (e.tagName !== 'IMG' || (e.complete && e.naturalWidth > 0));
    }, IMAGE_WAIT_MS);
    const picture = await target.$('[data-zxb="image"]');
    if (ok && picture) return picture;
    if (reloads >= IMAGE_RELOADS || !picture) throw new BankError(`${spec.name}的驗證碼圖片載入失敗，還沒有送出這次登入，請稍後再試。`, 'CAPTCHA_IMAGE');
    log?.(`${spec.name}：驗證碼圖片沒有載入，重新載入（第 ${reloads + 1} 次）`);
    await refreshPicture(target, picture, bank);
  }
}

export function createManualLogin(env, bank, { runId = '', onPhase, isCancelled, cancelKey = '', store, log, password = '', waitMs = WAIT_USER_MS, pollMs = USER_POLL_MS, readyWaitMs = READY_WAIT_MS, readyPollMs = READY_POLL_MS, resultWaitMs = RESULT_WAIT_MS, resultPollMs = RESULT_POLL_MS } = {}) {
  const spec = MANUAL_SPECS[bank];
  const hot = store || createHotStore(env);
  return async ({ page, target = page, check, filled = true }) => {
    if (!filled) throw stop(spec, '找不到完整的登入欄位');
    const dialogs = [];
    const onDialog = d => {
      dialogs.push(d.message());
      const action = bank === 'fubon' && d.type?.() !== 'alert' ? d.dismiss() : d.accept();
      Promise.resolve(action).catch(() => undefined);
    };
    page.on?.('dialog', onDialog);
    try {
      let submits = 0, refreshes = 0, lastError = '';
      let activeTarget = target;
      while (submits < MAX_SUBMITS && refreshes <= MAX_REFRESHES) {
        if (bank === 'cathay') await dismissCathayPreLoginModal(page);
        const ready = await waitForLoginElements(page, activeTarget, spec, bank, { readyWaitMs, readyPollMs });
        activeTarget = ready.target || activeTarget;
        const found = ready.found;
        const tracer = currentTrace();
        if (submits === 0 && refreshes === 0) tracer?.mark('login_form_ready', '登入表單就緒');
        if (!found.button && bank !== 'cathay') {
          if (found.labels?.length) log?.(`${spec.name}：畫面按鈕清單：${found.labels.join('、')}`);
          const detailParts = [
            found.labels?.length ? `畫面按鈕：${found.labels.slice(0, 6).join('、')}` : '',
            typeof found.visibleInputs === 'number' ? `可見輸入框 ${found.visibleInputs}/${found.totalInputs ?? 0}` : '',
          ].filter(Boolean);
          const why = detailParts.length ? `找不到登入按鈕（${detailParts.join('；')}）` : '找不到登入按鈕';
          throw stop(spec, why);
        }

        if (spec.captcha !== false) {
          if (!found.code || !found.image) {
            const detail = typeof found.visibleInputs === 'number'
              ? `（欄位=${found.code ? '有' : '無'}、圖片=${found.image ? '有' : '無'}、可見輸入框 ${found.visibleInputs}/${found.totalInputs ?? 0}）`
              : '';
            throw stop(spec, `找不到驗證碼欄位或圖片${detail}`);
          }
          const picture = await loadedPicture(activeTarget, spec, bank, log);
          const bytes = await picture.screenshot({ type: 'png' });
          const imageDataUrl = `data:image/png;base64,${Buffer.from(bytes).toString('base64')}`;
          const id = crypto.randomUUID();
          const challenge = {
            id,
            runId,
            bank,
            name: spec.name,
            kind: 'captcha',
            hint: spec.hint,
            imageDataUrl,
            error: lastError,
            attempt: submits + 1,
            maxAttempts: MAX_SUBMITS,
            submitting: false,
            expiresAt: new Date(Date.now() + waitMs).toISOString(),
          };
          await hot.put(CHALLENGE_KEY, JSON.stringify(challenge), { expirationTtl: CHALLENGE_TTL_S });
          tracer?.mark('captcha_sent', `已送出驗證碼圖（第 ${submits + 1} 次）`);
          await onPhase?.('waiting_captcha');
          log?.(`${spec.name}：已傳送驗證碼圖片至帳小簿，等待使用者輸入（最多 ${Math.round(waitMs / 1000)} 秒）…`);

          const reply = await waitForUserReply(env, id, { isCancelled, cancelKey, store: hot, waitMs, pollMs });
          tracer?.mark('captcha_reply', `收到回覆：${reply.cancelled ? 'cancelled' : reply.action}`);
          if (reply.action === 'timeout') {
            throw new NeedUserError(`${spec.name}等待輸入驗證碼逾時，下次需要時再重新同步即可。`, 'CAPTCHA_TIMEOUT');
          }
          if (reply.action === 'skip') {
            throw new NeedUserError(`已略過${spec.name}的驗證碼輸入。`, 'CAPTCHA_SKIPPED');
          }
          if (reply.action === 'refresh') {
            refreshes++;
            lastError = '';
            await refreshPicture(activeTarget, picture, bank);
            await sleep(1500);
            continue;
          }

          const code = String(reply.code || '').trim();
          if (!code || code.length > 16) {
            lastError = '請輸入有效的驗證碼';
            continue;
          }
          await hot.put(CHALLENGE_KEY, JSON.stringify({ ...challenge, submitting: true, error: '' }), { expirationTtl: 60 });
          await onPhase?.('verifying');
          const box = await activeTarget.$('[data-zxb="code"]');
          await fillCode(box, code);
        }

        // 部分銀行（例如台北富邦 0290 驗證碼錯誤）在驗錯後會自動清空密碼欄位；重試送出前若密碼欄是空的，自動補回原密碼。
        if (password && spec.password) {
          await activeTarget.evaluate((sel, pw) => {
            const el = [...document.querySelectorAll(sel)].find(e => {
              const r = e.getBoundingClientRect();
              return !e.disabled && r.width > 0 && r.height > 0;
            }) || document.querySelector(sel);
            if (!el || el.value) return false;
            const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
            if (setter) setter.call(el, pw);
            else el.value = pw;
            if (el.value !== pw) el.value = pw;
            el.dispatchEvent(new Event('input', { bubbles: true }));
            el.dispatchEvent(new Event('change', { bubbles: true }));
            return true;
          }, spec.password, password).catch(() => false);
        }

        const before = new Set(await activeTarget.evaluate(pageText).catch(() => []));
        const seen = dialogs.length;
        const nav = page.waitForNavigation?.({ waitUntil: 'domcontentloaded', timeout: 15_000 }).catch(() => null);
        if (bank === 'cathay') {
          const invoked = await page.evaluate(() => {
            if (typeof window.NormalDataCheck !== 'function') return false;
            window.NormalDataCheck();
            return true;
          }).catch(() => false);
          if (!invoked) {
            const btn = (await activeTarget.$('[data-zxb="button"]')) || (await page.$('.js-login'));
            if (!btn) throw stop(spec, '找不到登入按鈕');
            await btn.click();
          }
        } else if (bank === 'fubon') {
          const invoked = await activeTarget.evaluate(() => {
            if (typeof window.doLogin !== 'function') return false;
            if (window.fuboncsaCelebrusApi) window.fuboncsaCelebrusApi = undefined;
            if (typeof window.trackClick === 'function' && !window.trackClick.__zxbSafe) {
              const orig = window.trackClick;
              const wrapped = function (...args) { try { return orig.apply(this, args); } catch { return true; } };
              wrapped.__zxbSafe = true;
              window.trackClick = wrapped;
            }
            window.doLogin();
            return true;
          }).catch(() => false);
          if (!invoked) {
            const btn = await activeTarget.$('[data-zxb="button"]');
            if (!btn) throw stop(spec, '找不到登入按鈕');
            await btn.click();
          }
        } else {
          await (await activeTarget.$('[data-zxb="button"]')).click();
        }
        submits++;
        tracer?.mark('login_submitted', `已送出登入（第 ${submits} 次）`);
        await Promise.race([nav || Promise.resolve(), sleep(1500)]);

        let wrong = false;
        let lastMessages = [];
        const everMessages = new Set();
        for (let waited = 0; waited < resultWaitMs && !wrong; waited += resultPollMs) {
          await sleep(resultPollMs);
          if (bank === 'cathay') {
            await dismissCathayPasswordNotice(page);
            const otpOk = await handleCathayOtpFlow(env, page, check, { runId, onPhase, isCancelled, cancelKey, store: hot, log, waitMs, pollMs, resultWaitMs, resultPollMs });
            if (otpOk) return otpOk;
          }
          let ok = await Promise.resolve().then(check).catch(() => undefined);
          if (!ok && bank === 'sinopac' && waited >= resultPollMs) {
            if (await isSinopacPostLoginDone(page)) ok = true;
          }
          if (ok) {
            tracer?.mark('login_ok', '登入完成');
            log?.(`${spec.name}：登入完成（目前頁面：${safeUrlPath(page.url?.())}）`);
            await onPhase?.('fetching');
            return ok;
          }
          const fresh = (await activeTarget.evaluate(pageText).catch(() => [])).filter(l => !before.has(l));
          const curDialogs = dialogs.slice(seen);
          for (const m of [...curDialogs, ...fresh]) if (m) everMessages.add(m);
          if (curDialogs.length || fresh.length) lastMessages = [...curDialogs, ...fresh];
          wrong = spec.captcha !== false
            && lastMessages.some(isWrongCaptcha)
            && !lastMessages.some(m => /密碼.{0,12}(錯誤|有誤|不符)/.test(m));
        }

        if (!wrong) {
          const where = safeUrlPath(page.url?.());
          const hint = sanitizeNotice(lastMessages.length ? lastMessages : [...everMessages]);
          log?.(`${spec.name}：送出後逾時（目前頁面：${where || '未知'}；訊息：${hint || '無'}）`);
          const parts = [where ? `停留頁面：${where}` : '', hint ? `畫面訊息：${hint}` : ''].filter(Boolean);
          const detail = parts.length ? `（${parts.join('；')}）` : '';
          throw stop(spec, spec.captcha === false
            ? `送出後沒有登入成功，可能要求簡訊／Email 驗證或系統提示${detail}`
            : `送出後沒有登入成功，可能是帳密錯誤、需要額外驗證或網頁改版${detail}`);
        }
        lastError = '驗證碼錯誤，請看新圖片再輸入一次';
        await sleep(1200);
      }
      throw new NeedUserError(`${spec.name}驗證碼嘗試次數已達上限，請稍後再同步。`, 'CAPTCHA_FAILED');
    } catch (e) {
      if (e?.needUser || e?.code === 'CAPTCHA_IMAGE') throw e;
      throw stop(spec, `登入頁面和預期的不一樣（${String(e?.name || 'Error')}）`);
    } finally {
      page.off?.('dialog', onDialog);
      await hot.delete(CHALLENGE_KEY).catch(() => undefined);
    }
  };
}
