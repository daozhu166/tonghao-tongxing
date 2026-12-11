const config = require('./config');
let token = '';

function request(path, data) {
  return new Promise((resolve, reject) => wx.request({
    url: config.apiBase + '/api/' + path,
    method: data ? 'POST' : 'GET',
    data,
    header: token ? { Authorization: 'Bearer ' + token } : {},
    success(result) {
      if (result.statusCode >= 200 && result.statusCode < 300) resolve(result.data);
      else {
        const error = new Error(result.data?.error || '暂时无法操作，请稍后重试');
        error.status = result.statusCode;
        reject(error);
      }
    },
    fail() { reject(new Error('无法连接社区服务。请检查网络或联系社区服务台。')); }
  }));
}

async function login(account) {
  let input = { method: 'demo', account };
  if (!config.demo) {
    const code = await new Promise((resolve, reject) => wx.login({
      success: (result) => result.code ? resolve(result.code) : reject(new Error('微信登录暂不可用')),
      fail: () => reject(new Error('微信登录失败，请重新进入'))
    }));
    input = { method: 'wechat', code };
  }
  const session = await request('session', input);
  token = session.token;
}

function logout() {
  request('logout', {}).catch(() => {});
  token = '';
}

module.exports = { demo: config.demo, request, login, logout };
