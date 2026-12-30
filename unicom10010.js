/**
 * 中国联通(10010) 每日签到 + 月签礼 + 签到任务 + 通通乡村 —— Quantumult X 双模式脚本
 * 版本: v1.1.3（2026-12-30：权益超市ecs_token认证/沃云token提取/阅读失效隐藏，参考 aliezencore/qingLongScripts china-unicom）
 *
 * 用法见同目录 unicom10010.README.md / unicom10010.conf
 *
 * 双模式（自动识别，无需手动切换）：
 *   1) rewrite 钩子：打开联通 App 首页 / 签到页时自动捕获 Cookie（含 ecs_token）及 onLine.htm 自动续期参数
 *   2) cron 定时任务：自动刷新 Cookie -> 每日签到 -> 月签礼 -> 签到浏览任务 -> 通通乡村（SSO登录/签到/垃圾分类/互动任务/收球/充能收获）
 *
 * 定时执行无静默跳过门禁：每次定时触发或手动运行都会完整执行、打印 [unicom10010] 日志并发送 $notify 通知。
 */

const CONF = {
  h5Ua:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
    '(KHTML, like Gecko) Mobile/15E148 unicom{version:iphone_c@13.0200}',
  appUa:
    'ChinaUnicom4.x/13.2 (com.chinaunicom.mobilebusiness; build:26; iOS 17.0.0) ' +
    'Alamofire/4.7.3 unicom{version:iphone_c@13.0200}',
  signinReferer: 'https://img.client.10010.com/SigininApp/index.html?cdncachetime=2994640&channel=',
  ttReferer: 'https://epay.10010.com/cu-ca-game-web/index.html',
  defaultOnlineUrl: 'https://loginxx.10010.com/mobileService/onLine.htm',
  doTasks: true,      // 签到页每日浏览/逛逛任务 (BoxJS 键 unicom10010_do_tasks)
  doTtVillage: true,  // 通通乡村活动 (BoxJS 键 unicom10010_do_ttvillage)
  ttCharge: true,     // 通通乡村自动充能/收获 (BoxJS 键 unicom10010_tt_charge)
  ttChannel: '225',
  maxChargePerRun: 6,
  delayScale: 1,      // 账号间停顿缩放系数 (测试时设为 0)
};

const K = {
  accounts: 'unicom10010_accounts',
  cookie: 'unicom10010_cookie',
  onlineUrl: 'unicom10010_online_url',
  onlineBody: 'unicom10010_online_body',
  appUa: 'unicom10010_app_ua',
  imei: 'unicom10010_imei',
  doTasks: 'unicom10010_do_tasks',
  doTtVillage: 'unicom10010_do_ttvillage',
  ttCharge: 'unicom10010_tt_charge',
};

// ========================= 存储工具 =========================
function pget(key) {
  try {
    if (typeof $prefs.valueForKey === 'function') return $prefs.valueForKey(key);
    if (typeof $prefs.getValueForKey === 'function') return $prefs.getValueForKey(key);
  } catch (e) {}
  return null;
}
function pset(key, val) { try { $prefs.setValueForKey(String(val), key); } catch (e) {} }
function pbool(key, fallback) {
  const v = pget(key);
  if (v === null || v === undefined || v === '') return fallback;
  const s = String(v).trim().toLowerCase();
  return s === 'true' || s === '1';
}

function errStr(e) {
  if (!e) return '未知错误';
  if (typeof e === 'string') return e;
  if (e.message) return String(e.message);
  if (e.error) return typeof e.error === 'string' ? e.error : errStr(e.error);
  try { return JSON.stringify(e); } catch (_) { return String(e); }
}

function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function sameDayMs(tsA, tsB) {
  const a = new Date(Number(tsA) || 0);
  const b = new Date(Number(tsB) || 0);
  return a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
}

const sleep = ms => new Promise(res => setTimeout(res, ms));
let __done=false; function doneOnce(v){ if(__done) return; __done=true; try{$done(v);}catch(e){} }
const DEADLINE=Date.now()+150000; function timeLeft(){return DEADLINE-Date.now();}

async function humanDelay(minMs, maxMs) {
  const scale = Number(CONF.delayScale);
  if (!Number.isFinite(scale) || scale <= 0) return;
  const ms = Math.round((minMs + Math.random() * Math.max(0, maxMs - minMs)) * scale);
  if (ms > 0) await sleep(ms);
}

function splitMultiCookie(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/[\r\n@]+/)
    .map(s => s.trim())
    .filter(s => s && s.includes('='));
}

// ========================= Cookie / Header 工具 =========================
function getHeader(headers, name) {
  const target = name.toLowerCase();
  for (const k of Object.keys(headers || {})) {
    if (k.toLowerCase() === target) return headers[k];
  }
  return '';
}

function parseCookieStr(str) {
  const map = {};
  if (!str) return map;
  for (const part of String(str).split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (name) map[name] = val;
  }
  return map;
}

function serializeCookieMap(map) {
  return Object.keys(map).map(k => k + '=' + map[k]).join('; ');
}

function splitSetCookieHeader(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw;
  // Split combined Set-Cookie header without breaking Expires=Wed, 09 Dec 2026 ...
  return String(raw).split(/,\s*(?=[^;\s=]+=[^;]*)/);
}

function mergeCookies(baseStr, setCookieHeaders) {
  const map = parseCookieStr(baseStr);
  const items = splitSetCookieHeader(setCookieHeaders);
  for (const item of items) {
    const first = String(item).split(';')[0];
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    if (!name || val === 'deleted') continue;
    map[name] = val;
  }
  return serializeCookieMap(map);
}

function extractCookieVal(cookieStr, name) {
  const map = parseCookieStr(cookieStr);
  return map[name] || '';
}

function maskMobile(val) {
  const s = String(val || '');
  if (/^1\d{10}$/.test(s)) return s.slice(0, 3) + '****' + s.slice(7);
  return s || '未知账号';
}

function extractAccountId(cookieStr) {
  return (
    extractCookieVal(cookieStr, 'c_mobile') ||
    extractCookieVal(cookieStr, 'u_account') ||
    extractCookieVal(cookieStr, 'c_id') ||
    ''
  );
}

function makeAccountDefaults(raw) {
  const a = raw && typeof raw === 'object' ? Object.assign({}, raw) : {};
  a.cookie = String(a.cookie || '').trim();
  const inferredId = extractAccountId(a.cookie);
  a.id = String(a.id || inferredId || 'default').trim();
  a.name = String(a.name || (a.id && a.id !== 'default' ? maskMobile(a.id) : '默认账号')).trim();
  a.onlineUrl = String(a.onlineUrl || '').trim();
  a.onlineBody = String(a.onlineBody || '').trim();
  a.appUa = String(a.appUa || '').trim();
  a.imei = String(a.imei || '').trim();
  a.updatedAt = Number(a.updatedAt || 0) || 0;
  return a;
}

function dedupeAccounts(list) {
  const out = [];
  for (const item of list || []) {
    const a = makeAccountDefaults(item);
    if (!a.cookie && !a.onlineBody) continue;
    const match = out.find(x =>
      (a.id && a.id !== 'default' && x.id === a.id) ||
      (a.id === 'default' && x.id === 'default')
    );
    if (match) {
      if (a.cookie) match.cookie = mergeCookies(match.cookie, a.cookie.split(';'));
      for (const f of ['onlineUrl', 'onlineBody', 'appUa', 'imei']) {
        if (a[f] && (!match[f] || a.updatedAt >= match.updatedAt)) match[f] = a[f];
      }
      if (a.updatedAt > match.updatedAt) match.updatedAt = a.updatedAt;
      const realId = extractAccountId(match.cookie);
      if (realId) {
        match.id = realId;
        match.name = maskMobile(realId);
      }
    } else {
      out.push(a);
    }
  }
  return out;
}

function loadAccounts() {
  let list = [];
  const rawArr = (pget(K.accounts) || '').trim();
  if (rawArr) {
    try {
      const parsed = JSON.parse(rawArr);
      if (Array.isArray(parsed)) list = parsed.map(makeAccountDefaults);
    } catch (e) {}
  }

  const cookies = splitMultiCookie(pget(K.cookie));
  const legacyOnlineUrl = (pget(K.onlineUrl) || '').trim();
  const legacyOnlineBody = (pget(K.onlineBody) || '').trim();
  const legacyAppUa = (pget(K.appUa) || '').trim();
  const legacyImei = (pget(K.imei) || '').trim();

  for (let i = 0; i < cookies.length; i++) {
    const ck = cookies[i];
    const id = extractAccountId(ck) || 'default';
    const existing = list.find(a =>
      (id !== 'default' && a.id === id) ||
      (cookies.length === 1 && a.id === 'default') ||
      (id === 'default' && a.cookie === ck)
    );
    if (existing) {
      existing.cookie = mergeCookies(existing.cookie, ck.split(';'));
      if (id !== 'default') {
        existing.id = id;
        existing.name = maskMobile(id);
      }
      if (cookies.length === 1) {
        if (!existing.onlineUrl && legacyOnlineUrl) existing.onlineUrl = legacyOnlineUrl;
        if (!existing.onlineBody && legacyOnlineBody) existing.onlineBody = legacyOnlineBody;
        if (!existing.appUa && legacyAppUa) existing.appUa = legacyAppUa;
        if (!existing.imei && legacyImei) existing.imei = legacyImei;
      }
    } else {
      list.push(makeAccountDefaults({
        id,
        name: id !== 'default' ? maskMobile(id) : '默认账号',
        cookie: ck,
        onlineUrl: cookies.length === 1 ? legacyOnlineUrl : '',
        onlineBody: cookies.length === 1 ? legacyOnlineBody : '',
        appUa: cookies.length === 1 ? legacyAppUa : '',
        imei: cookies.length === 1 ? legacyImei : '',
      }));
    }
  }

  if (!cookies.length && legacyOnlineBody) {
    const existing = list.find(a => a.onlineBody === legacyOnlineBody || a.id === 'default');
    if (existing) {
      if (!existing.onlineBody) existing.onlineBody = legacyOnlineBody;
      if (!existing.onlineUrl && legacyOnlineUrl) existing.onlineUrl = legacyOnlineUrl;
      if (!existing.appUa && legacyAppUa) existing.appUa = legacyAppUa;
      if (!existing.imei && legacyImei) existing.imei = legacyImei;
    } else {
      list.push(makeAccountDefaults({
        id: 'default',
        name: '待刷新账号',
        cookie: '',
        onlineUrl: legacyOnlineUrl,
        onlineBody: legacyOnlineBody,
        appUa: legacyAppUa,
        imei: legacyImei,
      }));
    }
  }

  return dedupeAccounts(list);
}

function saveAccounts(accounts) {
  const cleaned = dedupeAccounts(accounts);
  pset(K.accounts, JSON.stringify(cleaned));
  if (cleaned.length === 1) {
    const a = cleaned[0];
    if (a.cookie) pset(K.cookie, a.cookie);
    if (a.onlineUrl) pset(K.onlineUrl, a.onlineUrl);
    if (a.onlineBody) pset(K.onlineBody, a.onlineBody);
    if (a.appUa) pset(K.appUa, a.appUa);
    if (a.imei) pset(K.imei, a.imei);
  }
  return cleaned;
}

function upsertAccount(patch) {
  const accounts = loadAccounts();
  const patchId = patch.id || extractAccountId(patch.cookie || '') || '';
  const patchToken = extractCookieVal(patch.cookie || '', 'ecs_token');
  let target = null;

  if (patchId) {
    target = accounts.find(a => a.id === patchId);
  }
  if (!target && patchToken) {
    target = accounts.find(a => extractCookieVal(a.cookie, 'ecs_token') === patchToken);
  }
  if (!target && !patchId) {
    target = accounts.find(a => a.id === 'default') || (accounts.length === 1 ? accounts[0] : null);
  }

  const isNew = !target;
  const prevToken = target ? extractCookieVal(target.cookie, 'ecs_token') : '';
  const prevOnline = target ? target.onlineBody : '';

  if (!target) {
    target = makeAccountDefaults({ id: patchId || 'default' });
    accounts.push(target);
  }

  if (patch.cookie) {
    target.cookie = mergeCookies(target.cookie, patch.cookie.split(';'));
  }
  if (patchId && (target.id === 'default' || target.id === patchId)) {
    target.id = patchId;
    target.name = maskMobile(patchId);
  } else {
    const ckId = extractAccountId(target.cookie);
    if (ckId) {
      target.id = ckId;
      target.name = maskMobile(ckId);
    }
  }
  if (patch.onlineUrl) target.onlineUrl = patch.onlineUrl;
  if (patch.onlineBody) target.onlineBody = patch.onlineBody;
  if (patch.appUa) target.appUa = patch.appUa;
  if (patch.imei) target.imei = patch.imei;
  target.updatedAt = Date.now();

  const saved = saveAccounts(accounts);
  const finalAcct = saved.find(a => a.id === target.id) || target;
  const nextToken = extractCookieVal(finalAcct.cookie, 'ecs_token');
  const nextOnline = finalAcct.onlineBody;

  const tmNew = (nextOnline.match(/(?:^|&)token_online=([^&]+)/) || [])[1] || '';
  const tmOld = (prevOnline.match(/(?:^|&)token_online=([^&]+)/) || [])[1] || '';

  return {
    account: finalAcct,
    isNew,
    tokenChanged: Boolean(nextToken && nextToken !== prevToken),
    onlineChanged: Boolean(tmNew && tmNew !== tmOld),
    total: saved.length,
  };
}

// ========================= HTTP 请求封装 =========================
function httpFetch(opts) {
  const ms=Math.max(3000,Math.min(12000,timeLeft()-1000));
  return Promise.race([
    $task.fetch(opts),
    sleep(ms).then(()=>{throw new Error('请求超时 '+ms+'ms: '+String(opts.url||'').slice(0,80));})
  ]);
}

async function httpJson(opts) {
  const resp = await httpFetch(opts);
  let data;
  try {
    data = JSON.parse(resp.body);
  } catch (e) {
    data = { __raw: String(resp.body || '').slice(0, 200) };
  }
  return { resp, data };
}

function actHeaders(cookie) {
  return {
    'User-Agent': CONF.h5Ua,
    'Accept': 'application/json, text/plain, */*',
    'Origin': 'https://img.client.10010.com',
    'Referer': CONF.signinReferer,
    'Cookie': cookie,
  };
}

// ========================= Module 0: onLine.htm 自动续期 =========================
async function refreshCookieViaOnLine(arg) {
  const isAcct = arg && typeof arg === 'object';
  const cookie = isAcct ? (arg.cookie || '') : String(arg || '');
  const onlineBody = (isAcct ? arg.onlineBody : pget(K.onlineBody) || '').trim();
  if (!onlineBody) return cookie;

  const onlineUrl = (isAcct ? arg.onlineUrl : pget(K.onlineUrl) || '').trim() || CONF.defaultOnlineUrl;
  const appUa = (isAcct ? arg.appUa : pget(K.appUa) || '').trim() || CONF.appUa;
  const updatedBody = onlineBody.replace(/(^|&)reqtime=\d+/, '$1reqtime=' + Date.now());

  try {
    const { resp, data } = await httpJson({
      url: onlineUrl,
      method: 'POST',
      headers: {
        'User-Agent': appUa,
        'Accept': '*/*',
        'Content-Type': 'application/x-www-form-urlencoded',
        'Cookie': cookie,
      },
      body: updatedBody,
    });
    const sc = getHeader(resp.headers, 'set-cookie');
    let nextCookie = cookie;
    if (sc) {
      nextCookie = mergeCookies(cookie, sc);
      if (isAcct) {
        arg.cookie = nextCookie;
      } else {
        pset(K.cookie, nextCookie);
      }
    }
    if (data && String(data.code) === '0') {
      if (data.token_online) {
        const rotated = updatedBody.replace(/(^|&)token_online=[^&]*/, '$1token_online=' + encodeURIComponent(data.token_online));
        if (isAcct) {
          arg.onlineBody = rotated;
        } else {
          pset(K.onlineBody, rotated);
        }
      }
      if (isAcct) {
        const realId = extractAccountId(nextCookie) || (data.desmobile && /^1\d{10}$/.test(String(data.desmobile)) ? String(data.desmobile) : '');
        if (realId && arg.id === 'default') {
          arg.id = realId;
          arg.name = maskMobile(realId);
        }
      }
      console.log('[unicom10010] onLine refresh ok (ecs_token=' + (extractCookieVal(nextCookie, 'ecs_token') ? 'present' : 'missing') + ')');
    } else {
      console.log('[unicom10010] onLine refresh non-zero: ' + JSON.stringify(data).slice(0, 120));
    }
    return nextCookie;
  } catch (e) {
    console.log('[unicom10010] onLine refresh err: ' + errStr(e));
    return cookie;
  }
}

// ========================= Module 1: 每日签到 =========================
async function signinFlow(cookie, lines, acctImei) {
  const imei = (acctImei !== undefined ? String(acctImei || '') : (pget(K.imei) || '')).trim();
  const qUrl =
    'https://activity.10010.com/sixPalaceGridTurntableLottery/signin/getContinuous' +
    '?taskId=&channel=shouye&imei=' + encodeURIComponent(imei);

  const { data: cont } = await httpJson({ url: qUrl, method: 'GET', headers: actHeaders(cookie) });
  if (!cont || cont.code !== '0000') {
    const desc = (cont && (cont.desc || cont.msg || cont.code)) || '响应异常';
    lines.push('⚠️ 每日签到: Cookie 可能已失效 (' + desc + ')，请打开联通 App 刷新');
    return { ok: false };
  }

  const d = cont.data || {};
  let signStatusText = '✅ 今日已签';
  if (d.todayIsSignIn !== 'y') {
    let { data: sr } = await httpJson({
      url: 'https://activity.10010.com/sixPalaceGridTurntableLottery/signin/daySign',
      method: 'POST',
      headers: actHeaders(cookie),
      body: '',
    });
    if (!sr || sr.code !== '0000') {
      const fb = await httpJson({
        url: 'https://act.10010.com/SigninApp/signin/daySign',
        method: 'POST',
        headers: actHeaders(cookie),
        body: '',
      });
      if (fb.data && (fb.data.code === '0000' || fb.data.status === '0000')) {
        sr = fb.data;
      }
    }
    if (sr && (sr.code === '0000' || sr.status === '0000')) {
      const prize = (sr.data && (sr.data.prizeName || sr.data.prizeCount)) || '';
      signStatusText = '🎉 签到成功' + (prize ? ' (' + prize + ')' : '');
    } else {
      const msg = (sr && (sr.desc || sr.msg || sr.code)) || '未知响应';
      signStatusText = '⚠️ 签到失败 (' + msg + ')';
    }
  }

  let integral = '';
  try {
    const { data: ig } = await httpJson({
      url: 'https://activity.10010.com/sixPalaceGridTurntableLottery/signin/getIntegral',
      method: 'GET',
      headers: actHeaders(cookie),
    });
    if (ig && ig.code === '0000' && ig.data && ig.data.integralTotal !== undefined) {
      integral = ig.data.integralTotal;
    }
  } catch (e) {}

  const days = d.continueCountCur || d.continueCount || '';
  lines.push(
    signStatusText +
    (days ? ' | 连签 ' + days + ' 天' : '') +
    (integral !== '' ? ' | 积分 ' + integral : '')
  );
  return { ok: true };
}

// ========================= Module 2: 月签有礼 =========================
async function monthSignFlow(cookie, lines) {
  const { data: res } = await httpJson({
    url: 'https://activity.10010.com/sixPalaceGridTurntableLottery/floor/getMonthSign',
    method: 'GET',
    headers: actHeaders(cookie),
  });
  if (!res || res.code !== '0000') return;
  const list = (res.data && res.data.taskList) || [];
  const claimed = [];
  for (const item of list.slice(0,10)) {
    if (String(item.taskStatus) === '1' && item.taskId && item.id) {
      const rUrl =
        'https://activity.10010.com/sixPalaceGridTurntableLottery/task/getTaskReward' +
        '?taskId=' + encodeURIComponent(item.taskId) +
        '&taskType=30&id=' + encodeURIComponent(item.id);
      const { data: rw } = await httpJson({ url: rUrl, method: 'GET', headers: actHeaders(cookie) });
      if (rw && rw.code === '0000' && rw.data) {
        const p = (rw.data.prizeName || '') + (rw.data.prizeNameRed || rw.data.prizeCount || '');
        claimed.push((item.taskName || '月签礼') + ': ' + (p || '已领取'));
      }
    }
  }
  if (claimed.length) {
    lines.push('🎁 月签有礼: ' + claimed.join(', '));
  }
}

// ========================= Module 3: 签到页每日任务 =========================
async function dailyTasksFlow(cookie, lines) {
  if (!pbool(K.doTasks, CONF.doTasks)) return;

  const taskMap = {};
  for (const t of ['0', '1']) {
    try {
      const { data } = await httpJson({
        url: 'https://activity.10010.com/sixPalaceGridTurntableLottery/task/taskList?type=' + t,
        method: 'GET',
        headers: actHeaders(cookie),
      });
      if (data && data.code === '0000' && data.data && Array.isArray(data.data.taskList)) {
        for (const item of data.data.taskList) {
          if (item && item.id) taskMap[item.id] = item;
        }
      }
    } catch (e) {}
  }

  const tasks = Object.values(taskMap).slice(0,20);
  if (!tasks.length) return;

  const rewards = [];
  let alreadyDone = 0;

  for (const task of tasks) {
    const state = String(task.taskState || '');
    if (state === '3') {
      alreadyDone++;
      continue;
    }
    try {
      let canClaim = state === '0';
      if (state === '1') {
        const compUrl =
          'https://activity.10010.com/sixPalaceGridTurntableLottery/task/completeTask' +
          '?taskId=' + encodeURIComponent(task.id) + '&orderId=&systemCode=QDQD';
        const { data: comp } = await httpJson({ url: compUrl, method: 'GET', headers: actHeaders(cookie) });
        if (comp && comp.code === '0000') {
          canClaim = true;
          await sleep(400);
        }
      }
      if (canClaim) {
        const rwUrl =
          'https://activity.10010.com/sixPalaceGridTurntableLottery/task/getTaskReward' +
          '?taskId=' + encodeURIComponent(task.id);
        const { data: rw } = await httpJson({ url: rwUrl, method: 'GET', headers: actHeaders(cookie) });
        if (rw && rw.code === '0000' && rw.data) {
          const desc = (rw.data.prizeName || '') + (rw.data.prizeNameRed || rw.data.prizeCount || '');
          rewards.push(desc || task.taskName || '已领');
        }
      }
    } catch (e) {
      console.log('[unicom10010] task err (' + task.id + '): ' + errStr(e));
    }
  }

  if (rewards.length) {
    lines.push('✅ 每日任务: 新领 ' + rewards.length + ' 项 (' + rewards.slice(0, 5).join(', ') + (rewards.length > 5 ? '…' : '') + ')');
  } else {
    lines.push('✅ 每日任务: 全部已完成 (' + alreadyDone + '/' + tasks.length + ')');
  }
}


// ========================= Module 3b: 任务中心 + 话费红包 =========================
async function taskCenterFlow(cookie, lines) {
  let done=0, claimed=0;
  for (let round=0; round<8 && timeLeft()>25000; round++) {
    const { data } = await httpJson({ url:'https://activity.10010.com/sixPalaceGridTurntableLottery/task/taskList?type=2', method:'GET', headers:actHeaders(cookie) });
    if (!data || data.code!=='0000') break;
    const d=data.data||{}; let all=(d.taskList||[]).slice();
    for (const tag of (d.tagList||[])) all=all.concat(tag.taskDTOList||[]);
    const claim=all.find(t=>t&&String(t.taskState)==='0'&&t.id);
    const todo=all.find(t=>t&&String(t.taskState)==='1'&&String(t.taskType)==='5'&&t.id);
    if (claim) {
      const { data:rw } = await httpJson({ url:'https://activity.10010.com/sixPalaceGridTurntableLottery/task/getTaskReward?taskId='+encodeURIComponent(claim.id), method:'GET', headers:actHeaders(cookie) });
      if (rw&&rw.code==='0000') claimed++; else break;
      await sleep(600); continue;
    }
    if (todo) {
      if (todo.url && /^https?:/.test(todo.url)) { try{ await httpJson({url:todo.url,method:'GET',headers:actHeaders(cookie)}); }catch(e){} await sleep(1200); }
      const { data:comp } = await httpJson({ url:'https://activity.10010.com/sixPalaceGridTurntableLottery/task/completeTask?taskId='+encodeURIComponent(todo.id)+'&orderId=&systemCode=QDQD', method:'GET', headers:actHeaders(cookie) });
      if (comp&&comp.code==='0000') done++; else break;
      await sleep(600); continue;
    }
    break;
  }
  if (done||claimed) lines.push('✅ 任务中心: 完成 '+done+' 项 | 领奖 '+claimed+' 项');
}
async function redPacketFlow(cookie, lines) {
  try {
    const { data } = await httpJson({ url:'https://act.10010.com/SigninApp/convert/getTelephone', method:'POST', headers:actHeaders(cookie), body:'' });
    if (data && data.status==='0000' && data.data) {
      let msg='🧧 话费红包: '+Number(data.data.telephone||0).toFixed(2)+'元';
      if (Number(data.data.needexpNumber||0)>0) msg+='（'+data.data.needexpNumber+'元 '+(data.data.month||'')+'月底到期）';
      lines.push(msg);
    }
  } catch(e) {}
}

// ========================= 加密工具 (MD5/SHA256/HMAC, 纯JS) =========================
function utf8Bytes(str){const b=[];for(let i=0;i<str.length;i++){let c=str.charCodeAt(i);if(c<128)b.push(c);else if(c<2048){b.push(192|c>>6,128|c&63);}else if(c>=0xD800&&c<0xDC00&&i+1<str.length){const c2=str.charCodeAt(++i);c=0x10000+((c&1023)<<10)+(c2&1023);b.push(240|c>>18,128|c>>12&63,128|c>>6&63,128|c&63);}else b.push(224|c>>12,128|c>>6&63,128|c&63);}return b;}
function b64EncodeBytes(bytes){const t='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';let o='';for(let i=0;i<bytes.length;i+=3){const a=bytes[i],b=i+1<bytes.length?bytes[i+1]:0,c=i+2<bytes.length?bytes[i+2]:0;o+=t[a>>2]+t[((a&3)<<4)|(b>>4)]+(i+1<bytes.length?t[((b&15)<<2)|(c>>6)]:'=')+(i+2<bytes.length?t[c&63]:'=');}return o;}
function b64DecodeStr(s){s=String(s||'').replace(/-/g,'+').replace(/_/g,'/').replace(/\s/g,'');while(s.length%4)s+='=';const t='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';const bytes=[];for(let i=0;i<s.length;i+=4){const a=t.indexOf(s[i]),b=t.indexOf(s[i+1]),c=s[i+2]==='='?-1:t.indexOf(s[i+2]),d=s[i+3]==='='?-1:t.indexOf(s[i+3]);bytes.push((a<<2)|(b>>4));if(c>=0)bytes.push(((b&15)<<4)|(c>>2));if(d>=0)bytes.push(((c&3)<<6)|d);}let o='';for(let i=0;i<bytes.length;){const a=bytes[i++];if(a<128)o+=String.fromCharCode(a);else if(a<224)o+=String.fromCharCode(((a&31)<<6)|(bytes[i++]&63));else if(a<240)o+=String.fromCharCode(((a&15)<<12)|((bytes[i++]&63)<<6)|(bytes[i++]&63));else{const cp=((a&7)<<18)|((bytes[i++]&63)<<12)|((bytes[i++]&63)<<6)|(bytes[i++]&63);o+=String.fromCharCode(0xD800+((cp-0x10000)>>10),0xDC00+((cp-0x10000)&1023));}}return o;}
function md5hex(str){const S=[7,12,17,22,7,12,17,22,7,12,17,22,7,12,17,22,5,9,14,20,5,9,14,20,5,9,14,20,5,9,14,20,4,11,16,23,4,11,16,23,4,11,16,23,4,11,16,23,6,10,15,21,6,10,15,21,6,10,15,21,6,10,15,21];const K=[];for(let i=0;i<64;i++)K[i]=Math.floor(Math.abs(Math.sin(i+1))*4294967296);const bytes=utf8Bytes(str);const bitLen=bytes.length*8;bytes.push(128);while(bytes.length%64!==56)bytes.push(0);for(let i=0;i<8;i++)bytes.push(Math.floor(bitLen/Math.pow(2,8*i))%256);let a0=0x67452301,b0=0xefcdab89,c0=0x98badcfe,d0=0x10325476;const rot=(x,c)=>((x<<c)|(x>>>(32-c)));for(let off=0;off<bytes.length;off+=64){const M=[];for(let i=0;i<16;i++)M[i]=bytes[off+i*4]|bytes[off+i*4+1]<<8|bytes[off+i*4+2]<<16|bytes[off+i*4+3]<<24;let A=a0,B=b0,C=c0,D=d0;for(let i=0;i<64;i++){let F,g;if(i<16){F=(B&C)|(~B&D);g=i;}else if(i<32){F=(D&B)|(~D&C);g=(5*i+1)%16;}else if(i<48){F=B^C^D;g=(3*i+5)%16;}else{F=C^(B|~D);g=(7*i)%16;}F=(F+A+K[i]+M[g])|0;A=D;D=C;C=B;B=(B+rot(F,S[i]))|0;}a0=(a0+A)|0;b0=(b0+B)|0;c0=(c0+C)|0;d0=(d0+D)|0;}return[a0,b0,c0,d0].map(x=>{let o='';for(let i=0;i<4;i++)o+=('0'+((x>>(8*i))&255).toString(16)).slice(-2);return o;}).join('');}
function sha256Bytes(msg){const K=[0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2];let H=[0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19];const bytes=msg.slice();const bitLen=bytes.length*8;bytes.push(128);while(bytes.length%64!==56)bytes.push(0);for(let i=7;i>=0;i--)bytes.push(Math.floor(bitLen/Math.pow(2,8*i))%256);const rr=(x,n)=>(x>>>n)|(x<<(32-n));for(let off=0;off<bytes.length;off+=64){const w=[];for(let i=0;i<16;i++)w[i]=(bytes[off+i*4]<<24)|(bytes[off+i*4+1]<<16)|(bytes[off+i*4+2]<<8)|bytes[off+i*4+3];for(let i=16;i<64;i++){const s0=rr(w[i-15],7)^rr(w[i-15],18)^(w[i-15]>>>3);const s1=rr(w[i-2],17)^rr(w[i-2],19)^(w[i-2]>>>10);w[i]=(w[i-16]+s0+w[i-7]+s1)|0;}let[a,b,c,d,e,f,g,h]=H;for(let i=0;i<64;i++){const S1=rr(e,6)^rr(e,11)^rr(e,25);const ch=(e&f)^(~e&g);const t1=(h+S1+ch+K[i]+w[i])|0;const S0=rr(a,2)^rr(a,13)^rr(a,22);const maj=(a&b)^(a&c)^(b&c);const t2=(S0+maj)|0;h=g;g=f;f=e;e=(d+t1)|0;d=c;c=b;b=a;a=(t1+t2)|0;}H=[(H[0]+a)|0,(H[1]+b)|0,(H[2]+c)|0,(H[3]+d)|0,(H[4]+e)|0,(H[5]+f)|0,(H[6]+g)|0,(H[7]+h)|0];}const out=[];for(const x of H)for(let i=3;i>=0;i--)out.push((x>>(8*i))&255);return out;}
function hmacSha256B64(keyStr,msgStr){let key=utf8Bytes(keyStr);if(key.length>64)key=sha256Bytes(key);while(key.length<64)key.push(0);const ipad=key.map(b=>b^0x36),opad=key.map(b=>b^0x5c);return b64EncodeBytes(sha256Bytes(opad.concat(sha256Bytes(ipad.concat(utf8Bytes(msgStr))))));}
function randStr(n,chars){chars=chars||'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';let o='';for(let i=0;i<n;i++)o+=chars[Math.floor(Math.random()*chars.length)];return o;}
function uuid(){return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g,c=>{const r=Math.random()*16|0;return(c==='x'?r:(r&3|8)).toString(16);});}
async function openPlat(cookie,toUrl){
  const resp=await httpFetch({url:'https://m.client.10010.com/mobileService/openPlatform/openPlatLineNew.htm?to_url='+encodeURIComponent(toUrl),method:'GET',headers:{'User-Agent':CONF.h5Ua,'Cookie':cookie},opts:{redirection:false}});
  const loc=getHeader(resp.headers,'location')||'';
  const ticket=(loc.match(/[?&]ticket=([^&]+)/)||[])[1]||'';
  const type=(loc.match(/[?&]type=([^&]+)/)||[])[1]||'';
  return ticket?{ticket:decodeURIComponent(ticket),type:decodeURIComponent(type),loc}:null;
}
// ========================= 天天领现金 =========================
async function ttlxjFlow(acct,lines){
  let lastMsg='';
  for(let attempt=1;attempt<=3;attempt++){
    const t=await openPlat(acct.cookie,'https://epay.10010.com/ci-mps-st-web/ttlxj/');
    if(!t){lastMsg='获取Ticket失败';await sleep(1500);continue;}
    const unicomTokenId=randStr(32).toLowerCase();
    const tokenIdCookie='chinaunicom-'+randStr(32,'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789');
    let epayCookie='TOKENID_COOKIE='+tokenIdCookie+'; UNICOM_TOKENID='+unicomTokenId+'; sdkuuid='+unicomTokenId;
    const steps=[];
    const post=async(url,body,extra)=>{
      const r=await httpJson({url,method:'POST',headers:Object.assign({'User-Agent':CONF.h5Ua,'Content-Type':'application/json','Origin':'https://epay.10010.com','Referer':'https://epay.10010.com/ci-mps-st-web/ttlxj/','Cookie':epayCookie},extra||{}),body:typeof body==='string'?body:JSON.stringify(body||{})});
      const sc=getHeader(r.resp.headers,'set-cookie');if(sc)epayCookie=mergeCookies(epayCookie,sc);
      return r.data;
    };
    const tongdun=tokenIdCookie,xindun=unicomTokenId;
    let rptId='';
    const biz=()=>JSON.stringify({bizChannelCode:'225',disriBiz:'party',unionSessionId:'',stType:'',stDesmobile:'',source:'',rptId,ticket:'',tongdunTokenId:tongdun,xindunTokenId:xindun});
    const authR=await httpJson({url:'https://epay.10010.com/woauth2/v2/authorize',method:'POST',headers:{'User-Agent':CONF.h5Ua,'Content-Type':'application/json','Origin':'https://epay.10010.com','Referer':t.loc||'https://epay.10010.com/ci-mps-st-web/ttlxj/','Cookie':epayCookie},body:JSON.stringify({response_type:'rptid',client_id:'73b138fd-250c-4126-94e2-48cbcc8b9cbe',redirect_uri:'https://epay.10010.com/ci-mps-st-web/',login_hint:{credential_type:'st_ticket',credential:t.ticket,st_type:t.type,force_logout:true,source:'app_sjyyt'},device_info:{token_id:'chinaunicom-pro-'+Date.now()+'-'+randStr(13),trace_id:randStr(32)}})});
    const asc=getHeader(authR.resp.headers,'set-cookie');if(asc)epayCookie=mergeCookies(epayCookie,asc);
    steps.push('authorize:'+(authR.resp&&authR.resp.statusCode||'?')+'/'+((authR.data&&(authR.data.code||authR.data.rptid))?'ok':'-'));
    console.log('[unicom10010] ttlxj '+steps[steps.length-1]);
    let chk=await post('https://epay.10010.com/ps-pafs-auth-front/v1/auth/check',{},{bizchannelinfo:biz()});
    steps.push('check:'+(chk&&chk.code||'无响应'));console.log('[unicom10010] ttlxj '+steps[steps.length-1]);
    for(let hop=0;hop<3&&chk&&chk.code==='2101000100'&&chk.data&&chk.data.woauth_login_url;hop++){
      const resp=await httpFetch({url:chk.data.woauth_login_url+'https://epay.10010.com/ci-mcss-party-web/clockIn/?bizFrom=225&bizChannelCode=225',method:'GET',headers:{'User-Agent':CONF.h5Ua,'Cookie':epayCookie},opts:{redirection:false}});
      const sc=getHeader(resp.headers,'set-cookie');if(sc)epayCookie=mergeCookies(epayCookie,sc);
      const loc=getHeader(resp.headers,'location')||'';
      const m=loc.match(/[?&]rptid=([^&]+)/);if(m)rptId=decodeURIComponent(m[1]);
      steps.push('login:'+(resp.statusCode||'?')+'/rptid='+(rptId?'有':'无'));
      chk=await post('https://epay.10010.com/ps-pafs-auth-front/v1/auth/check',{},{bizchannelinfo:biz()});
      steps.push('check'+(hop+2)+':'+(chk&&chk.code||'无响应'));
      console.log('[unicom10010] ttlxj '+steps.join(' '));
    }
    if(!chk||chk.code!=='0000'){lastMsg='授权失败('+(chk&&(chk.msg||chk.code)||'无响应')+')['+steps.join(' ')+']';await sleep(1500);continue;}
    const ai=(chk.data&&chk.data.authInfo)||{};
    const heads={bizchannelinfo:biz(),authinfo:JSON.stringify({mobile:'',sessionId:ai.sessionId||'',tokenId:ai.tokenId||'',userId:ai.userId||''})};
    const info=await post('https://epay.10010.com/ci-mcss-party-front/v1/ttlxj/userDrawInfo',{},heads);
    let msg='';
    if(info&&info.code==='0000'){
      const dow=(info.data||{}).dayOfWeek;
      if(String((info.data||{})['day'+dow])==='1'){
        const drawType=new Date().getDay()===0?'C':'B';
        const dr=await httpJson({url:'https://epay.10010.com/ci-mcss-party-front/v1/ttlxj/unifyDrawNew',method:'POST',headers:Object.assign({'User-Agent':CONF.h5Ua,'Content-Type':'application/x-www-form-urlencoded','Cookie':epayCookie},heads),body:'drawType='+drawType+'&bizFrom=225&activityId=TTLXJ20210330'});
        msg='打卡'+(dr.data&&dr.data.code==='0000'?'🎉 '+((dr.data.data||{}).prizeName||''):'失败('+(dr.data&&(dr.data.msg||dr.data.code)||'')+')');
      }else msg='今日已打卡';
    }
    const av=await post('https://epay.10010.com/ci-mcss-party-front/v1/ttlxj/queryAvailable',{},heads);
    if(av&&av.code==='0000'&&av.data)msg+=(msg?' | ':'')+'立减金 '+(Number(av.data.availableAmount||0)/100).toFixed(2)+'元';
    lines.push('💵 天天领现金: '+(msg||'查询失败'));
    return;
  }
  lines.push('⚠️ 天天领现金: '+lastMsg);
}
// ========================= 联通祝福 =========================
async function wocareFlow(acct,lines){
  const mobile=extractAccountId(acct.cookie)||acct.id||'';
  const t=await openPlat(acct.cookie,'https://wocare.unisk.cn/mbh/getToken?channelType=wocareMBHServiceLife1&homePage=home&duanlianjieabc=qAz2m');
  if(!t){lines.push('⚠️ 联通祝福: 获取Ticket失败');return;}
  const ts=()=>{const d=new Date();const p=n=>('0'+n).slice(-2);return ''+d.getFullYear()+p(d.getMonth()+1)+p(d.getDate())+p(d.getHours())+p(d.getMinutes())+p(d.getSeconds())+('00'+d.getMilliseconds()).slice(-3);};
  const gtUrl='https://wocare.unisk.cn/mbh/getToken?channelType=wocareMBHServiceLife1&type=02&ticket='+encodeURIComponent(t.ticket)+'&version=android@11.0802&timestamp='+ts()+'&desmobile='+mobile+'&num=0&postage='+randStr(32)+'&homePage=home&duanlianjieabc=qAz2m&userNumber='+mobile;
  let gt;try{gt=await httpFetch({url:gtUrl,method:'GET',headers:{'User-Agent':CONF.h5Ua,'Cookie':acct.cookie},opts:{redirection:false}});}catch(e){await sleep(1500);try{gt=await httpFetch({url:gtUrl,method:'GET',headers:{'User-Agent':CONF.h5Ua,'Cookie':acct.cookie},opts:{redirection:false,policy:'direct'}});}catch(e2){lines.push('⚠️ 联通祝福: '+errStr(e2)+'（wocare.unisk.cn 解析失败，QX 分流加 host, wocare.unisk.cn, direct）');return;}}
  const loc=getHeader(gt.headers,'location')||'';
  const sid=(loc.match(/[?&]sid=([^&]+)/)||loc.match(/[?&]uuid=([^&]+)/)||[])[1];
  if(!sid){lines.push('⚠️ 联通祝福: 获取sid失败');return;}
  const api=async(apiCode,req)=>{
    const body={version:'1',apiCode,channelId:'beea1c7edf7c4989b2d3621c4255132f',transactionId:ts()+randStr(6,'0123456789'),timeStamp:ts(),messageContent:b64EncodeBytes(utf8Bytes(JSON.stringify(req)))};
    const signStr=Object.keys(body).sort().map(k=>k+'='+body[k]).join('&')+'&sign=f4cd4ffeb5554586acf65ba7110534f5';
    body.sign=md5hex(signStr);
    const form=Object.keys(body).map(k=>k+'='+encodeURIComponent(body[k])).join('&');
    const {data}=await httpJson({url:'https://wocare.unisk.cn/api/v1/'+apiCode,method:'POST',headers:{'User-Agent':CONF.h5Ua,'Content-Type':'application/x-www-form-urlencoded'},body:form});
    if(data&&data.messageContent){try{const dec=JSON.parse(b64DecodeStr(data.messageContent));if(dec.data!==undefined)data.data=dec.data;if(dec.resultMsg)data.resultMsg=dec.resultMsg;if(dec.resultCode)data.resultCode=dec.resultCode;}catch(e){}}
    return data;
  };
  const login=await api('loginmbh',{sid:decodeURIComponent(sid),channelType:'wocareMBHServiceLife1',apiCode:'loginmbh'});
  if(!login||login.resultCode!=='0000'){lines.push('⚠️ 联通祝福: 登录失败('+(login&&(login.resultMsg||login.resultCode)||'')+')');return;}
  const token=login.data&&login.data.token;
  const acts=[{name:'星座配对',id:2},{name:'大转盘',id:3},{name:'盲盒抽奖',id:4}];
  const out=[];
  for(const act of acts){
    if(timeLeft()<20000)break;
    try{
      const tl=await api('getDrawTask',{token,channelType:'wocareMBHServiceLife1',type:act.id,apiCode:'getDrawTask'});
      const tasks=((tl&&tl.data)||{}).taskList||[];
      let done=0;
      for(const task of tasks.slice(0,6)){
        if(String(task.taskStatus)==='0'||!task.taskStatus){
          const c1=await api('completeTask',{token,channelType:'wocareMBHServiceLife1',task:task.id,taskStep:'1',type:act.id,apiCode:'completeTask'});
          if(c1&&c1.resultCode==='0000'){await sleep(600);const c2=await api('completeTask',{token,channelType:'wocareMBHServiceLife1',task:task.id,taskStep:'4',type:act.id,apiCode:'completeTask'});if(c2&&c2.resultCode==='0000')done++;}
        }
      }
      const init=await api('loadInit',{token,channelType:'wocareMBHServiceLife1',type:act.id,apiCode:'loadInit'});
      const d=(init&&init.data)||{};let cnt=0;
      if(act.id===2)cnt=(d.data&&d.data.isPartake)?0:1;else if(act.id===3)cnt=Number(d.raffleCountValue||0);else cnt=Number(d.mhRaffleCountValue||0);
      cnt=Math.min(cnt,3);let prizes=[];
      for(let i=0;i<cnt;i++){
        await sleep(800);
        const dr=await api('luckDraw',{token,channelType:'wocareMBHServiceLife1',zActiveModuleGroupId:d.zActiveModuleGroupId,type:act.id,apiCode:'luckDraw'});
        const prize=dr&&dr.data&&dr.data.data&&dr.data.data.prize;
        if(prize&&prize.prizeName)prizes.push(prize.prizeName);
      }
      out.push(act.name+(done?' 任务+'+done:'')+(cnt?' 抽'+cnt+(prizes.length?'('+prizes.join(',')+')':''):' 无次数'));
    }catch(e){out.push(act.name+'异常');}
  }
  lines.push('🎁 联通祝福: '+out.join(' | '));
}
// ========================= 权益超市 =========================
async function marketFlow(acct,lines){
  const t=await openPlat(acct.cookie,'https://contact.bol.wo.cn/market');
  if(!t){lines.push('⚠️ 权益超市: 获取Ticket失败');return;}
  const ua='Dalvik/2.1.0 (Linux; U; Android 12; Mi 10 Pro MIUI/21.11.3);unicom{version:android@11.0802}';
  const {data:login}=await httpJson({url:'https://backward.bol.wo.cn/prod-api/auth/marketUnicomLogin?ticket='+encodeURIComponent(t.ticket),method:'POST',headers:{'User-Agent':ua},body:''});
  const userToken=login&&login.code===200&&login.data;
  if(!userToken){lines.push('⚠️ 权益超市: 登录失败('+(login&&(login.msg||login.code)||'')+')');return;}
  const jwt=String(userToken).replace(/^Bearer /,'');
  let loginId='';try{loginId=JSON.parse(b64DecodeStr(jwt.split('.')[1])).loginId||'';}catch(e){}
  const ecs0=extractCookieVal(acct.cookie,'ecs_token');
  const heads={'User-Agent':ua,'Authorization':'Bearer '+jwt,'Content-Type':'application/json','X-Requested-With':'com.sinovatech.unicom.ui','Origin':'https://contact.bol.wo.cn','Referer':'https://contact.bol.wo.cn/','Cookie':'ecs_token='+ecs0};
  const out=[];
  // 浇水
  try{
    const {data:st}=await httpJson({url:'https://backward.bol.wo.cn/prod-api/promotion/activityTask/getMultiCycleProcess?activityId=13',method:'GET',headers:heads});
    if(!st||st.code!==200)out.push('浇花查询失败('+(st&&(st.msg||st.code)||'无响应')+')');
    else if(st.data){
      const d=st.data;
      if(Number(d.triggeredTime)>=Number(d.triggerTime))out.push('浇花已满待领🌟');
      else if(String(d.createDate||'').slice(0,10)===todayStr())out.push('浇花 '+d.triggeredTime+'/'+d.triggerTime+' 今日已浇');
      else{
        const xbs='Y1mN8fNYktY0';const rts=String(Date.now());
        const msg='td:433:tp'+xbs+'td:334:et'+loginId+'td:334:et'+rts+'td:334:et';
        const sig=hmacSha256B64(String(loginId),msg);
        const {data:wr}=await httpJson({url:'https://backward.bol.wo.cn/prod-api/promotion/activityTaskShare/checkWatering?xbsosjl='+xbs+'&timeVerRan='+rts+'&diceid='+loginId,method:'POST',headers:Object.assign({},heads,{'X-Signature':sig,'User-Agent':'Mozilla/5.0 (Linux; Android 10; MI 8 Build/QKQ1.190828.002; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/143.0.7499.146 Mobile Safari/537.36; unicom{version:android@11.0802,desmobile:0};devicetype{deviceBrand:Xiaomi,deviceModel:MI 8}'}),body:'{}'});
        out.push('浇花 '+(wr&&wr.code===200?'✅':'失败('+(wr&&(wr.msg||wr.code)||'')+')')+' '+d.triggeredTime+'/'+d.triggerTime);
      }
    }
  }catch(e){out.push('浇花异常:'+errStr(e));}
  // 浏览/分享任务
  try{
    const ecs=extractCookieVal(acct.cookie,'ecs_token');
    const {data:tl}=await httpJson({url:'https://backward.bol.wo.cn/prod-api/promotion/activityTask/getAllActivityTasks?activityId=12',method:'GET',headers:Object.assign({},heads,{'Cookie':'ecs_token='+ecs})});
    const tasks=(tl&&tl.data&&tl.data.activityTaskUserDetailVOList)||[];
    let done=0;
    for(const task of tasks.slice(0,10)){
      if(timeLeft()<20000)break;
      const name=task.name||'';
      if(/购买|秒杀/.test(name))continue;
      if(Number(task.triggeredTime)>=Number(task.triggerTime))continue;
      let path='';if(/浏览|查看/.test(name))path='checkView';else if(/分享/.test(name))path='checkShare';else continue;
      const {data:r}=await httpJson({url:'https://backward.bol.wo.cn/prod-api/promotion/activityTaskShare/'+path+'?checkKey='+encodeURIComponent(task.param1||''),method:'POST',headers:heads,body:'{}'});
      if(r&&r.code===200)done++;
      await sleep(700);
    }
    out.push('任务'+done+'/'+tasks.length+((!tl||tl.code!==200)?'(查询失败:'+(tl&&(tl.msg||tl.code)||'无响应')+')':''));
  }catch(e){out.push('任务异常:'+errStr(e));}
  // 抽奖
  try{
    const sigHeads=(qs)=>{
      const nonce=uuid();const secret=md5hex('al:ak:'+loginId);
      const signature=hmacSha256B64(secret,loginId+secret+nonce+qs+'{}');
      return {'X-User-Id':loginId,'X-Nonce':nonce,'X-Timestamp':String(Date.now()),'X-Signature':signature};
    };
    const qs='id=12&channel=unicomTab&timeVerRan='+Date.now();
    const {data:cnt}=await httpJson({url:'https://backward.bol.wo.cn/prod-api/promotion/home/raffleActivity/getUserRaffleCountExt?'+qs,method:'POST',headers:Object.assign({},heads,sigHeads(qs)),body:'{}'});
    let n=0;if(cnt&&cnt.code===200)n=Number((cnt.data&&cnt.data.raffleCount)||cnt.data||0);else out.push('抽奖次数查询失败('+(cnt&&(cnt.msg||cnt.code)||'无响应')+')');
    if(n>0){
      let prizes=[];
      for(let i=0;i<Math.min(n,3);i++){
        const qs2='id=12&channel=unicomTab&timeVerRan='+Date.now();
        const {data:dr}=await httpJson({url:'https://backward.bol.wo.cn/prod-api/promotion/home/raffleActivity/userRaffle?'+qs2,method:'POST',headers:Object.assign({},heads,sigHeads(qs2)),body:'{}'});
        if(dr&&dr.code===200&&dr.data&&dr.data.prizesName)prizes.push(dr.data.prizesName);else break;
        await sleep(1000);
      }
      out.push('抽奖'+Math.min(n,3)+(prizes.length?'('+prizes.join(',')+')':''));
    }else out.push('抽奖无次数');
  }catch(e){out.push('抽奖异常:'+errStr(e));}
  lines.push('🛒 权益超市: '+(out.join(' | ')||'已检查'));
}


// ========================= 联通阅读 =========================
function aes128CbcEncryptB64Hex(plain,keyStr,ivStr){
  const S=[0x63,0x7c,0x77,0x7b,0xf2,0x6b,0x6f,0xc5,0x30,0x01,0x67,0x2b,0xfe,0xd7,0xab,0x76,0xca,0x82,0xc9,0x7d,0xfa,0x59,0x47,0xf0,0xad,0xd4,0xa2,0xaf,0x9c,0xa4,0x72,0xc0,0xb7,0xfd,0x93,0x26,0x36,0x3f,0xf7,0xcc,0x34,0xa5,0xe5,0xf1,0x71,0xd8,0x31,0x15,0x04,0xc7,0x23,0xc3,0x18,0x96,0x05,0x9a,0x07,0x12,0x80,0xe2,0xeb,0x27,0xb2,0x75,0x09,0x83,0x2c,0x1a,0x1b,0x6e,0x5a,0xa0,0x52,0x3b,0xd6,0xb3,0x29,0xe3,0x2f,0x84,0x53,0xd1,0x00,0xed,0x20,0xfc,0xb1,0x5b,0x6a,0xcb,0xbe,0x39,0x4a,0x4c,0x58,0xcf,0xd0,0xef,0xaa,0xfb,0x43,0x4d,0x33,0x85,0x45,0xf9,0x02,0x7f,0x50,0x3c,0x9f,0xa8,0x51,0xa3,0x40,0x8f,0x92,0x9d,0x38,0xf5,0xbc,0xb6,0xda,0x21,0x10,0xff,0xf3,0xd2,0xcd,0x0c,0x13,0xec,0x5f,0x97,0x44,0x17,0xc4,0xa7,0x7e,0x3d,0x64,0x5d,0x19,0x73,0x60,0x81,0x4f,0xdc,0x22,0x2a,0x90,0x88,0x46,0xee,0xb8,0x14,0xde,0x5e,0x0b,0xdb,0xe0,0x32,0x3a,0x0a,0x49,0x06,0x24,0x5c,0xc2,0xd3,0xac,0x62,0x91,0x95,0xe4,0x79,0xe7,0xc8,0x37,0x6d,0x8d,0xd5,0x4e,0xa9,0x6c,0x56,0xf4,0xea,0x65,0x7a,0xae,0x08,0xba,0x78,0x25,0x2e,0x1c,0xa6,0xb4,0xc6,0xe8,0xdd,0x74,0x1f,0x4b,0xbd,0x8b,0x8a,0x70,0x3e,0xb5,0x66,0x48,0x03,0xf6,0x0e,0x61,0x35,0x57,0xb9,0x86,0xc1,0x1d,0x9e,0xe1,0xf8,0x98,0x11,0x69,0xd9,0x8e,0x94,0x9b,0x1e,0x87,0xe9,0xce,0x55,0x28,0xdf,0x8c,0xa1,0x89,0x0d,0xbf,0xe6,0x42,0x68,0x41,0x99,0x2d,0x0f,0xb0,0x54,0xbb,0x16];
  const R=[1,2,4,8,16,32,64,128,27,54];
  const key=utf8Bytes(keyStr);const w=key.slice();
  for(let i=4;i<44;i++){let t=w.slice((i-1)*4,i*4);if(i%4===0){t=[S[t[1]]^R[i/4-1],S[t[2]],S[t[3]],S[t[0]]];}for(let j=0;j<4;j++)w.push(w[(i-4)*4+j]^t[j]);}
  const mul=(a,b)=>{let r=0;while(b){if(b&1)r^=a;a=(a<<1)^(a&128?27:0);a&=255;b>>=1;}return r;};
  const encBlock=(inp)=>{let st=inp.slice();const ark=r=>{for(let i=0;i<16;i++)st[i]^=w[r*16+i];};ark(0);
    for(let r=1;r<=10;r++){st=st.map(b=>S[b]);const t=st.slice();
      for(let c=0;c<4;c++)for(let row=0;row<4;row++)st[c*4+row]=t[((c+row)%4)*4+row];
      if(r<10){for(let c=0;c<4;c++){const a=st.slice(c*4,c*4+4);st[c*4]=mul(a[0],2)^mul(a[1],3)^a[2]^a[3];st[c*4+1]=a[0]^mul(a[1],2)^mul(a[2],3)^a[3];st[c*4+2]=a[0]^a[1]^mul(a[2],2)^mul(a[3],3);st[c*4+3]=mul(a[0],3)^a[1]^a[2]^mul(a[3],2);}}
      ark(r);}return st;};
  let bytes=utf8Bytes(plain);const pad=16-(bytes.length%16);for(let i=0;i<pad;i++)bytes.push(pad);
  let prev=utf8Bytes(ivStr);const out=[];
  for(let off=0;off<bytes.length;off+=16){const blk=bytes.slice(off,off+16).map((b,i)=>b^prev[i]);prev=encBlock(blk);out.push.apply(out,prev);}
  const hex=out.map(b=>('0'+b.toString(16)).slice(-2)).join('');
  return b64EncodeBytes(utf8Bytes(hex));
}
function woreadEnc(data){const str=typeof data==='string'?data:JSON.stringify(data);return aes128CbcEncryptB64Hex(str,'woreadst^&*12345','16-Bytes--String');}
async function woreadFlow(acct,lines){
  const tokenOnline=decodeURIComponent(((acct.onlineBody||'').match(/(?:^|&)token_online=([^&]+)/)||[])[1]||'');
  if(!tokenOnline){lines.push('📚 联通阅读: 缺 token_online，打开联通 App 首页抓一次');return;}
  const mobile=extractAccountId(acct.cookie)||acct.id||'';
  const ts14=()=>{const d=new Date();const p=n=>('0'+n).slice(-2);return ''+d.getFullYear()+p(d.getMonth()+1)+p(d.getDate())+p(d.getHours())+p(d.getMinutes())+p(d.getSeconds());};
  const ua='Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 unicom{version:iphone_c@12.0301}';
  const pid='10000002',tsMs=String(Date.now());
  const auth=await httpJson({url:'https://10010.woread.com.cn/ng_woread_service/rest/app/auth/'+pid+'/'+tsMs+'/'+md5hex(pid+'7k1HcDL8RKvc'+tsMs),method:'POST',headers:{'User-Agent':ua,'Content-Type':'application/json'},body:JSON.stringify({sign:woreadEnc({timestamp:ts14()})})});
  const access=auth.data&&auth.data.code==='0000'&&auth.data.data&&auth.data.data.accesstoken;
  if(!access){lines.push('📚 联通阅读: 认证失败('+(auth.data&&(auth.data.message||auth.data.code)||'无响应')+')');return;}
  const heads={'User-Agent':ua,'Content-Type':'application/json','accesstoken':access};
  const inner=JSON.stringify({tokenOnline:woreadEnc(tokenOnline),phone:woreadEnc(mobile),timestamp:ts14()});
  const login=await httpJson({url:'https://10010.woread.com.cn/ng_woread_service/rest/account/login',method:'POST',headers:heads,body:JSON.stringify({sign:woreadEnc(inner)})});
  const ld=login.data&&login.data.code==='0000'&&login.data.data;
  if(!ld||!ld.token){lines.push('📚 联通阅读: 登录失败('+(login.data&&(login.data.message||login.data.code)||'无响应')+')');return;}
  const out=[];
  const draw=await httpJson({url:'https://10010.woread.com.cn/ng_woread_service/rest/basics/doDraw',method:'POST',headers:heads,body:JSON.stringify({sign:woreadEnc({activeindex:'8051',timestamp:ts14(),phone:mobile,token:ld.token})})});
  if(draw.data&&draw.data.code==='0000')out.push('抽奖'+((draw.data.data&&draw.data.data.prizedesc)?'🎉'+draw.data.data.prizedesc:'未中奖'));
  else if(!/失效|结束|过期/.test(String(draw.data&&(draw.data.message||'')||'')))out.push('抽奖失败('+(draw.data&&(draw.data.message||draw.data.code)||'无响应')+')');
  const acctR=await httpJson({url:'https://10010.woread.com.cn/ng_woread_service/rest/phone/vouchers/queryTicketAccount',method:'POST',headers:heads,body:JSON.stringify({sign:woreadEnc({timestamp:ts14(),phone:mobile,token:ld.token})})});
  if(acctR.data&&acctR.data.code==='0000'&&acctR.data.data)out.push('阅读红包 '+(Number(acctR.data.data.usableNum||0)/100).toFixed(2)+'元');
  if(out.length)lines.push('📚 联通阅读: '+out.join(' | '));
}


// ========================= 沃云手机 =========================
async function wostoreFlow(acct,lines){
  const t=await openPlat(acct.cookie,'https://h5forphone.wostore.cn/cloudPhone/dialogCloudPhone.html?channel_id=ST-Zujian001-gs&cp_id=91002997');
  if(!t){lines.push('☁️ 沃云手机: 获取Ticket失败');return;}
  const r1=await httpJson({url:'https://member.zlhz.wostore.cn/wcy_member/yunPhone/h5Awake/businessHall',method:'POST',headers:{'User-Agent':CONF.h5Ua,'Content-Type':'application/json','Origin':'https://h5forphone.wostore.cn'},body:JSON.stringify({cpId:'91002997',channelId:'ST-Zujian001-gs',ticket:t.ticket,env:'prod',transId:'S2ndpage1235+开福袋！+F1+CJDD00D0001+iphone_c@12.0801',qkActId:null})});
  const redirect=(r1.data&&r1.data.data&&r1.data.data.url)||'';
  const m=redirect.match(/(?:token|accessToken|ticket|code)=([^&]+)/)||(r1.data&&r1.data.data&&(r1.data.data.token||r1.data.data.accessToken)?[null,r1.data.data.token||r1.data.data.accessToken]:null);
  if(!r1.data||(String(r1.data.code)!=='0'&&String(r1.data.code)!=='200')||!m){lines.push('☁️ 沃云手机: '+( /protocol|sign/.test(redirect)?'未开通业务，跳过':'登录失败('+(r1.data&&(r1.data.msg||r1.data.code)||'无响应')+(redirect?' 跳转:'+redirect.split('?')[0]:'')+')'));return;}
  const first=decodeURIComponent(m[1]);
  const r2=await httpJson({url:'https://uphone.wostore.cn/h5api/activity-service/user/login',method:'POST',headers:{'User-Agent':CONF.h5Ua,'Content-Type':'application/json','Origin':'https://uphone.wostore.cn','X-USR-TOKEN':first},body:JSON.stringify({identityType:'cloudPhoneLogin',code:first,channelId:'ST-Zujian001-gs',activityId:'Lottery_251201',device:'device'})});
  const ut=r2.data&&String(r2.data.code)==='200'&&r2.data.data&&r2.data.data.token;
  if(!ut){lines.push('☁️ 沃云手机: 登录失败('+(r2.data&&(r2.data.msg||r2.data.code)||'无响应')+')');return;}
  const heads={'User-Agent':CONF.h5Ua,'Content-Type':'application/json','Origin':'https://uphone.wostore.cn','X-USR-TOKEN':ut};
  const out=[];
  const sign=await httpJson({url:'https://uphone.wostore.cn/h5api/activity-service/points/v1/sign',method:'POST',headers:heads,body:JSON.stringify({activityCode:'Points_Sign_2507'})});
  out.push('积分签到'+(sign.data&&sign.data.code===200?'✅':'('+(sign.data&&(sign.data.msg||sign.data.code)||'')+')'));
  await httpJson({url:'https://uphone.wostore.cn/h5api/activity-service/user/task/list',method:'POST',headers:heads,body:JSON.stringify({activityCode:'Lottery_251201'})});
  await httpJson({url:'https://uphone.wostore.cn/h5api/activity-service/user/task/raffle/get',method:'POST',headers:heads,body:JSON.stringify({activityCode:'Lottery_251201',taskCode:'2508-01'})});
  const draw=await httpJson({url:'https://uphone.wostore.cn/h5api/activity-service/lottery',method:'POST',headers:heads,body:JSON.stringify({activityCode:'Lottery_251201'})});
  out.push('抽奖'+(draw.data&&draw.data.code===200?((draw.data.data&&draw.data.data.prizeName)||'未中奖'):'失败('+(draw.data&&(draw.data.msg||draw.data.code)||'')+')'));
  lines.push('☁️ 沃云手机: '+out.join(' | '));
}

// ========================= Module 4: 通通乡村 =========================
async function ttVillageLogin(unicomCookie) {
  let epayCookie = '';
  const epayHeaders = extra => Object.assign({
    'User-Agent': CONF.h5Ua,
    'Accept': 'application/json, text/plain, */*',
    'Origin': 'https://epay.10010.com',
    'Referer': CONF.ttReferer,
    'Cookie': epayCookie,
  }, extra || {});

  // 1) 初始 ttGame 探测登录态
  const step1 = await httpJson({
    url: 'https://epay.10010.com/cu-ca-app-front/v1/login/ttGame?channel=' + CONF.ttChannel + '&rptId=',
    method: 'POST',
    headers: epayHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ unicomTokenId: '' }),
  });
  epayCookie = mergeCookies(epayCookie, getHeader(step1.resp.headers, 'set-cookie'));

  // 2) code === '4003' -> 走 4 跳 woauth2 SSO 重定向链路
  if (step1.data && String(step1.data.code) === '4003' && typeof step1.data.data === 'string') {
    const loginHtmlResp = await httpFetch({
      url: step1.data.data,
      method: 'GET',
      headers: { 'User-Agent': CONF.h5Ua, 'Cookie': epayCookie },
      opts: { redirection: false },
    });
    epayCookie = mergeCookies(epayCookie, getHeader(loginHtmlResp.headers, 'set-cookie'));
    const tm = String(loginHtmlResp.body || '').match(/var\s+token\s*=\s*["']([^"']+)["']/);
    if (!tm) {
      throw new Error('woauth2 页面未找到 token');
    }

    // Hop 1: after-collected-device-digest -> openPlatLineNew
    const hop1 = await httpFetch({
      url:
        'https://epay.10010.com/woauth2/after-collected-device-digest' +
        '?deviceDigestTraceId=&deviceDigestTokenId=&token=' + encodeURIComponent(tm[1]) + '&source=app_sjyyt',
      method: 'GET',
      headers: { 'User-Agent': CONF.h5Ua, 'Cookie': epayCookie },
      opts: { redirection: false },
    });
    epayCookie = mergeCookies(epayCookie, getHeader(hop1.headers, 'set-cookie'));
    const loc1 = getHeader(hop1.headers, 'location');
    if (!loc1) throw new Error('woauth2 hop1 无跳转地址');

    // Hop 2: openPlatLineNew (需要 .10010.com Cookie 换取 ticket)
    const hop2 = await httpFetch({
      url: loc1,
      method: 'GET',
      headers: { 'User-Agent': CONF.h5Ua, 'Cookie': unicomCookie },
      opts: { redirection: false },
    });
    const loc2 = getHeader(hop2.headers, 'location');
    if (!loc2) throw new Error('openPlatLineNew 未返回 ticket 跳转 (Cookie 可能失效)');

    // Hop 3: callback-for-ticket -> login/callback
    const hop3 = await httpFetch({
      url: loc2,
      method: 'GET',
      headers: { 'User-Agent': CONF.h5Ua, 'Cookie': epayCookie },
      opts: { redirection: false },
    });
    epayCookie = mergeCookies(epayCookie, getHeader(hop3.headers, 'set-cookie'));
    const loc3 = getHeader(hop3.headers, 'location');
    if (!loc3) throw new Error('callback-for-ticket 无跳转地址');

    // Hop 4: login/callback -> 绑定 CucaSession
    const hop4 = await httpFetch({
      url: loc3,
      method: 'GET',
      headers: { 'User-Agent': CONF.h5Ua, 'Cookie': epayCookie },
      opts: { redirection: false },
    });
    epayCookie = mergeCookies(epayCookie, getHeader(hop4.headers, 'set-cookie'));

    // 确认 ttGame 登录态
    const step2 = await httpJson({
      url: 'https://epay.10010.com/cu-ca-app-front/v1/login/ttGame?channel=' + CONF.ttChannel + '&rptId=',
      method: 'POST',
      headers: epayHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ unicomTokenId: '' }),
    });
    epayCookie = mergeCookies(epayCookie, getHeader(step2.resp.headers, 'set-cookie'));
  }

  // 3) 获取游戏 userId 与 Bearer/UUID token
  const loginRes = await httpJson({
    url: 'https://epay.10010.com/cu-ca-game-front/user/v1/login',
    method: 'POST',
    headers: epayHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ channel: CONF.ttChannel }),
  });
  epayCookie = mergeCookies(epayCookie, getHeader(loginRes.resp.headers, 'set-cookie'));
  const ld = loginRes.data || {};
  if (ld.code !== 0 || !ld.data || !ld.token) {
    throw new Error('通通乡村登录失败: ' + (ld.msg || ld.code));
  }

  const userId = ld.data.userId;
  const authToken = ld.token;
  const chargeLevel = ld.data.chargeLevel || {};

  async function ttPost(path, payload) {
    const body = Object.assign({ userId, channel: CONF.ttChannel }, payload || {});
    const r = await httpJson({
      url: 'https://epay.10010.com/cu-ca-game-front' + path,
      method: 'POST',
      headers: epayHeaders({
        'Content-Type': 'application/json',
        'Authorization': authToken,
      }),
      body: JSON.stringify(body),
    });
    return r.data || {};
  }

  return {
    userId,
    carbonNum: Number(chargeLevel.carbonNum || 0),
    landCount: Number(chargeLevel.land || 4),
    ttPost,
  };
}

async function ttRunTasks(ttPost) {
  let claimed = 0; let __n=0;
  let energyGain = 0;
  const res = await ttPost('/client/v1/task/list');
  if (res.code !== 0 || !Array.isArray(res.data)) return { claimed, energyGain };

  for (const grp of res.data) {
    for (const t of grp.taskList || []) { if(++__n>20||timeLeft()<15000) break;
      if (t.taskStatus === 'UNDO' && t.taskType === 'GAME' && t.jumpUrl) {
        await ttPost('/client/v1/task/do', { taskId: t.taskCode });
        const fin = await ttPost('/client/v1/task/finish', { taskId: t.taskCode });
        if (fin.code === 0) {
          claimed++;
          energyGain += Number(t.carbonEnergyAmount || 0);
        }
      } else if (t.taskStatus === 'UNCLA') {
        const fin = await ttPost('/client/v1/task/finish', { taskId: t.taskCode });
        if (fin.code === 0) {
          claimed++;
          energyGain += Number(t.carbonEnergyAmount || 0);
        }
      }
    }
  }
  return { claimed, energyGain };
}

async function ttVillageFlow(cookie, lines) {
  if (!pbool(K.doTtVillage, CONF.doTtVillage)) return;

  let session;
  try {
    session = await ttVillageLogin(cookie);
  } catch (e) {
    lines.push('⚠️ 通通乡村: ' + errStr(e));
    return;
  }

  const { ttPost } = session;
  let carbonNum = session.carbonNum;
  const stats = [];

  // 1) 乡村每日签到
  try {
    const si = await ttPost('/client/v1/sign/info');
    const code = si.data && si.data.signinCode;
    if (code) {
      const su = await ttPost('/client/v1/sign/user', { code });
      const signedToday = su.data && su.data.lastSigninTime && sameDayMs(su.serverTime || Date.now(), su.data.lastSigninTime);
      if (signedToday) {
        stats.push('签到✓');
      } else {
        const sr = await ttPost('/client/v1/sign/signIn', { code });
        stats.push(sr.code === 0 ? '签到🎉' : '签到✗');
      }
    }
  } catch (e) {}

  // 2) 垃圾分类小游戏 (+50g 碳能量)
  try {
    const st = await ttPost('/user/v1/start');
    if (st.code === 0 && st.data && st.data.answerNo) {
      const fn = await ttPost('/user/v1/finish', { answerNo: st.data.answerNo });
      if (fn.code === 0) stats.push('分类+50g');
    }
  } catch (e) {}

  // 3) 首次任务扫描
  let totalClaimed = 0;
  try {
    const t1 = await ttRunTasks(ttPost);
    totalClaimed += t1.claimed;
    carbonNum += t1.energyGain;
  } catch (e) {}

  // 4) 收悬浮球能量
  try {
    const balls = await ttPost('/plant/v1/chargeRecords', { land: -1 });
    const harvestable = Array.isArray(balls.data) && balls.data.some(b => Number(b.status) === 2);
    if (harvestable) {
      const ra = await ttPost('/plant/v1/recordAward', { land: -1 });
      if (ra.code === 0) stats.push('收球✓');
    }
  } catch (e) {}

  // 5) 收获成熟作物 & 自动充能
  try {
    const landsRes = await ttPost('/plant/v1/user', { land: session.landCount });
    const lands = Array.isArray(landsRes.data) ? landsRes.data : [];
    let harvested = 0;
    const growLands = [];

    for (const land of lands) {
      if (Number(land.status) === 2 && land.plant && land.plant.plantId) {
        const hv = await ttPost('/plant/v1/harvest', { landIndex: land.landIndex, plantId: land.plant.plantId });
        if (hv.code === 0) harvested++;
      } else if (Number(land.status) === 3 && land.plant && land.plant.plantId) {
        growLands.push(land);
      }
    }
    if (harvested) stats.push('收获' + harvested + '块');

    if (pbool(K.ttCharge, CONF.ttCharge) && growLands.length > 0 && carbonNum >= 50) {
      let charged = 0;
      for (let i = 0; i < CONF.maxChargePerRun && carbonNum >= 50; i++) {
        const target = growLands[i % growLands.length];
        const ch = await ttPost('/plant/v1/charge', {
          landIndex: target.landIndex,
          plantId: target.plant.plantId,
          mock: null,
        });
        if (ch.code !== 0) break;
        charged++;
        carbonNum -= 50;
      }
      if (charged) stats.push('充能' + charged + '次');
    }

    // 充能/收获后再领取达标任务
    const t2 = await ttRunTasks(ttPost);
    totalClaimed += t2.claimed;
    carbonNum += t2.energyGain;
  } catch (e) {}

  if (totalClaimed) stats.push('任务+' + totalClaimed);
  lines.push('🌱 通通乡村: ' + (stats.length ? stats.join(' | ') : '已完成检查') + ' | 碳能量 ' + carbonNum + 'g');
}

// ========================= 钩子模式 =========================
function hookMain() {
  try {
    const url = ($request && $request.url) || '';
    const headers = ($request && $request.headers) || {};

    // Rule A: onLine.htm 自动续期凭证捕获 (token_online + appId + deviceId...)
    if (/\/mobileService\/onLine\.htm/.test(url) && $request && typeof $request.body === 'string' && $request.body.includes('token_online=')) {
      const body = $request.body;
      const ua = getHeader(headers, 'user-agent');
      const reqCk = getHeader(headers, 'cookie');
      const id = extractAccountId(reqCk);

      const res = upsertAccount({
        id,
        cookie: reqCk && reqCk.includes('ecs_token=') ? reqCk : '',
        onlineUrl: url,
        onlineBody: body,
        appUa: ua || '',
      });

      if (res.isNew || res.onlineChanged) {
        console.log('[unicom10010] hook: captured onLine token_online (' + res.account.name + ', total=' + res.total + ')');
        if (typeof $notify === 'function') {
          const sub = '已捕获自动续期凭证' + (res.total > 1 ? ' (共 ' + res.total + ' 个账号)' : '');
          $notify('中国联通凭证', sub, '账号: ' + res.account.name + ' (支持定时刷新 Cookie)');
        }
      }
      doneOnce({});
      return;
    }

    // Rule B: 通用 .10010.com Cookie + imei 捕获
    const reqCookie = getHeader(headers, 'cookie');
    if (reqCookie && reqCookie.includes('ecs_token=')) {
      const imeiMatch = url.match(/[?&]imei=([^&]+)/);
      const imei = imeiMatch && imeiMatch[1] ? decodeURIComponent(imeiMatch[1]) : '';
      const id = extractAccountId(reqCookie);

      const res = upsertAccount({
        id,
        cookie: reqCookie,
        imei,
      });

      if (res.isNew || res.tokenChanged) {
        console.log('[unicom10010] hook: captured new ecs_token (' + res.account.name + ', total=' + res.total + ')');
        if (typeof $notify === 'function') {
          const sub = '已更新 Cookie' + (res.total > 1 ? ' (共 ' + res.total + ' 个账号)' : '');
          $notify('中国联通凭证', sub, '账号: ' + res.account.name);
        }
      }
    }
  } catch (e) {
    console.log('[unicom10010] hook err: ' + errStr(e));
  }
  doneOnce({});
}

// ========================= 定时任务模式 =========================
async function cronMain() {
  console.log('[unicom10010] cron start ' + todayStr());
  const accounts = loadAccounts();
  if (accounts.length === 0) {
    const msg = '未捕获到 Cookie，请开启圈X重写后打开一次中国联通 App 首页或签到页';
    console.log('[unicom10010] ' + msg);
    if (typeof $notify === 'function') $notify('中国联通 任务', todayStr(), '❌ ' + msg);
    doneOnce();
    return;
  }

  const blocks = [];
  for (let i = 0; i < accounts.length; i++) {
    if (i > 0) await humanDelay(1500, 2500);
    const acct = accounts[i];
    const acctLines = [];

    if (!acct.cookie && acct.onlineBody) {
      console.log('[unicom10010] cookie empty, bootstrapping via onLine.htm (' + acct.name + ')');
      await refreshCookieViaOnLine(acct);
    } else if (acct.onlineBody) {
      await refreshCookieViaOnLine(acct);
    }

    const displayAcct = maskMobile(extractAccountId(acct.cookie) || (acct.id !== 'default' ? acct.id : ''));
    if (accounts.length > 1) {
      acctLines.push('━━ [' + (i + 1) + '/' + accounts.length + '] 📱 ' + displayAcct + ' ━━');
    } else {
      acctLines.push('📱 账号: ' + displayAcct);
    }

    if (!acct.cookie) {
      acctLines.push('❌ 未获取到有效 Cookie，请打开中国联通 App 刷新');
      blocks.push(acctLines.join('\n——\n'));
      continue;
    }

    let signinOk = true;
    try {
      const sr = await signinFlow(acct.cookie, acctLines, acct.imei);
      signinOk = sr.ok;
    } catch (e) {
      signinOk = false;
      acctLines.push('⚠️ 每日签到异常: ' + errStr(e));
    }

    if (signinOk) {
      console.log('[unicom10010] signin done, left='+timeLeft());
      try { if(timeLeft()>20000) await monthSignFlow(acct.cookie, acctLines); } catch (e) { acctLines.push('⚠️ 月签礼异常: ' + errStr(e)); }
      try { if(timeLeft()>20000) await dailyTasksFlow(acct.cookie, acctLines); } catch (e) { acctLines.push('⚠️ 每日任务异常: ' + errStr(e)); }
      try { if(timeLeft()>30000) await taskCenterFlow(acct.cookie, acctLines); } catch (e) { acctLines.push('⚠️ 任务中心异常: ' + errStr(e)); }
      try { if(timeLeft()>25000) await redPacketFlow(acct.cookie, acctLines); } catch (e) {}
      try { if(timeLeft()>40000) await ttlxjFlow(acct, acctLines); } catch (e) { acctLines.push('⚠️ 天天领现金异常: ' + errStr(e)); }
      try { if(timeLeft()>35000) await wocareFlow(acct, acctLines); } catch (e) { acctLines.push('⚠️ 联通祝福异常: ' + errStr(e)); }
      try { if(timeLeft()>30000) await marketFlow(acct, acctLines); } catch (e) { acctLines.push('⚠️ 权益超市异常: ' + errStr(e)); }
      try { if(timeLeft()>30000) await woreadFlow(acct, acctLines); } catch (e) { acctLines.push('⚠️ 联通阅读异常: ' + errStr(e)); }
      try { if(timeLeft()>30000) await wostoreFlow(acct, acctLines); } catch (e) { acctLines.push('⚠️ 沃云手机异常: ' + errStr(e)); }
      try { if(timeLeft()>25000) await ttVillageFlow(acct.cookie, acctLines); } catch (e) { acctLines.push('⚠️ 通通乡村异常: ' + errStr(e)); }
    }

    blocks.push(acctLines.join('\n——\n'));
  }

  saveAccounts(accounts);

  const summary = blocks.join('\n\n');
  console.log('[unicom10010] cron done:\n' + summary);
  if (typeof $notify === 'function') {
    const title = '中国联通 任务' + (accounts.length > 1 ? ' (' + accounts.length + '账号)' : '');
    $notify(title, todayStr(), summary);
  }
  doneOnce();
}

// ========================= 入口 =========================
if ((typeof $request !== 'undefined' && $request) || (typeof $response !== 'undefined' && $response)) {
  hookMain();
} else if (typeof $prefs !== 'undefined' && typeof $task !== 'undefined') {
  setTimeout(()=>{console.log('[unicom10010] watchdog timeout, done');doneOnce();},155000);
  cronMain().catch(e => {
    console.log('[unicom10010] fatal: ' + (e && e.stack ? e.stack : errStr(e)));
    if (typeof $notify === 'function') {
      $notify('中国联通 任务', '执行异常', errStr(e));
    }
    doneOnce();
  });
}

// 供本地 Node 测试使用
if (typeof module !== 'undefined') {
  module.exports = {
    CONF,
    parseCookieStr,
    mergeCookies,
    extractCookieVal,
    loadAccounts,
    saveAccounts,
    refreshCookieViaOnLine,
    signinFlow,
    monthSignFlow,
    dailyTasksFlow,
    ttVillageFlow,
    hookMain,
    cronMain,
    pget,
    pset,
  };
}
