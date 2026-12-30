// 京东脚本通用运行器 · Loon 版 v1.0.2（2026-12-30：去掉 done 自动通知，抓参规则高频命中不再刷屏；异常展开打印）
// argument 传上游脚本地址（xiaotaiye88/qx-jd-scripts），拉取后在本机运行；上游更新自动生效
const $prefs = {
  valueForKey: function (k) { const v = $persistentStore.read(k); return v === undefined ? null : v; },
  setValueForKey: function (v, k) { return $persistentStore.write(String(v), k); },
  removeValueForKey: function (k) { return $persistentStore.write(null, k); }
};
const $notify = function (t, s, b) { $notification.post(t, s || '', b || ''); };
// 不再在 done 时自动通知：抓参规则会高频命中（如联通活动域名），脚本自身在凭证变化/任务完成时通知
const __done = function (v) { $done(v); };
const __errStr = function (e) { if (!e) return ''; if (typeof e === 'string') return e; if (e.message) return String(e.message); if (e.error) return __errStr(e.error); try { return JSON.stringify(e); } catch (_) { return String(e); } };
const $task = {
  fetch: function (o) {
    return new Promise(function (resolve, reject) {
      const cb = function (err, resp, data) {
        if (err) return reject(new Error(__fmtErr(err)));
        resolve({ statusCode: resp ? resp.status : 0, headers: resp ? resp.headers : {}, body: data });
      };
      const opt = { url: o.url, headers: o.headers || {}, body: o.body, timeout: 30000, "auto-cookie": false };
      const m = (o.method || 'GET').toUpperCase();
      if (m === 'POST') $httpClient.post(opt, cb);
      else if (m === 'PUT') $httpClient.put(opt, cb);
      else if (m === 'DELETE') $httpClient.delete(opt, cb);
      else $httpClient.get(opt, cb);
    });
  }
};
const __jdUrl = (typeof $argument !== 'undefined' && $argument) ? String($argument) : '';
if (!__jdUrl) { $notification.post('京东脚本', '未配置脚本地址', ''); $done(); }
else {
  $httpClient.get({ url: __jdUrl, timeout: 60000 }, function (err, resp, data) {
    if (err || !data) { $notification.post('京东脚本', '拉取脚本失败', __errStr(err)); $done(); return; }
    try { new Function('$prefs','$notify','$task','$request','$response','$argument','$done', data)($prefs,$notify,$task,typeof $request!=='undefined'?$request:undefined,typeof $response!=='undefined'?$response:undefined,__jdUrl,__done); } catch (e) { console.log('wrapper error: ' + __errStr(e)); $done(); }
  });
}
