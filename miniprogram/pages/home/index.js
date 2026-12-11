const api = require('../../api');
const tabs = [{ id: 'events', name: '找活动' }, { id: 'groups', name: '同好群' },
  { id: 'points', name: '同好积分' }, { id: 'mine', name: '我的报名' }];
const yuan = (value) => '¥' + (value / 100).toFixed(2);
const date = (value) => new Date(value + 8 * 3_600_000).toISOString().slice(5, 16).replace('T', ' ');
const orderStatus = { reserved: '待领取', finished: '已完成', cancelled: '已取消', fulfilled: '已核销' };
const referralStatus = { accepted: '已接受', attended: '已到场', review: '待复核', rejected: '未通过', expired: '已失效', awarded: '已发30分', capped: '达到发放上限' };

Page({
  data: { demo: api.demo, logged: false, tab: 'events', tabs, large: false, busy: false,
    invite: '', inviteDetails: null, card: null, group: '', accepted: '', usePoints: {}, consent: false, optIn: api.demo, online: false },
  onLoad(query) {
    const invite = typeof query.invite === 'string' && /^[a-f0-9]{16}$/.test(query.invite) ? query.invite : '';
    this.setData({ large: wx.getStorageSync('th-large') === true, invite });
    if (invite) api.request('invitation?code=' + encodeURIComponent(invite)).then((entry) =>
      this.setData({ inviteDetails: { ...entry, when: date(entry.starts), fee: entry.estimate ? yuan(entry.estimate) : '免费' } })).catch(() => {});
  },
  onPullDownRefresh() {
    (this.data.logged ? this.snapshot() : Promise.resolve())
      .catch((error) => this.handle(error)).finally(() => wx.stopPullDownRefresh());
  },
  onShareAppMessage(event) {
    const code = event.target?.dataset.code;
    if (code && this.data.card?.code === code) return { title: this.data.card.title, path: '/pages/home/index?invite=' + code };
    return { title: '同好同行 · 一起来参加社区兴趣活动', path: '/pages/home/index' };
  },
  handle(error) {
    if (error.status === 401) this.setData({ logged: false, state: null });
    this.setData({ error: error.message });
    wx.pageScrollTo({ scrollTop: 0, duration: 120 });
  },
  async execute(operation) {
    if (this.data.busy) return;
    this.setData({ busy: true, error: '' });
    try { await operation(); } catch (error) { this.handle(error); }
    finally { this.setData({ busy: false }); }
  },
  signIn(event) {
    this.execute(async () => {
      const choice = event.currentTarget.dataset.account;
      if (choice === 'new' && !this.newAccount) this.newAccount = 'new-' + Date.now().toString(36);
      await api.login(choice === 'new' ? this.newAccount : choice);
      this.setData({ logged: true, tab: 'events' });
      await this.snapshot();
    });
  },
  signOut() {
    api.logout();
    this.setData({ logged: false, state: null, group: '', card: null, accepted: '', usePoints: {}, tab: 'events', birthday: '', consent: false, optIn: api.demo });
  },
  switchTab(event) {
    this.setData({ tab: event.currentTarget.dataset.tab, error: '' });
    wx.pageScrollTo({ scrollTop: 0, duration: 0 });
  },
  largeText() {
    const large = !this.data.large;
    wx.setStorageSync('th-large', large);
    this.setData({ large });
  },
  refresh() { this.execute(() => this.snapshot()); },
  async snapshot() {
    const state = await api.request('state');
    const active = state.bookings.filter((entry) => entry.state === 'booked');
    const events = state.events.filter((entry) => entry.state === 'open' && entry.starts > state.now)
      .sort((first, second) => first.starts - second.starts)
      .map((entry) => ({ ...entry, fee: entry.estimate ? yuan(entry.estimate) : '免费',
        when: date(entry.starts), remaining: entry.capacity - entry.enrolled, booked: active.some((booking) => booking.event === entry.id),
        canUsePoints: entry.subsidy && state.wallet?.available >= 100 && state.member?.pointsOptIn,
        maxSubsidy: yuan(Math.min(entry.estimate, 500)) }));
    const bookings = state.bookings.map((booking) => {
      const activity = state.events.find((entry) => entry.id === booking.event);
      const bill = booking.billing;
      return { ...booking, title: activity.title, location: activity.location, when: date(activity.starts),
        stateLabel: booking.state === 'cancelled' ? '已取消' : booking.checked ? '已签到' : '待签到',
        canCancel: booking.state === 'booked' && !booking.checked && activity.state === 'open' && state.now < activity.starts,
        estimateText: '预计现金 ' + yuan(booking.estimate - booking.subsidy) + '，机构预计补贴 ' + yuan(booking.subsidy),
        billingText: bill ? '实际分摊 ' + yuan(bill.actual) + '，机构补贴 ' + yuan(bill.funding) + '，个人应付 ' + yuan(bill.due) : '',
        cash: bill && (bill.refundDue || bill.extraDue) ? (booking.cashSettled ? '已登记' : '待处理') +
          (bill.refundDue ? '退款 ' + yuan(bill.refundDue) : '补款 ' + yuan(bill.extraDue)) : '' };
    });
    const groups = state.groups.map((entry) => ({ ...entry, isOwner: state.member?.id === entry.owner,
      statusLabel: entry.state === 'pending' ? '待审核' : entry.state === 'rejected' ? '未通过' : '已开放' }));
    const goods = state.goods.map((entry) => ({ ...entry, image: /鸡蛋/.test(entry.title) ? '/assets/eggs.webp' :
      /蔬菜/.test(entry.title) ? '/assets/produce.webp' : '', canRedeem: entry.stock && state.member?.pointsOptIn && state.wallet?.available >= entry.points }));
    const orders = state.orders.map((entry) => ({ ...entry, stateLabel: orderStatus[entry.state] }));
    const history = state.wallet?.history.map((row) => ({ ...row, when: date(row.time), text: row.points > 0 ? '+' + row.points : row.points }));
    const referrals = state.referrals.map((row) => ({ ...row, stateLabel: referralStatus[row.state] }));
    this.setData({ state, events, groups, bookings, goods, orders, history, referrals });
  },
  change(action, data, success) {
    return this.execute(async () => {
      const { result } = await api.request('action', { action, data });
      if (typeof success === 'function') success(result);
      else if (success) wx.showToast({ title: success, icon: 'none' });
      await this.snapshot();
    });
  },
  birthday(event) { this.setData({ birthday: event.detail.value }); },
  consents(event) { this.setData({ consent: event.detail.value.includes('yes') }); },
  pointsConsent(event) { this.setData({ optIn: event.detail.value.includes('yes') }); },
  register(event) {
    this.change('register', { name: event.detail.value.name, birthday: this.data.birthday, consent: this.data.consent, pointsOptIn: this.data.optIn }, '登记已提交');
  },
  groupSave(event) { this.change('createGroup', event.detail.value, '已提交建群申请'); },
  joinGroup(event) { this.change('joinGroup', { group: event.currentTarget.dataset.id }, '已加入'); },
  showPublish(event) {
    const group = event.currentTarget.dataset.id;
    this.setData({ group: group === this.data.group ? '' : group, day: '', time: '', online: false });
  },
  eventDay(event) { this.setData({ day: event.detail.value }); },
  eventTime(event) { this.setData({ time: event.detail.value }); },
  modeChange(event) { this.setData({ online: event.detail.value.includes('yes') }); },
  publish(event) {
    const body = event.detail.value;
    this.change('publishEvent', { group: this.data.group, title: body.title, location: body.location,
      starts: this.data.day + 'T' + this.data.time + ':00+08:00', online: this.data.online,
      capacity: Number(body.capacity), duration: Number(body.duration), estimate: Math.round(Number(body.estimate || 0) * 100) },
    () => { this.setData({ group: '' }); wx.showToast({ title: '活动已发布', icon: 'success' }); });
  },
  usePoints(event) {
    const use = { ...this.data.usePoints, [event.currentTarget.dataset.id]: event.detail.value.includes('yes') };
    this.setData({ usePoints: use });
  },
  book(event) {
    const id = event.currentTarget.dataset.id;
    this.change('book', { event: id, usePoints: this.data.usePoints[id] === true }, '报名已成功');
  },
  cancelBooking(event) {
    const id = event.currentTarget.dataset.id;
    wx.showModal({ title: '取消报名', content: '已预留的积分将解锁。已付款项由社区处理。', success: ({ confirm }) => {
      if (confirm) this.change('cancelBooking', { booking: id }, '报名已取消');
    } });
  },
  makeInvite(event) {
    const id = event.currentTarget.dataset.id;
    const title = this.data.events.find((entry) => entry.id === id).title;
    this.change('makeInvite', { event: id }, (result) => this.setData({ card: { code: result.id, title, event: id } }));
  },
  copyCode(event) { wx.setClipboardData({ data: event.currentTarget.dataset.code }); },
  acceptInvite(event) {
    const code = event.detail?.value?.code || this.data.invite;
    this.change('acceptInvite', { code }, (result) => {
      this.setData({ invite: '', inviteDetails: null, accepted: result.event, tab: 'events' });
      wx.showToast({ title: '已接受，请完成报名', icon: 'none' });
    });
  },
  reserve(event) {
    const id = event.currentTarget.dataset.id;
    const item = this.data.goods.find((entry) => entry.id === id);
    wx.showModal({ title: item.title, content: item.points + '分 · ' + item.pickup, confirmText: '确认兑换', success: ({ confirm }) => {
      if (confirm) this.change('redeem', { good: id }, '已预留兑换');
    } });
  },
  cancelOrder(event) {
    const id = event.currentTarget.dataset.id;
    wx.showModal({ title: '取消兑换', content: '已预留的积分将解锁。', success: ({ confirm }) => {
      if (confirm) this.change('cancelOrder', { order: id }, '已取消兑换');
    } });
  }
});
