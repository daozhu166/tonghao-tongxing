'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { webcrypto } = require('node:crypto');

function memory() {
  const state = new Map();
  return { getItem: (key) => state.get(key) ?? null, setItem: (key, value) => state.set(key, value),
    removeItem: (key) => state.delete(key) };
}

test('GitHub Pages 演示页面可切换身份并完成报名、签到、结算和兑换', async () => {
  const tags = new Map();
  const listens = {};
  const element = () => ({ innerHTML: '', classList: { toggle() {} }, getAttribute() {}, setAttribute() {}, focus() {},
    addEventListener(name, listener) { listens[name] = listener; } });
  const sessionStorage = memory();
  const localStorage = memory();
  const ctx = vm.createContext({
    window: { TH_MODE: 'browser', confirm: () => true, addEventListener() {} },
    document: { querySelector(query) { if (!tags.has(query)) tags.set(query, element()); return tags.get(query); }, documentElement: element() },
    location: { hash: '', search: '' }, sessionStorage, localStorage, crypto: webcrypto, URLSearchParams, structuredClone,
    fetch: () => assert.fail('GitHub Pages 演示应在当前浏览器内运行')
  });
  const run = (code) => vm.runInContext(code, ctx);
  const core = fs.readFileSync('core/pilot.cjs', 'utf8');
  run('(() => { const module = {};\n' + core + '\nwindow.Pilot = module.exports; })();');
  run(fs.readFileSync('web/app.js', 'utf8'));
  const screen = () => tags.get('#screen').innerHTML;
  const action = (name, data) => run('run(' + JSON.stringify(name) + ',' + JSON.stringify(data) + ')');
  const route = (part) => { ctx.location.hash = '#' + part; run('render()'); };
  assert.match(screen(), /选择试用身份/);
  await action('login', { account: 'lin' });
  assert.match(screen(), /邻里剪纸小聚/);
  await action('book', { event: 'demo-event', usePoints: true });
  route('mine');
  assert.match(screen(), /预计现金 ¥12.00/);
  const [booking] = JSON.parse(localStorage.getItem('th-state-v1')).bookings;
  await action('login', { account: 'staff' });
  assert.match(screen(), /林阿姨/);
  await action('recordPaid', { booking: booking.id, confirmed: true });
  await action('checkIn', { booking: booking.id, confirmed: true });
  await action('finishEvent', { event: 'demo-event', actualTotal: 1500, receipt: 'DEMO' });
  assert.match(screen(), /待处理退款 ¥2.00/);
  await action('login', { account: 'lin' });
  route('wallet');
  assert.match(screen(), /鲜鸡蛋/);
  await action('redeem', { good: 'eggs' });
  assert.match(screen(), /领取码/);
  const [order] = JSON.parse(localStorage.getItem('th-state-v1')).orders;
  await action('login', { account: 'staff' });
  await action('fulfillOrder', { order: order.id });
  assert.match(screen(), /已核销/);
});
