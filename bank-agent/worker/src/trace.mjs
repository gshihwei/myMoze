// 帳小簿銀行同步（Worker 版）— 結構化同步時間軸與耗時追蹤。
// 透過 AsyncLocalStorage 在單次 Queue 任務內自動串聯 Queue 排隊、雲端登入、Browser Run 開關窗、
// 驗證碼互動、各銀行抓取步驟與 Supabase 寫入的毫秒耗時；僅記錄步驟與統計，不記錄任何帳密或個資。
import { AsyncLocalStorage } from 'node:async_hooks';

const traceStorage = new AsyncLocalStorage();
const MAX_EVENTS = 36;

export function runWithTrace(tracer, fn) {
  return traceStorage.run(tracer, fn);
}

export function currentTrace() {
  return traceStorage.getStore() || null;
}

export function sanitizeTraceDetail(text) {
  return String(text || '')
    .replace(/(?<![A-Z0-9])[A-Z][12]\d{8}(?![0-9])/gi, '[身分證已遮罩]')
    .replace(/\d(?:[ -]?\d){7,}/g, '[號碼已遮罩]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 120);
}

// 台灣時間 HH:MM:SS.mmm（便於直接比對手機畫面時間）
export function formatTaipeiClock(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n)) return '';
  const d = new Date(n + 8 * 3600_000);
  const p2 = v => String(v).padStart(2, '0');
  const p3 = v => String(v).padStart(3, '0');
  return `${p2(d.getUTCHours())}:${p2(d.getUTCMinutes())}:${p2(d.getUTCSeconds())}.${p3(d.getUTCMilliseconds())}`;
}

export function createBankTrace({ bank = '', name = '', queuedAt = '', now = () => Date.now() } = {}) {
  const startMs = now();
  const parsedQueued = Date.parse(queuedAt || '');
  const queuedMs = Number.isFinite(parsedQueued) && parsedQueued <= startMs ? parsedQueued : startMs;
  const originMs = queuedMs;
  const queueWaitMs = Math.max(0, startMs - queuedMs);
  const events = [];
  let lastMs = originMs;
  let browserLaunchingMs = null;
  let browserStartMs = null;
  let browserEndMs = null;
  let browserLaunchMs = null;
  let egressStats = null;

  const pushEvent = (tMs, step, detail = '') => {
    if (events.length >= MAX_EVENTS) return;
    const ms = Math.max(0, Math.round(tMs - originMs));
    const dt = Math.max(0, Math.round(tMs - lastMs));
    lastMs = Math.max(lastMs, tMs);
    const clean = sanitizeTraceDetail(detail);
    events.push({
      at: formatTaipeiClock(tMs),
      ms,
      dt,
      step: String(step || 'step'),
      ...(clean ? { detail: clean } : {}),
    });
  };

  if (queueWaitMs > 0) pushEvent(queuedMs, 'queued', '排入佇列');
  pushEvent(startMs, 'consumer_start', queueWaitMs > 0 ? `佇列等待 ${(queueWaitMs / 1000).toFixed(1)}s` : '開始執行');

  const mark = (step, detail = '') => {
    pushEvent(now(), step, detail);
  };

  const browserLaunching = () => {
    browserLaunchingMs = now();
    pushEvent(browserLaunchingMs, 'browser_launch_start', '啟動雲端瀏覽器');
  };

  const browserLaunched = () => {
    const t = now();
    browserStartMs = t;
    browserLaunchMs = browserLaunchingMs != null ? Math.max(0, Math.round(t - browserLaunchingMs)) : null;
    pushEvent(t, 'browser_launch', browserLaunchMs != null ? `瀏覽器就緒（啟動 ${(browserLaunchMs / 1000).toFixed(1)}s）` : '瀏覽器就緒');
  };

  const browserClosed = stats => {
    if (browserEndMs != null) return;
    const t = now();
    browserEndMs = t;
    if (stats && typeof stats === 'object') {
      egressStats = {
        proxied: Number(stats.proxied) || 0,
        cached: Number(stats.cached) || 0,
        aborted: Number(stats.aborted) || 0,
        failed: Number(stats.failed) || 0,
      };
    }
    const usedMs = browserStartMs != null ? Math.max(0, Math.round(t - browserStartMs)) : 0;
    const extra = egressStats
      ? `（瀏覽器 ${(usedMs / 1000).toFixed(1)}s；代發 proxied=${egressStats.proxied} cached=${egressStats.cached} aborted=${egressStats.aborted} failed=${egressStats.failed}）`
      : usedMs > 0 ? `（瀏覽器 ${(usedMs / 1000).toFixed(1)}s）` : '';
    pushEvent(t, 'browser_closed', `關閉瀏覽器${extra}`);
  };

  const summary = ({ finished = false } = {}) => {
    const t = now();
    const browserMs = browserStartMs != null
      ? Math.max(0, Math.round((browserEndMs ?? t) - browserStartMs))
      : 0;
    return {
      bank,
      name,
      queuedAt: new Date(queuedMs).toISOString(),
      startedAt: new Date(startMs).toISOString(),
      ...(finished ? { finishedAt: new Date(t).toISOString() } : {}),
      queueWaitMs: Math.round(queueWaitMs),
      totalMs: Math.max(0, Math.round(t - originMs)),
      workMs: Math.max(0, Math.round(t - startMs)),
      ...(browserLaunchMs != null ? { browserLaunchMs } : {}),
      browserMs,
      ...(egressStats ? { egressStats } : {}),
      trace: events.slice(),
    };
  };

  return { mark, browserLaunching, browserLaunched, browserClosed, summary };
}
