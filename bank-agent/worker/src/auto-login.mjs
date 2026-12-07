// 帳小簿銀行同步（Worker 版）— finishes a bank login that the computer version leaves to the user: reads the picture code
// with Workers AI, types it and presses 登入. Retry rule adapted from ALL SET / 不用記帳 (MIT, see ../../LICENSE-ALLSET.txt).
//
// Banks lock online banking after a few bad logins, so this stops early:
//  - an unreadable picture is replaced without sending anything;
//  - the form is sent again only when the bank's new message clearly says the picture code was wrong (MAX_SUBMITS);
//  - every other outcome (refused password, OTP, an unknown page, timeout) throws AUTO_LOGIN_UNKNOWN, which pauses the bank.
// It never answers an SMS / e-mail code or a device check.
import { BankError, NeedUserError } from '../../lib/util.mjs';

export const CAPTCHA_MODEL = '@cf/google/gemma-4-26b-a4b-it';
const MAX_READS = 5, MAX_SUBMITS = 2, RESULT_WAIT_MS = 25_000, POLL_MS = 1_000;

// image / input: selectors tried first (otherwise found by their names). code: what a valid answer looks like.
export const LOGIN_SPECS = {
  sinopac: { name: '永豐銀行', image: 'img[name="imgCode"]', input: '#CheckValidateNumber', code: /^\d{6}$/, hint: '6 位數字' },
  taishin: { name: '台新銀行', image: 'img._field_item__verify-code', code: /^\d{4,8}$/, hint: '數字' },
  fubon: { name: '台北富邦銀行', input: '#m1_userCaptcha', code: /^\d{6}$/, hint: '6 位數字' },
  ubot: { name: '聯邦銀行', input: '#CAPTCHA', code: /^[0-9A-Za-z]{4,6}$/, hint: '4 到 6 個英文字母或數字' },
  cathay: { name: '國泰世華銀行', captcha: false },
};

const sleep = ms => new Promise(r => setTimeout(r, ms));
const stop = (spec, why) => new NeedUserError(`${spec.name}自動登入停止：${why}。請先用銀行網銀或 App 確認可以登入。`, 'AUTO_LOGIN_UNKNOWN');

// Only a message that is about the picture code, and not about the id or password.
export function isWrongCaptcha(text) {
  const t = String(text || '').replace(/\s+/g, '');
  if (/密碼|代號|代碼|身分證|鎖|停用/.test(t)) return false;
  return /(驗證碼|圖形驗證|檢核碼|圖形碼)[^。]{0,10}(錯誤|有誤|不符|不正確)|(錯誤|不正確)的?(圖形)?(驗證碼|檢核碼)/.test(t);
}

export async function recognizeCaptcha(ai, bytes, spec) {
  let out;
  try {
    out = await ai.run(CAPTCHA_MODEL, {
      messages: [{ role: 'user', content: [
        { type: 'text', text: `This is a verification code picture. Reply with only the characters shown (${spec.hint}), no spaces, no other words.` },
        { type: 'image_url', image_url: { url: `data:image/png;base64,${Buffer.from(bytes).toString('base64')}` } },
      ] }],
      temperature: 0, max_completion_tokens: 64, chat_template_kwargs: { enable_thinking: false },
    });
  } catch (e) { throw new BankError(`Workers AI 無法辨識驗證碼（${String(e?.message || e).slice(0, 120)}）`, 'CAPTCHA_AI'); }
  const text = String(out?.response ?? out?.choices?.[0]?.message?.content ?? '').replace(/\s+/g, '');
  return spec.code.test(text) ? text : null;
}

// Runs in the bank page: tags the code box, its picture and the 登入 button nearest to the form.
function pageTagLogin({ image, input, captcha }) {
  const visible = e => { const r = e.getBoundingClientRect(), s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const names = e => [e.id, e.getAttribute('name'), e.getAttribute('placeholder'), e.getAttribute('alt'), e.getAttribute('src'), e.className].join(' ');
  const centre = e => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const distance = (a, b) => { const [x, y] = centre(a), [u, v] = centre(b); return Math.hypot(x - u, y - v); };
  document.querySelectorAll('[data-zxb]').forEach(e => e.removeAttribute('data-zxb'));
  const password = [...document.querySelectorAll('input[type="password"]')].find(visible);
  const code = captcha === false ? null : (input && document.querySelector(input)) || [...document.querySelectorAll('input')].find(i => visible(i) && /captcha|validate|checkcode|verif|驗證碼/i.test(names(i)));
  const anchor = code || password; if (!anchor) return { code: false, image: false, button: false };
  let picture = null;
  if (code) {
    picture = image && document.querySelector(image);
    if (!picture) {
      const sized = [...document.querySelectorAll('img, canvas')].filter(e => { const r = e.getBoundingClientRect(); return visible(e) && r.width >= 50 && r.width <= 320 && r.height >= 18 && r.height <= 120; });
      const named = sized.filter(e => /captcha|valid|verif|check|code|驗證/i.test(names(e)));
      picture = (named.length ? named : sized.filter(e => distance(e, code) < 260)).sort((a, b) => distance(a, code) - distance(b, code))[0] || null;
    }
    code.setAttribute('data-zxb', 'code'); picture?.setAttribute('data-zxb', 'image');
  }
  const label = e => (e.textContent || e.value || e.getAttribute('alt') || '').replace(/\s+/g, '');
  const button = [...document.querySelectorAll('button, a, input[type="submit"], input[type="button"], input[type="image"], [role="button"]')]
    .filter(e => visible(e) && /^(登入|立即登入|確認登入|登入網銀|Login)$/i.test(label(e))).sort((a, b) => distance(a, anchor) - distance(b, anchor))[0];
  button?.setAttribute('data-zxb', 'button');
  return { code: !!code, image: !!picture, button: !!button };
}
const pageText = () => (document.body?.innerText || '').split('\n').map(s => s.trim()).filter(Boolean);

// target: the page or frame holding the form. check(): truthy once logged in (its value is returned).
async function attempt(ai, spec, { page, target, check }) {
  const dialogs = [];
  const onDialog = d => { dialogs.push(d.message()); d.accept().catch(() => undefined); };
  page.on?.('dialog', onDialog);
  try {
    let reads = 0, submits = 0;
    while (reads < MAX_READS && submits < MAX_SUBMITS) {
      const found = await target.evaluate(pageTagLogin, { image: spec.image, input: spec.input, captcha: spec.captcha });
      if (!found.button) throw stop(spec, '找不到登入按鈕');
      if (spec.captcha !== false) {
        if (!found.code || !found.image) throw stop(spec, '找不到驗證碼欄位或圖片');
        await target.waitForFunction(() => { const e = document.querySelector('[data-zxb="image"]'); return e && (e.tagName !== 'IMG' || (e.complete && e.naturalWidth > 0)); }, { timeout: 10_000 });
        const picture = await target.$('[data-zxb="image"]');
        const code = await recognizeCaptcha(ai, await picture.screenshot({ type: 'png' }), spec);
        reads++;
        if (!code) { await picture.click(); await sleep(1500); continue; }
        const box = await target.$('[data-zxb="code"]');
        await box.evaluate(e => { e.value = ''; e.focus(); });
        await box.type(code, { delay: 40 });
      }
      const before = new Set(await target.evaluate(pageText)), seen = dialogs.length;
      await (await target.$('[data-zxb="button"]')).click();
      submits++;
      let wrong = false;
      for (let waited = 0; waited < RESULT_WAIT_MS && !wrong; waited += POLL_MS) {
        await sleep(POLL_MS);
        const ok = await Promise.resolve().then(check).catch(() => undefined);
        if (ok) return ok;
        const fresh = (await target.evaluate(pageText).catch(() => [])).filter(l => !before.has(l));
        const messages = [...dialogs.slice(seen), ...fresh];
        wrong = spec.captcha !== false && messages.some(isWrongCaptcha) && !messages.some(m => /密碼.{0,12}(錯誤|有誤|不符)/.test(m));
      }
      if (!wrong) throw stop(spec, spec.captcha === false ? '送出後沒有登入成功（可能要求簡訊／Email 驗證）' : '送出後的結果不明（可能是帳密錯誤、需要額外驗證或網頁改版）');
      await sleep(1500);
    }
    throw new BankError(`${spec.name}驗證碼辨識失敗，下次排程再試。`, 'CAPTCHA_FAILED');
  } finally { page.off?.('dialog', onDialog); }
}

// The `autoLogin` hook of the connectors. filled: false when the id or password boxes were not all found.
export function autoLogin(env, bank) {
  const spec = LOGIN_SPECS[bank];
  return async ({ page, target = page, check, filled = true }) => {
    if (!filled) throw stop(spec, '找不到完整的登入欄位');
    try { return await attempt(env.AI, spec, { page, target, check }); }
    catch (e) { if (e?.needUser || e instanceof BankError) throw e; throw stop(spec, `登入頁面和預期的不一樣（${String(e?.name || 'Error')}）`); }
  };
}
