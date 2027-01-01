// 日期選擇器 tests (V26.109)
'use strict';
const { bundle, test, assert } = require('./_bundle.js');
const st = () => ({ accounts: [], categories: [], projects: [], budgets: [], loans: [], recurring: [], transactions: [] });
test('月曆格子：六週、從週日或指定星期開始', () => {
  const b = bundle(st()), c = b.J("dpCells('2024-12',0)"); assert.equal(c.length, 42); assert.equal(c[0].iso, '2024-12-01'); assert.equal(c[6].iso, '2024-12-07'); assert.equal(c[30].iso, '2024-12-31'); assert.equal(c[31].out, true); assert.equal(c[41].iso, '2025-01-11');
  const m = b.J("dpCells('2024-12',1)"); assert.equal(m[0].iso, '2024-11-25'); assert.equal(m[0].out, true);
});
test('鍵盤輸入的日期格式', () => {
  const b = bundle(st()), P = s => b.run(`dpParse(${JSON.stringify(s)},'2024-05-01')`);
  assert.equal(P('2024-12-07'), '2024-12-07'); assert.equal(P('2024/12/7'), '2024-12-07'); assert.equal(P('20241207'), '2024-12-07'); assert.equal(P('2024年12月7日'), '2024-12-07'); assert.equal(P('12/7'), '2024-12-07'); assert.equal(P('2024-02-30'), ''); assert.equal(P('abc'), '');
});
test('日期欄直接打 8 碼數字會換成該日期，打錯或中斷則不動', () => {
  const b = bundle(st());
  const r = b.J(`(() => {
    const mk = v => ({ value: v, dataset: {}, fired: [], matches: () => true, dispatchEvent(e) { this.fired.push(e.type); } });
    globalThis.Event = function (t) { this.type = t; };
    const key = (i, k) => { let stop = false; dpTypeKey({ key: k, target: i, preventDefault() { stop = true; } }); return stop; };
    const a = mk('2027-01-01'), stops = [...'20260224'].map(k => key(a, k));
    const bad = mk('2027-01-01'); [...'20260231'].forEach(k => key(bad, k));
    const cut = mk('2027-01-01'); [...'2026', 'Tab', ...'0224'].forEach(k => key(cut, k));
    return { a: a.value, fired: a.fired, stops, bad: bad.value, cut: cut.value };
  })()`);
  assert.equal(r.a, '2026-02-24'); assert.deepEqual(r.fired, ['input', 'change']);
  assert.deepEqual(r.stops, [false, false, false, false, false, false, false, true]);
  assert.equal(r.bad, '2027-01-01'); assert.equal(r.cut, '2027-01-01');
});
