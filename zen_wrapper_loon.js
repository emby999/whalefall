// ZenmoFeiShi 脚本通用运行器 · Loon 版 v1.0.2
// argument 传鲸落托管脚本地址（emby999/whalefall），拉取后在本机运行
// v1.0.2: 重写(请求/响应)上下文不再自动弹“抓参完成”(净化脚本每请求都弹)；
//         二进制 body 适配: Loon binary-body-mode 的 Uint8Array body 转 QX 的 bodyBytes，
//         $done({bodyBytes}) 转回 Loon 的 body；异常格式化避免 [object Object]；
//         兼容层用局部变量传参，不声明 $prefs/$notify/$task 遮蔽原生全局。
function __fmtErr(e) {
  if (!e) return 'unknown error';
  if (typeof e === 'string') return e;
  if (e.message) return String(e.message);
  try { var j = JSON.stringify(e); if (j && j !== '{}') return j; } catch (_) {}
  var parts = [];
  ['error','code','status','statusCode','description','reason'].forEach(function (k) { if (e[k] !== undefined) parts.push(k + '=' + e[k]); });
  return parts.length ? parts.join(' ') : 'unknown error';
}
var __prefs = {
  valueForKey: function (k) { var v = $persistentStore.read(k); return v === undefined ? null : v; },
  setValueForKey: function (v, k) { return $persistentStore.write(String(v), k); },
  removeValueForKey: function (k) { return $persistentStore.write(null, k); }
};
var __notified = false;
var __notify = function (t, s, b) { __notified = true; $notification.post(t, s || '', b || ''); };
var __task = {
  fetch: function (o) {
    return new Promise(function (resolve, reject) {
      var cb = function (err, resp, data) {
        if (err) return reject(new Error(__fmtErr(err)));
        resolve({ statusCode: resp ? resp.status : 0, headers: resp ? resp.headers : {}, body: data });
      };
      var opt = { url: o.url, headers: o.headers || {}, body: o.body, timeout: 30000, "auto-cookie": false };
      var m = (o.method || 'GET').toUpperCase();
      if (m === 'POST') $httpClient.post(opt, cb);
      else if (m === 'PUT') $httpClient.put(opt, cb);
      else if (m === 'DELETE') $httpClient.delete(opt, cb);
      else $httpClient.get(opt, cb);
    });
  }
};
function __norm(obj) {
  if (!obj || typeof obj !== 'object') return obj;
  var o = {}, k;
  for (k in obj) o[k] = obj[k];
  var b = obj.body;
  if (b instanceof Uint8Array) o.bodyBytes = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  else if (b instanceof ArrayBuffer) o.bodyBytes = b;
  else if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView && ArrayBuffer.isView(b)) o.bodyBytes = b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
  return o;
}
var __req = (typeof $request !== 'undefined' && $request) ? __norm($request) : undefined;
var __resp = (typeof $response !== 'undefined' && $response) ? __norm($response) : undefined;
var __origBody = __resp ? __resp.body : (__req ? __req.body : undefined);
var __finished = false;
var __done = function (v) {
  if (__finished) return;
  __finished = true;
  var out = v || {};
  if (out.bodyBytes) {
    var bytes = out.bodyBytes instanceof Uint8Array ? out.bodyBytes : new Uint8Array(out.bodyBytes);
    var copy = {}, k;
    for (k in out) if (k !== 'bodyBytes') copy[k] = out[k];
    copy.body = (typeof __origBody === 'string') ? new TextDecoder('utf-8').decode(bytes) : bytes;
    out = copy;
  }
  if (!__notified && !__req && !__resp) $notification.post('运行完成', '任务已执行', '');
  $done(out);
};
var __url = (typeof $argument !== 'undefined' && $argument) ? String($argument) : '';
if (!__url) { console.log('[zen_wrapper] 未配置脚本地址'); __done({}); }
else {
  $httpClient.get({ url: __url, timeout: 60000 }, function (err, resp, data) {
    if (err || !data) {
      console.log('[zen_wrapper] 拉取脚本失败: ' + __fmtErr(err));
      if (!__req && !__resp) $notification.post('Zen脚本', '拉取脚本失败', __fmtErr(err));
      __done({});
      return;
    }
    try {
      new Function('$prefs', '$notify', '$task', '$request', '$response', '$argument', '$done', data)(__prefs, __notify, __task, __req, __resp, __url, __done);
    } catch (e) {
      console.log('[zen_wrapper] wrapper error: ' + __fmtErr(e));
      __done({});
    }
  });
}
