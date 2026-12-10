// 帳小簿銀行同步（Worker 版）— 圖形驗證碼改由使用者在帳小簿 App 畫面親手看圖輸入（完全不使用 AI／OCR 辨識）。
// 運作流程：
//   1. 網銀頁已由連接器填好身分證／代號／密碼後，擷取驗證碼圖片並寫入 KV（challenge:current，TTL 4 分鐘）。
//   2. 帳小簿 App 透過 GET /status 取得圖片並顯示輸入框；使用者輸入後由 POST /challenge 寫入 challenge:reply:<id>。
//   3. 支援「送出（submit）」、「換一張（refresh）」、「略過這家（skip）」；輸錯驗證碼會換新圖讓使用者重打（最多 3 次）。
//   4. 任何帳密錯誤、鎖定訊息或不明畫面一律立刻停止並暫停該銀行；使用者略過或逾時則不暫停。
import { NeedUserError } from '../../lib/util.mjs';

export const CHALLENGE_KEY = 'challenge:current';
export const challengeReplyKey = id => `challenge:reply:${id}`;

const MAX_SUBMITS = 3;
const MAX_REFRESHES = 8;
const WAIT_USER_MS = 180_000;
const USER_POLL_MS = 1_500;
const RESULT_WAIT_MS = 25_000;
const RESULT_POLL_MS = 1_000;
const CHALLENGE_TTL_S = 240;

// 各銀行驗證碼欄位與圖片選擇器（未命中時退回以名稱與距離尋找）。
export const MANUAL_SPECS = {
  sinopac: { name: '永豐銀行', image: 'img[name="imgCode"]', input: '#CheckValidateNumber', hint: '6 位數字' },
  taishin: { name: '台新銀行', image: 'img._field_item__verify-code', hint: '數字' },
  fubon: { name: '台北富邦銀行', input: '#m1_userCaptcha', hint: '6 位數字' },
  ubot: { name: '聯邦銀行', input: '#CAPTCHA', hint: '4 到 6 碼英數' },
  cathay: { name: '國泰世華銀行', captcha: false, hint: '' },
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
function pageTagLogin({ image, input, captcha }) {
  const visible = e => {
    if (!e) return false;
    const r = e.getBoundingClientRect(), s = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none';
  };
  const names = e => [e.id, e.getAttribute('name'), e.getAttribute('placeholder'), e.getAttribute('alt'), e.getAttribute('src'), e.className, e.getAttribute('aria-label')].join(' ');
  const centre = e => { const r = e.getBoundingClientRect(); return [r.left + r.width / 2, r.top + r.height / 2]; };
  const distance = (a, b) => { const [x, y] = centre(a), [u, v] = centre(b); return Math.hypot(x - u, y - v); };
  document.querySelectorAll('[data-zxb]').forEach(e => e.removeAttribute('data-zxb'));
  const password = [...document.querySelectorAll('input[type="password"]')].find(visible);
  const code = captcha === false
    ? null
    : (input && visible(document.querySelector(input)) && document.querySelector(input))
      || [...document.querySelectorAll('input')].find(i => visible(i) && /captcha|validate|checkcode|verif|驗證碼/i.test(names(i)));
  const anchor = code || password;
  if (!anchor) return { code: false, image: false, button: false, labels: [] };

  let picture = null;
  if (code) {
    const pickImg = image && document.querySelector(image);
    picture = visible(pickImg) ? pickImg : null;
    if (!picture) {
      const sized = [...document.querySelectorAll('img, canvas')].filter(e => {
        const r = e.getBoundingClientRect();
        return visible(e) && r.width >= 45 && r.width <= 360 && r.height >= 16 && r.height <= 140;
      });
      const named = sized.filter(e => /captcha|valid|verif|check|code|驗證/i.test(names(e)));
      picture = (named.length ? named : sized.filter(e => distance(e, code) < 300)).sort((a, b) => distance(a, code) - distance(b, code))[0] || null;
    }
    code.setAttribute('data-zxb', 'code');
    picture?.setAttribute('data-zxb', 'image');
  }

  const label = e => (e.textContent || e.value || e.getAttribute('alt') || e.getAttribute('aria-label') || '').replace(/\s+/g, '');
  const btns = [...document.querySelectorAll('button, a, input[type="submit"], input[type="button"], input[type="image"], [role="button"]')]
    .filter(e => visible(e) && !e.disabled);
  const forbid = /忘記|清除|取消|重設|註冊|開戶|申請|換一張|重新產生|語音|返回|關閉|忘記密碼/i;
  const exact = btns.filter(e => /^(登入|立即登入|確認登入|登入網銀|確認|送出|Login|SignIn)$/i.test(label(e)));
  const fuzzy = exact.length ? exact : btns.filter(e => {
    const l = label(e);
    if (!l || l.length > 14 || forbid.test(l)) return false;
    return /登入|login/i.test(l) || (e.type === 'submit' && distance(e, anchor) < 360);
  });
  const button = fuzzy.sort((a, b) => distance(a, anchor) - distance(b, anchor))[0] || null;
  button?.setAttribute('data-zxb', 'button');
  return {
    code: !!code,
    image: !!picture,
    button: !!button,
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
    e.focus();
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    if (setter) setter.call(e, '');
    e.value = '';
    e.dispatchEvent(new Event('input', { bubbles: true }));
    if (setter) setter.call(e, v);
    else e.value = v;
    if (e.value !== v) e.value = v;
    e.dispatchEvent(new Event('input', { bubbles: true }));
    e.dispatchEvent(new Event('change', { bubbles: true }));
  }, code);
}

export async function waitForUserReply(env, id, { isCancelled, waitMs = WAIT_USER_MS, pollMs = USER_POLL_MS } = {}) {
  const key = challengeReplyKey(id);
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const raw = await env.STATE.get(key);
    if (raw) {
      await env.STATE.delete(key);
      try { return JSON.parse(raw); } catch { return { action: 'skip' }; }
    }
    if (await isCancelled?.()) return { action: 'skip', cancelled: true };
    await sleep(Math.min(pollMs, Math.max(0, deadline - Date.now())));
  }
  return { action: 'timeout' };
}

export function createManualLogin(env, bank, { runId = '', onPhase, isCancelled, log, waitMs = WAIT_USER_MS, pollMs = USER_POLL_MS, resultWaitMs = RESULT_WAIT_MS, resultPollMs = RESULT_POLL_MS } = {}) {
  const spec = MANUAL_SPECS[bank];
  return async ({ page, target = page, check, filled = true }) => {
    if (!filled) throw stop(spec, '找不到完整的登入欄位');
    const dialogs = [];
    const onDialog = d => { dialogs.push(d.message()); d.accept().catch(() => undefined); };
    page.on?.('dialog', onDialog);
    try {
      let submits = 0, refreshes = 0, lastError = '';
      while (submits < MAX_SUBMITS && refreshes <= MAX_REFRESHES) {
        const found = await target.evaluate(pageTagLogin, { image: spec.image, input: spec.input, captcha: spec.captcha });
        if (!found.button) {
          if (found.labels?.length) log?.(`${spec.name}：畫面按鈕清單：${found.labels.join('、')}`);
          throw stop(spec, '找不到登入按鈕');
        }

        if (spec.captcha !== false) {
          if (!found.code || !found.image) throw stop(spec, '找不到驗證碼欄位或圖片');
          await target.waitForFunction?.(() => {
            const e = document.querySelector('[data-zxb="image"]');
            return e && (e.tagName !== 'IMG' || (e.complete && e.naturalWidth > 0));
          }, { timeout: 10_000 }).catch(() => undefined);
          const picture = await target.$('[data-zxb="image"]');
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
          await env.STATE.put(CHALLENGE_KEY, JSON.stringify(challenge), { expirationTtl: CHALLENGE_TTL_S });
          await onPhase?.('waiting_captcha');
          log?.(`${spec.name}：已傳送驗證碼圖片至帳小簿，等待使用者輸入（最多 ${Math.round(waitMs / 1000)} 秒）…`);

          const reply = await waitForUserReply(env, id, { isCancelled, waitMs, pollMs });
          if (reply.action === 'timeout') {
            throw new NeedUserError(`${spec.name}等待輸入驗證碼逾時，下次需要時再重新同步即可。`, 'CAPTCHA_TIMEOUT');
          }
          if (reply.action === 'skip') {
            throw new NeedUserError(`已略過${spec.name}的驗證碼輸入。`, 'CAPTCHA_SKIPPED');
          }
          if (reply.action === 'refresh') {
            refreshes++;
            lastError = '';
            await picture.click().catch(() => undefined);
            await sleep(1500);
            continue;
          }

          const code = String(reply.code || '').trim();
          if (!code || code.length > 16) {
            lastError = '請輸入有效的驗證碼';
            continue;
          }
          await env.STATE.put(CHALLENGE_KEY, JSON.stringify({ ...challenge, submitting: true, error: '' }), { expirationTtl: 60 });
          await onPhase?.('verifying');
          const box = await target.$('[data-zxb="code"]');
          await fillCode(box, code);
        }

        const before = new Set(await target.evaluate(pageText).catch(() => []));
        const seen = dialogs.length;
        await (await target.$('[data-zxb="button"]')).click();
        submits++;

        let wrong = false;
        let lastMessages = [];
        for (let waited = 0; waited < resultWaitMs && !wrong; waited += resultPollMs) {
          await sleep(resultPollMs);
          const ok = await Promise.resolve().then(check).catch(() => undefined);
          if (ok) {
            await onPhase?.('fetching');
            return ok;
          }
          const fresh = (await target.evaluate(pageText).catch(() => [])).filter(l => !before.has(l));
          lastMessages = [...dialogs.slice(seen), ...fresh];
          wrong = spec.captcha !== false
            && lastMessages.some(isWrongCaptcha)
            && !lastMessages.some(m => /密碼.{0,12}(錯誤|有誤|不符)/.test(m));
        }

        if (!wrong) {
          const hint = sanitizeNotice(lastMessages);
          const detail = hint ? `（銀行畫面訊息：${hint}）` : '';
          throw stop(spec, spec.captcha === false
            ? `送出後沒有登入成功，可能要求簡訊／Email 驗證或系統提示${detail}`
            : `送出後沒有登入成功，可能是帳密錯誤、需要額外驗證或網頁改版${detail}`);
        }
        lastError = '驗證碼錯誤，請看新圖片再輸入一次';
        await sleep(1200);
      }
      throw new NeedUserError(`${spec.name}驗證碼嘗試次數已達上限，請稍後再同步。`, 'CAPTCHA_FAILED');
    } catch (e) {
      if (e?.needUser) throw e;
      throw stop(spec, `登入頁面和預期的不一樣（${String(e?.name || 'Error')}）`);
    } finally {
      page.off?.('dialog', onDialog);
      await env.STATE.delete(CHALLENGE_KEY).catch(() => undefined);
    }
  };
}
