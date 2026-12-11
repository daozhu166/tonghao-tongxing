'use strict';

const DAY = 86_400_000;
const RULE = 'pilot-v1';
const POINTS_FOR_SUBSIDY = 100;
const CENTS_PER_POINT = 5;
const MAX_SUBSIDY = POINTS_FOR_SUBSIDY * CENTS_PER_POINT;

class PilotError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.status = status;
  }
}

function requireThat(condition, message, status) {
  if (!condition) throw new PilotError(message, status);
}

function localDate(time) {
  return new Date(time + 8 * 3_600_000).toISOString().slice(0, 10);
}

function ageEligible(birthday, time) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(birthday ?? '')) return false;
  const parsed = Date.parse(birthday + 'T00:00:00Z');
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().slice(0, 10) !== birthday) return false;
  const today = localDate(time);
  const years = Number(today.slice(0, 4)) - Number(birthday.slice(0, 4));
  return years >= 60 && years < 131 && (years > 60 || today.slice(5) >= birthday.slice(5));
}

function cents(value, minimum = 0, maximum = 60_000) {
  requireThat(Number.isSafeInteger(value) && value >= minimum && value <= maximum, '请输入有效金额或数量');
  return value;
}

function field(value, label, max = 60) {
  const clean = typeof value === 'string' ? value.trim() : '';
  requireThat(clean.length > 0 && clean.length <= max, label + '需要填写，最多' + max + '字');
  return clean;
}

function find(items, id, label = '记录') {
  const result = items.find((item) => item.id === id);
  requireThat(result, label + '未找到', 404);
  return result;
}

function emptyState() {
  return {
    members: [], groups: [], events: [], bookings: [], cards: [], referrals: [],
    goods: [], orders: [], ledger: [], holds: [], audit: [], sessions: [],
    budget: { total: 0, spent: 0, locked: 0 }, settings: { referralRewards: false }
  };
}

function createState({ demo = false, now = Date.now() } = {}) {
  const state = emptyState();
  if (!demo) return state;
  state.members.push(
    { id: 'demo-lin', name: '林阿姨', status: 'verified', pointsOptIn: true },
    { id: 'demo-zhao', name: '赵叔叔', status: 'verified', pointsOptIn: true }
  );
  state.groups.push({
    id: 'demo-paper', name: '手作邻里圈', topic: '剪纸', description: '老友带新手，剪一张窗花。',
    state: 'active', owner: 'demo-zhao', members: ['demo-zhao', 'demo-lin']
  });
  state.events.push(
    { id: 'demo-event', group: 'demo-paper', title: '邻里剪纸小聚', location: '社区活动室一楼',
      starts: now + 2 * DAY, duration: 90, capacity: 12, online: false, estimate: 1700, subsidy: true, state: 'open' },
    { id: 'demo-free', group: 'demo-paper', title: '剪纸入门线上见面', location: '群主通知参加方式',
      starts: now + 4 * DAY, duration: 50, capacity: 20, online: true, estimate: 0, subsidy: false, state: 'open' }
  );
  state.goods.push(
    { id: 'eggs', title: '鲜鸡蛋 · 6枚', points: 120, cost: 800, stock: 12, active: true, pickup: '社区服务台，周三与周六 9:00–11:00' },
    { id: 'produce', title: '当季蔬菜 · 1份', points: 240, cost: 1600, stock: 8, active: true, pickup: '社区服务台，周三与周六 9:00–11:00' }
  );
  state.budget.total = 50_000;
  state.settings.referralRewards = true;
  grant(state, 'demo-lin', '社区试用积分', 360, 'demo-opening', now);
  return state;
}

function grant(state, user, label, points, key, time) {
  if (state.ledger.some((record) => record.key === key)) return false;
  const expires = new Date(time);
  const month = expires.getUTCMonth();
  expires.setUTCFullYear(expires.getUTCFullYear() + 1);
  if (expires.getUTCMonth() !== month) expires.setUTCDate(0);
  state.ledger.push({ user, label, key, time, points, remaining: points, expires: expires.getTime(), rule: RULE });
  return true;
}

function balance(state, user, now) {
  const ledger = state.ledger.filter((entry) => entry.user === user);
  const active = state.holds.filter((hold) => hold.user === user && hold.state === 'locked');
  return {
    available: ledger.reduce((sum, entry) => sum + (entry.expires > now ? entry.remaining : 0), 0),
    locked: active.reduce((sum, hold) => sum + hold.points, 0),
    pending: state.referrals.filter((entry) => entry.inviter === user && entry.state === 'review').length * 30,
    history: ledger.map(({ label, key, time, points, expires, remaining }) => ({ label, key, time, points, expires, remaining })).reverse()
  };
}

function budgetAvailable(state) {
  return state.budget.total - state.budget.spent - state.budget.locked;
}

function lock(state, user, id, points, funding, time) {
  requireThat(balance(state, user, time).available >= points, '可用积分不足', 409);
  requireThat(budgetAvailable(state) >= funding, '补贴额度不足，请按普通方式报名或联系服务台', 409);
  const batches = state.ledger.filter((entry) => entry.user === user && entry.expires > time && entry.remaining > 0);
  batches.sort((first, second) => first.expires - second.expires);
  let outstanding = points;
  const pieces = [];
  for (const batch of batches) {
    const amount = Math.min(batch.remaining, outstanding);
    if (!amount) break;
    batch.remaining -= amount;
    outstanding -= amount;
    pieces.push({ key: batch.key, amount });
  }
  state.budget.locked += funding;
  state.holds.push({ id, user, points, funding, pieces, time, state: 'locked' });
}

function closeHold(state, id, spentPoints, spentFunding, label, time) {
  const hold = find(state.holds, id, '积分预留');
  requireThat(hold.state === 'locked', '积分预留已处理', 409);
  let toSpend = spentPoints;
  for (const piece of hold.pieces) {
    const batch = state.ledger.find((entry) => entry.key === piece.key);
    const used = Math.min(toSpend, piece.amount);
    const restored = piece.amount - used;
    toSpend -= used;
    if (restored && batch.expires <= time) {
      state.ledger.push({ user: hold.user, label: '退回临期积分', key: 'restore:' + id + ':' + piece.key,
        time, points: 0, remaining: restored, expires: time + 30 * DAY, rule: RULE });
    } else {
      batch.remaining += restored;
    }
  }
  state.budget.locked -= hold.funding;
  state.budget.spent += spentFunding;
  hold.state = spentPoints ? 'spent' : 'released';
  Object.assign(hold, { closedAt: time, spentPoints, spentFunding });
  if (spentPoints) state.ledger.push({ user: hold.user, label, key: 'spent:' + id, time, points: -spentPoints, rule: RULE });
}

function eligible(member) {
  requireThat(member?.status === 'verified', '请先完成60岁年龄核验', 403);
}

function staff(actor) {
  requireThat(actor?.role === 'staff', '此操作须由社区运营人员完成', 403);
}

function attendeeCount(state, eventId) {
  return state.bookings.filter((booking) => booking.event === eventId && booking.state === 'booked').length;
}

function dueFor(booking, charge, funding) {
  booking.billing = {
    actual: charge, funding, due: charge - funding,
    refundDue: Math.max(0, booking.paid - charge + funding),
    extraDue: Math.max(0, charge - funding - booking.paid)
  };
}

function monthlyGrants(state, user, prefix, now) {
  const month = localDate(now).slice(0, 7);
  return state.ledger.filter((entry) => entry.user === user && entry.key.startsWith(prefix) &&
    localDate(entry.time).startsWith(month)).length;
}

function change(state, action, input, actor, context) {
  const { now, demo, id } = context;
  const member = state.members.find((record) => record.id === actor.id);
  const group = () => find(state.groups, input.group, '同好群');
  const event = () => find(state.events, input.event, '活动');
  const booking = () => find(state.bookings, input.booking, '报名');
  let data;
  switch (action) {
    case 'register': {
      requireThat(actor.role === 'member' && !member, '此身份已登记', 409);
      requireThat(input.consent === true, '请确认登记说明');
      requireThat(ageEligible(input.birthday, now), '请填写有效出生日期。社区仅向年满60周岁的朋友开放');
      data = { id: actor.id, name: field(input.name, '怎么称呼您', 20), status: demo ? 'verified' : 'pending',
        pointsOptIn: input.pointsOptIn === true, consentAt: now };
      state.members.push(data);
      break;
    }
    case 'verifyMember': {
      staff(actor);
      const target = find(state.members, input.member, '成员');
      requireThat(target.status === 'pending', '此登记已处理', 409);
      requireThat(input.checked === true, '请确认已当面核实申请人年满60周岁');
      target.status = 'verified';
      target.verifiedAt = now;
      target.verifiedBy = actor.id;
      data = target;
      break;
    }
    case 'createGroup': {
      eligible(member);
      data = { id: id(), name: field(input.name, '群名', 26), topic: field(input.topic, '兴趣', 20),
        description: field(input.description, '简介', 140), owner: actor.id, members: [actor.id], state: 'pending' };
      state.groups.push(data);
      break;
    }
    case 'approveGroup': {
      staff(actor);
      data = group();
      requireThat(data.state === 'pending', '此群已处理', 409);
      data.state = input.approved === false ? 'rejected' : 'active';
      break;
    }
    case 'joinGroup': {
      eligible(member);
      data = group();
      requireThat(data.state === 'active', '该同好群暂未开放', 409);
      if (!data.members.includes(actor.id)) data.members.push(actor.id);
      break;
    }
    case 'publishEvent': {
      eligible(member);
      const target = group();
      requireThat(target.owner === actor.id && target.state === 'active', '请使用已通过审核的群主账号', 403);
      const starts = Date.parse(input.starts);
      requireThat(Number.isFinite(starts) && starts > now, '活动时间需要晚于当前时间');
      const online = input.online === true;
      const estimate = online ? 0 : cents(input.estimate);
      data = { id: id(), group: target.id, title: field(input.title, '活动名称', 34),
        location: field(input.location, '集合地点或线上参加方式', 80), starts,
        duration: cents(input.duration ?? 90, 15, 480), capacity: cents(input.capacity, 1, 100),
        online, estimate, subsidy: false, state: 'open' };
      state.events.push(data);
      break;
    }
    case 'enableSubsidy': {
      staff(actor);
      data = event();
      requireThat(data.state === 'open' && !data.online && data.estimate > 0, '此活动暂不可设置抵扣');
      data.subsidy = input.enabled === true;
      break;
    }
    case 'book': {
      eligible(member);
      const target = event();
      requireThat(target.state === 'open' && now < target.starts, '此活动已截止报名', 409);
      const existing = state.bookings.find((entry) => entry.event === target.id && entry.user === actor.id && entry.state === 'booked');
      if (existing) return existing;
      requireThat(attendeeCount(state, target.id) < target.capacity, '此活动名额已满', 409);
      const use = input.usePoints === true;
      if (use) requireThat(member.pointsOptIn && target.subsidy && target.estimate > 0, '该报名暂不可用积分抵扣', 409);
      const subsidy = use ? Math.min(MAX_SUBSIDY, target.estimate) : 0;
      data = { id: id(), event: target.id, user: actor.id, state: 'booked', paid: 0, cashSettled: false,
        estimate: target.estimate, subsidy, created: now };
      if (use) lock(state, actor.id, data.id, POINTS_FOR_SUBSIDY, subsidy, now);
      state.bookings.push(data);
      break;
    }
    case 'cancelBooking': {
      data = booking();
      requireThat(actor.role === 'staff' || data.user === actor.id, '这条报名属于其他成员', 403);
      const target = find(state.events, data.event, '活动');
      requireThat(data.state === 'booked' && !data.checked && target.state === 'open' && now < target.starts, '报名已截止或已经签到，请联系社区');
      cancelBooking(state, data, now);
      break;
    }
    case 'recordPaid': {
      staff(actor);
      data = booking();
      const target = find(state.events, data.event, '活动');
      requireThat(data.state === 'booked' && target.state === 'open' && !target.online, '此报名无法登记收款');
      requireThat(input.confirmed === true, '请确认已经收到活动分担款');
      data.paid = data.estimate - data.subsidy;
      break;
    }
    case 'checkIn': {
      staff(actor);
      data = booking();
      if (data.checked) return data;
      const target = find(state.events, data.event, '活动');
      requireThat(target.state === 'open' && data.state === 'booked', '此报名不能签到');
      requireThat(demo || (now >= target.starts - 2 * 3_600_000 && now <= target.starts + (target.duration + 120) * 60_000), '请在活动签到时段办理');
      requireThat(input.confirmed === true, '请确认成员本人已实际参加');
      const first = !state.bookings.some((entry) => entry.user === data.user && entry.checked);
      data.checked = now;
      const attendee = find(state.members, data.user, '成员');
      if (attendee.pointsOptIn && first) grant(state, data.user, '首次有效参加', 20, 'first:' + data.user, now);
      if (attendee.pointsOptIn && !first && monthlyGrants(state, data.user, 'repeat:', now) < 3) {
        grant(state, data.user, '有效参加', 10, 'repeat:' + data.id, now);
      }
      if (first) reviewOnFirstVisit(state, data.user, now);
      break;
    }
    case 'cancelEvent': {
      staff(actor);
      data = event();
      requireThat(data.state === 'open', '活动已处理', 409);
      const entries = state.bookings.filter((entry) => entry.event === data.id && entry.state === 'booked');
      requireThat(entries.every((entry) => !entry.checked), '已有到场记录，请完成结算');
      entries.forEach((entry) => cancelBooking(state, entry, now));
      data.state = 'cancelled';
      break;
    }
    case 'finishEvent': {
      staff(actor);
      data = event();
      requireThat(data.state === 'open', '活动已结算', 409);
      requireThat(demo || now >= data.starts + data.duration * 60_000, '请在活动结束后结算');
      const entries = state.bookings.filter((entry) => entry.event === data.id && entry.state === 'booked');
      const present = entries.filter((entry) => entry.checked).length;
      const actual = data.online ? 0 : cents(input.actualTotal, 0, data.estimate * present);
      const receipt = actual > 0 ? field(input.receipt, '实际成本凭证编号', 60) : '';
      let presentIndex = 0;
      for (const entry of entries) {
        const charge = entry.checked ? Math.floor(actual / present) + (presentIndex++ < actual % present ? 1 : 0) : 0;
        const funding = Math.min(charge, entry.subsidy);
        if (entry.subsidy) closeHold(state, entry.id, Math.ceil(funding / CENTS_PER_POINT), funding, '活动补贴', now);
        dueFor(entry, charge, funding);
      }
      data.state = 'finished';
      data.actualTotal = actual;
      data.receipt = receipt;
      const owner = find(state.members, find(state.groups, data.group, '同好群').owner, '群主');
      if (present && input.hostConfirmed === true && owner.pointsOptIn && monthlyGrants(state, owner.id, 'host:', now) < 2) {
        grant(state, owner.id, '主持活动', 30, 'host:' + data.id, now);
      }
      break;
    }
    case 'confirmCashAdjustment': {
      staff(actor);
      data = booking();
      requireThat(data.billing && !data.cashSettled && (data.billing.refundDue || data.billing.extraDue), '没有待处理的收退款');
      data.cashReference = field(input.reference, '线下收退款凭证', 60);
      data.cashSettled = true;
      break;
    }
    case 'makeInvite': {
      eligible(member);
      const target = event();
      requireThat(target.state === 'open' && target.starts > now, '该活动已停止接受邀请');
      const existing = state.cards.find((entry) => entry.event === target.id && entry.inviter === actor.id && entry.expires > now);
      if (existing) return existing;
      data = { id: id(), event: target.id, inviter: actor.id, expires: Math.min(target.starts, now + 30 * DAY) };
      state.cards.push(data);
      break;
    }
    case 'acceptInvite': {
      eligible(member);
      const card = find(state.cards, field(input.code, '邀请码').toLowerCase(), '邀请');
      const target = find(state.events, card.event, '活动');
      requireThat(now < card.expires && target.state === 'open', '该活动邀请已失效', 409);
      requireThat(card.inviter !== actor.id, '您不能领取自己的邀请');
      const previous = state.referrals.find((entry) => entry.user === actor.id);
      if (previous?.card === card.id) return previous;
      requireThat(!previous && !state.bookings.some((entry) => entry.user === actor.id && entry.checked), '已有首到记录或邀请归属', 409);
      const inviter = find(state.members, card.inviter, '邀请人');
      data = { id: id(), card: card.id, event: target.id, user: actor.id, inviter: inviter.id,
        expires: now + 30 * DAY, state: 'accepted', rewardEnabled: state.settings.referralRewards && inviter.pointsOptIn };
      state.referrals.push(data);
      break;
    }
    case 'reviewReferral': {
      staff(actor);
      data = find(state.referrals, input.referral, '邀请记录');
      requireThat(data.state === 'review' && (demo || now >= data.reviewAt), '请在首到7天后复核待处理邀请', 409);
      if (input.approved !== true) {
        data.reviewNote = field(input.reason, '拒绝原因', 120);
        data.state = 'rejected';
      } else {
        requireThat(state.settings.referralRewards, '直邀发分已暂停');
        const inviter = find(state.members, data.inviter, '邀请人');
        const room = monthlyGrants(state, inviter.id, 'invite:', now) < 3;
        data.state = room && inviter.pointsOptIn ? 'awarded' : 'capped';
        if (data.state === 'awarded') grant(state, inviter.id, '好友首次到场', 30, 'invite:' + data.id, now);
      }
      break;
    }
    case 'redeem': {
      eligible(member);
      requireThat(member.pointsOptIn, '登记时需要选择参加同好积分');
      const item = find(state.goods, input.good, '权益');
      requireThat(item.active && item.stock > 0, '本批次暂无库存', 409);
      data = { id: id(), user: actor.id, good: item.id, label: item.title, pickup: item.pickup,
        points: item.points, cost: item.cost, state: 'reserved', created: now };
      lock(state, actor.id, data.id, item.points, item.cost, now);
      item.stock--;
      state.orders.push(data);
      break;
    }
    case 'cancelOrder':
    case 'fulfillOrder': {
      if (action === 'fulfillOrder') staff(actor);
      const code = typeof input.order === 'string' ? input.order.trim().toLowerCase() : input.order;
      data = find(state.orders, code, '兑换');
      requireThat(actor.role === 'staff' || data.user === actor.id, '此兑换属于其他成员', 403);
      requireThat(data.state === 'reserved', '此兑换已处理', 409);
      const used = action === 'fulfillOrder';
      closeHold(state, data.id, used ? data.points : 0, used ? data.cost : 0, '核销 · ' + data.label, now);
      if (!used) find(state.goods, data.good).stock++;
      data.state = used ? 'fulfilled' : 'cancelled';
      break;
    }
    case 'saveGood': {
      staff(actor);
      data = input.good ? find(state.goods, input.good, '权益') : { id: id() };
      Object.assign(data, { title: field(input.title, '权益名称', 35), points: cents(input.points, 1, 100_000),
        cost: cents(input.cost, 0, 100_000), stock: cents(input.stock, 0, 100_000),
        pickup: field(input.pickup, '领取地点和时间', 90), active: input.active === true });
      if (!input.good) state.goods.push(data);
      break;
    }
    case 'saveSettings': {
      staff(actor);
      state.budget.total = cents(input.total, state.budget.spent + state.budget.locked, 100_000_000);
      state.settings.referralRewards = input.referralRewards === true;
      data = { ...state.settings, ...state.budget };
      break;
    }
    default: throw new PilotError('操作不存在', 404);
  }
  state.audit.push({ actor: actor.id, action, id: data?.id ?? null, at: now });
  return data;
}

function cancelBooking(state, booking, now) {
  if (booking.subsidy) closeHold(state, booking.id, 0, 0, '取消报名', now);
  booking.state = 'cancelled';
  dueFor(booking, 0, 0);
}

function reviewOnFirstVisit(state, user, now) {
  const entry = state.referrals.find((record) => record.user === user && record.state === 'accepted');
  if (!entry) return;
  entry.state = now > entry.expires ? 'expired' : 'attended';
  if (entry.state === 'attended' && entry.rewardEnabled && state.settings.referralRewards) {
    entry.state = 'review';
    entry.reviewAt = now + 7 * DAY;
  }
}

function snapshot(state, actor, now, demo) {
  const member = state.members.find((record) => record.id === actor?.id);
  const operator = actor?.role === 'staff';
  const verified = member?.status === 'verified';
  return {
    demo, now, member: member ? { id: member.id, name: member.name, status: member.status, pointsOptIn: member.pointsOptIn } : null,
    groups: state.groups.filter((group) => operator || (verified && (group.state === 'active' || group.owner === actor.id)))
      .map(({ members, ...group }) => ({ ...group, size: members.length, joined: members.includes(actor?.id) })),
    events: state.events.filter(() => operator || verified).map(({ receipt, ...event }) => ({
      ...event, location: operator || !event.online ||
        state.bookings.some((entry) => entry.event === event.id && entry.user === actor?.id && entry.state === 'booked')
        ? event.location : '报名后查看参加方式',
      enrolled: attendeeCount(state, event.id), ...(operator && receipt ? { receipt } : {})
    })),
    bookings: state.bookings.filter((entry) => operator || entry.user === actor?.id)
      .map(({ cashReference, ...booking }) => operator && cashReference ? { ...booking, cashReference } : booking),
    goods: state.goods.filter((entry) => operator || (verified && entry.active))
      .map(({ cost, ...item }) => operator ? { ...item, cost } : item),
    orders: state.orders.filter((entry) => operator || entry.user === actor?.id)
      .map(({ cost, ...order }) => operator ? { ...order, cost } : order),
    cards: state.cards.filter((entry) => entry.inviter === actor?.id),
    referrals: state.referrals.filter((entry) => operator || entry.inviter === actor?.id)
      .map(({ user, inviter, ...entry }) => operator ? { ...entry, user, inviter } : entry),
    wallet: verified ? balance(state, actor.id, now) : null,
    staff: operator ? {
      members: state.members.map(({ id, name, status, pointsOptIn }) => ({ id, name, status, pointsOptIn })),
      settings: state.settings, budget: state.budget, audit: state.audit.slice(-80).reverse()
    } : null
  };
}

function invitation(state, code, now) {
  const card = find(state.cards, code, '邀请');
  const event = find(state.events, card.event, '活动');
  requireThat(now < card.expires && event.state === 'open', '该活动邀请已失效', 409);
  return { id: event.id, title: event.title, location: event.online ? '线上活动' : event.location,
    starts: event.starts, estimate: event.estimate };
}

module.exports = { createState, change, snapshot, invitation, ageEligible, PilotError };
