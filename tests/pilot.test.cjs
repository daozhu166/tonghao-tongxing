'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { mkdtemp, rm } = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const core = require('../core/pilot.cjs');
const { makeServer } = require('../server/server.cjs');

const DAY = 86_400_000;
const NOW = Date.parse('2026-12-11T09:00:00+08:00');
const lin = { id: 'demo-lin', role: 'member' };
const zhao = { id: 'demo-zhao', role: 'member' };
const staff = { id: 'operator', role: 'staff' };

function fixture(demo = true) {
  let next = 0;
  const state = core.createState({ demo, now: NOW });
  const action = (actor, name, data, now = NOW) => core.change(state, name, data, actor, {
    now, demo, id: () => 'id' + ++next
  });
  const snapshot = (actor, now = NOW) => core.snapshot(state, actor, now, demo);
  return { action, snapshot };
}

test('60周岁，北京时间边界，人工核龄和群主权限', () => {
  const { action, snapshot } = fixture(false);
  assert.equal(core.ageEligible('1966-12-12', NOW), false);
  assert.equal(core.ageEligible('1966-12-11', NOW), true);
  assert.equal(core.ageEligible('1966-02-29', NOW), false);
  assert.equal(core.ageEligible('1966-12-12', Date.parse('2026-12-11T16:00:00Z')), true);
  assert.throws(() => action(lin, 'register', { name: '林', birthday: '1966-12-12', consent: true }), /年满60/);
  action(lin, 'register', { name: '林阿姨', birthday: '1966-12-11', consent: true, pointsOptIn: true });
  assert.equal(snapshot(lin).member.status, 'pending');
  assert.throws(() => action(lin, 'verifyMember', { member: lin.id, checked: true }), /社区运营/);
  assert.throws(() => action(staff, 'verifyMember', { member: lin.id }), /当面核实/);
  assert.throws(() => action(lin, 'createGroup', {}), /年龄核验/);
  action(staff, 'verifyMember', { member: lin.id, checked: true });
  const group = action(lin, 'createGroup', { name: '合唱班', topic: '音乐', description: '每周一次' });
  const event = { group: group.id, title: '唱歌', location: '报名后微信群内收通知', starts: '2026-12-16T14:00:00+08:00',
    capacity: 2, online: true, estimate: 1500 };
  assert.throws(() => action(lin, 'publishEvent', event), /群主/);
  action(staff, 'approveGroup', { group: group.id });
  assert.equal(action(lin, 'publishEvent', event).estimate, 0);
  assert.equal(snapshot(lin).events[0].location, '报名后查看参加方式');
  action(lin, 'book', { event: snapshot(lin).events[0].id });
  assert.equal(snapshot(lin).events[0].location, event.location);
  assert.equal(JSON.stringify(snapshot(staff)).includes('1966-12-11'), false);
});

test('活动抵扣、签到幂等、退回现金及积分账', () => {
  const { action, snapshot } = fixture();
  const booking = action(lin, 'book', { event: 'demo-event', usePoints: true });
  assert.equal(action(lin, 'book', { event: 'demo-event', usePoints: true }).id, booking.id);
  assert.equal(snapshot(lin).wallet.locked, 100);
  assert.equal(booking.estimate - booking.subsidy, 1200);
  assert.throws(() => action(lin, 'checkIn', { booking: booking.id, confirmed: true }), /社区运营/);
  assert.throws(() => action(zhao, 'cancelBooking', { booking: booking.id }), /其他成员/);
  action(staff, 'recordPaid', { booking: booking.id, confirmed: true });
  action(staff, 'checkIn', { booking: booking.id, confirmed: true });
  action(staff, 'checkIn', { booking: booking.id, confirmed: true });
  assert.equal(snapshot(lin).wallet.available, 280);
  action(staff, 'finishEvent', { event: 'demo-event', actualTotal: 1500, receipt: 'cash-01', hostConfirmed: true });
  assert.deepEqual(snapshot(lin).bookings[0].billing, { actual: 1500, funding: 500, due: 1000, refundDue: 200, extraDue: 0 });
  assert.equal(snapshot(lin).wallet.locked, 0);
  assert.equal(snapshot(staff).staff.budget.spent, 500);
  assert.equal(snapshot(zhao).wallet.available, 30);
  action(staff, 'confirmCashAdjustment', { booking: booking.id, reference: '已退现金' });
  assert.equal(snapshot(lin).bookings[0].cashSettled, true);
  assert.equal(snapshot(lin).bookings[0].cashReference, undefined);
  assert.equal(snapshot(lin).events[0].receipt, undefined);
});

test('2.50元实际成本只扣50分，未到场和取消活动释放额度', () => {
  const { action, snapshot } = fixture();
  const booking = action(lin, 'book', { event: 'demo-event', usePoints: true });
  action(staff, 'checkIn', { booking: booking.id, confirmed: true });
  action(staff, 'finishEvent', { event: 'demo-event', actualTotal: 250, receipt: 'x' });
  assert.equal(snapshot(lin).wallet.available, 330);
  assert.equal(snapshot(lin).bookings[0].billing.funding, 250);
  const other = fixture();
  const pending = other.action(lin, 'book', { event: 'demo-event', usePoints: true });
  other.action(staff, 'recordPaid', { booking: pending.id, confirmed: true });
  other.action(staff, 'cancelEvent', { event: 'demo-event' });
  assert.equal(other.snapshot(lin).wallet.available, 360);
  assert.equal(other.snapshot(lin).bookings[0].billing.refundDue, 1200);
  const noShow = fixture();
  noShow.action(lin, 'book', { event: 'demo-event', usePoints: true });
  noShow.action(staff, 'finishEvent', { event: 'demo-event', actualTotal: 0 });
  assert.equal(noShow.snapshot(lin).wallet.available, 360);
});

test('邀请只算一层，首次到场后进入复核，支持开关和上限', () => {
  const { action, snapshot } = fixture();
  const invitation = action(lin, 'makeInvite', { event: 'demo-event' });
  const zhaoInvite = action(zhao, 'makeInvite', { event: 'demo-event' });
  action(zhao, 'acceptInvite', { code: invitation.id });
  for (let i = 0; i < 4; i++) {
    const friend = { role: 'member', id: 'friend-' + i };
    action(friend, 'register', { name: '同好' + i, birthday: '1960-01-03', consent: true, pointsOptIn: true });
    const referral = action(friend, 'acceptInvite', { code: zhaoInvite.id });
    assert.equal(action(friend, 'acceptInvite', { code: zhaoInvite.id }).id, referral.id);
    assert.throws(() => action(friend, 'acceptInvite', { code: invitation.id }), /已有首到/);
    assert.equal(snapshot(zhao).wallet.available, i * 30);
    const booked = action(friend, 'book', { event: 'demo-event' });
    action(staff, 'checkIn', { booking: booked.id, confirmed: true });
    assert.equal(snapshot(zhao).wallet.pending, 30);
    action(staff, 'reviewReferral', { referral: referral.id, approved: true });
  }
  assert.equal(snapshot(lin).wallet.available, 360);
  assert.equal(snapshot(zhao).wallet.available, 90);
  action(staff, 'saveSettings', { total: 10000, referralRewards: false });
  const booked = action(zhao, 'book', { event: 'demo-event' });
  action(staff, 'checkIn', { booking: booked.id, confirmed: true });
  assert.equal(snapshot(lin).wallet.pending, 0);
});

test('兑换预留、库存和预算、取消、核销与积分年度到期', () => {
  const { action, snapshot } = fixture();
  const reserve = action(lin, 'redeem', { good: 'eggs' });
  assert.equal(snapshot(lin).wallet.available, 240);
  assert.equal(snapshot(staff).staff.budget.locked, 800);
  action(lin, 'cancelOrder', { order: reserve.id });
  assert.equal(snapshot(lin).wallet.available, 360);
  assert.equal(snapshot(lin).goods.find((item) => item.id === 'eggs').stock, 12);
  const another = action(lin, 'redeem', { good: 'eggs' });
  assert.throws(() => action(zhao, 'fulfillOrder', { order: another.id }), /社区运营/);
  action(staff, 'fulfillOrder', { order: another.id });
  assert.throws(() => action(staff, 'fulfillOrder', { order: another.id }), /已处理/);
  assert.equal(snapshot(staff).staff.budget.spent, 800);
  assert.equal(snapshot(lin).wallet.available, 240);
  assert.equal(snapshot(lin, NOW + 366 * DAY).wallet.available, 0);
  action(staff, 'saveSettings', { total: 800, referralRewards: false });
  assert.throws(() => action(lin, 'redeem', { good: 'eggs' }), /补贴额度不足/);
  assert.equal(snapshot(lin).wallet.available, 240);
});

async function start(settings) {
  const server = makeServer(settings);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + server.address().port + '/api/';
  return {
    close: () => new Promise((resolve) => server.close(resolve)),
    async call(route, body, token) {
      const response = await fetch(base + route, {
        method: body ? 'POST' : 'GET',
        headers: { ...(token ? { Authorization: 'Bearer ' + token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) },
        ...(body ? { body: JSON.stringify(body) } : {})
      });
      return { status: response.status, body: await response.json() };
    }
  };
}

test('HTTP 真实模式隔离，7天复核，微信身份与运营权限', async () => {
  let now = NOW;
  const key = 'staff-key-for-isolated-test-00';
  const instance = await start({ demo: false, filename: ':memory:', clock: () => now, appId: 'test-app', appSecret: 'test-secret',
    staffKey: key, resolveWechat: async (code) => 'test-user-' + code });
  try {
    const { call } = instance;
    assert.equal((await call('state')).status, 401);
    assert.equal((await call('session', { method: 'demo', account: 'staff' })).status, 401);
    assert.equal((await call('session', { method: 'staff', key: 'wrong' })).status, 401);
    const ops = (await call('session', { method: 'staff', key })).body.token;
    const users = [];
    for (const code of ['one', 'two']) {
      const token = (await call('session', { method: 'wechat', code })).body.token;
      const registration = await call('action', { action: 'register', data: {
        name: code, birthday: '1965-05-01', consent: true, pointsOptIn: true } }, token);
      assert.equal(registration.status, 200);
      assert.equal(registration.body.result.status, 'pending');
      const verify = { action: 'verifyMember', data: { member: registration.body.result.id, checked: true } };
      assert.equal((await call('action', verify, token)).status, 403);
      assert.equal((await call('action', verify, ops)).status, 200);
      users.push(token);
    }
    const act = async (token, action, data, status = 200) => {
      const response = await call('action', { action, data }, token);
      assert.equal(response.status, status, JSON.stringify(response.body));
      return response.body.result;
    };
    await act(ops, 'saveSettings', { total: 100_000, referralRewards: true });
    const group = await act(users[0], 'createGroup', { name: '同好', topic: '历史', description: '社区历史分享' });
    await act(ops, 'approveGroup', { group: group.id });
    const event = await act(users[0], 'publishEvent', { group: group.id, title: '社区历史', location: '一楼',
      starts: new Date(NOW + DAY).toISOString(), capacity: 20, estimate: 0 });
    const card = await act(users[0], 'makeInvite', { event: event.id });
    const referred = await act(users[1], 'acceptInvite', { code: card.id });
    const booking = await act(users[1], 'book', { event: event.id });
    await act(ops, 'checkIn', { booking: booking.id, confirmed: true }, 400);
    now += DAY;
    await act(ops, 'checkIn', { booking: booking.id, confirmed: true });
    await act(ops, 'reviewReferral', { referral: referred.id, approved: true }, 409);
    now += 7 * DAY;
    await act(ops, 'reviewReferral', { referral: referred.id, approved: true });
    assert.equal((await call('state', null, users[0])).body.wallet.available, 30);
    await call('logout', {}, users[0]);
    assert.equal((await call('state', null, users[0])).status, 401);
  } finally { await instance.close(); }
});

test('并发竞争末份库存只成功一笔，重启仍保存', async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'tonghao-test-'));
  const settings = { demo: true, filename: path.join(directory, 'test.sqlite'), clock: () => NOW };
  let instance = await start(settings);
  try {
    const token = (await instance.call('session', { method: 'demo', account: 'lin' })).body.token;
    const operator = (await instance.call('session', { method: 'demo', account: 'staff' })).body.token;
    await instance.call('action', { action: 'saveGood', data: { good: 'eggs', title: '鸡蛋', points: 120,
      cost: 800, stock: 1, pickup: '工作台', active: true } }, operator);
    const calls = await Promise.all([1, 2].map(() => instance.call('action', { action: 'redeem', data: { good: 'eggs' } }, token)));
    assert.deepEqual(calls.map((entry) => entry.status).sort(), [200, 409]);
    await instance.close();
    instance = await start(settings);
    const snapshot = await instance.call('state', null, token);
    assert.equal(snapshot.body.goods.find((entry) => entry.id === 'eggs').stock, 0);
    assert.equal(snapshot.body.wallet.locked, 120);
    assert.equal(snapshot.body.orders.length, 1);
  } finally {
    await instance.close();
    await rm(directory, { recursive: true, force: true });
  }
});
