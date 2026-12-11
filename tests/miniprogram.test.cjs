'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { makeServer } = require('../server/server.cjs');

function client(base) {
  const root = path.resolve(__dirname, '../miniprogram');
  const modules = new Map();
  let page;
  const context = vm.createContext({
    Page(methods) {
      page = { ...methods, setData(data) { Object.assign(this.data, data); } };
    },
    wx: {
      request(options) {
        fetch(options.url, {
          method: options.method,
          headers: { ...options.header, 'Content-Type': 'application/json' },
          ...(options.data ? { body: JSON.stringify(options.data) } : {})
        }).then(async (response) => options.success({ statusCode: response.status, data: await response.json() }))
          .catch(options.fail);
      },
      getStorageSync() { return false; },
      setStorageSync() {},
      showToast() {},
      pageScrollTo() {},
      showModal({ success }) { success({ confirm: true }); }
    }
  });

  function load(request) {
    const source = path.resolve(request);
    if (source === path.join(root, 'config.js')) return { apiBase: base, demo: true };
    if (modules.has(source)) return modules.get(source).exports;
    const module = { exports: {} };
    modules.set(source, module);
    vm.runInContext('(function(require, module) {' + fs.readFileSync(source, 'utf8') + '\n})', context, { filename: source })(
      (relative) => load(path.resolve(path.dirname(source), relative + '.js')), module);
    return module.exports;
  }
  load(path.join(root, 'pages/home/index.js'));
  page.onLoad({});
  return page;
}

async function settled(page) {
  for (let attempt = 0; attempt < 100 && page.data.busy; attempt++) {
    await new Promise((resolve) => setTimeout(resolve, 4));
  }
  assert.equal(page.data.busy, false);
  assert.ok(!page.data.error, page.data.error);
}

const target = (dataset) => ({ currentTarget: { dataset } });
const value = (value) => ({ detail: { value } });

test('原生页面逻辑经微信 API 替身与运营 HTTP 后台联调', async () => {
  const server = makeServer({ demo: true, filename: ':memory:' });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port;
  const api = async (route, payload, token) => {
    const response = await fetch(base + '/api/' + route, {
      method: payload ? 'POST' : 'GET', headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: 'Bearer ' + token } : {}) },
      ...(payload ? { body: JSON.stringify(payload) } : {})
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  try {
    const staff = (await api('session', { method: 'demo', account: 'staff' })).token;
    const act = (action, data) => api('action', { action, data }, staff);
    const member = client(base);
    member.signIn(target({ account: 'lin' }));
    await settled(member);
    assert.equal(member.data.state.wallet.available, 360);
    member.largeText();
    assert.equal(member.data.large, true);
    member.usePoints({ ...target({ id: 'demo-event' }), ...value(['yes']) });
    member.book(target({ id: 'demo-event' }));
    await settled(member);
    const booking = member.data.bookings[0];
    assert.match(booking.estimateText, /12.00/);
    await act('recordPaid', { booking: booking.id, confirmed: true });
    member.makeInvite(target({ id: 'demo-event' }));
    await settled(member);
    const code = member.data.card.code;
    assert.match(member.onShareAppMessage({ target: { dataset: { code } } }).path, new RegExp(code + '$'));
    const friend = client(base);
    friend.signIn(target({ account: 'new' }));
    await settled(friend);
    friend.birthday(value('1960-05-12'));
    friend.consents(value(['yes']));
    friend.register(value({ name: '测试新成员' }));
    await settled(friend);
    friend.acceptInvite(value({ code }));
    await settled(friend);
    friend.book(target({ id: 'demo-event' }));
    await settled(friend);
    await act('checkIn', { booking: friend.data.bookings[0].id, confirmed: true });
    await act('checkIn', { booking: booking.id, confirmed: true });
    const state = await api('state', null, staff);
    await act('reviewReferral', { referral: state.referrals[0].id, approved: true });
    await act('finishEvent', { event: 'demo-event', actualTotal: 3000, receipt: 'test' });
    await member.snapshot();
    assert.match(member.data.bookings[0].cash, /退款 ¥2.00/);
    assert.equal(member.data.state.wallet.available, 310);
    member.reserve(target({ id: 'eggs' }));
    await settled(member);
    assert.equal(member.data.state.wallet.locked, 120);
    await act('fulfillOrder', { order: member.data.orders[0].id });
    await member.snapshot();
    assert.equal(member.data.orders[0].stateLabel, '已核销');
    assert.equal(member.data.state.wallet.available, 190);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
