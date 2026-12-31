/**
 * 拼多多多多果园 (App/微信小程序版) —— Quantumult X 双模式脚本 v1.0.15
 * v1.0.15: 回退到 v1.0.13 内容（探针恢复）
 * v1.0.13: 水滴瓶探针打印 accumulate_water_vo/water_upper_limit_vo 全字段，清旧误报 saved
 * v1.0.12: cron 启动打印版本号（绕 QX 旧脚本缓存，日志可确认实际版本）
 * v1.0.11: 水滴瓶排除 user_manor_info.water_amount（当前水滴）误报，探针打印 mission_list 明日到期项全部字段定位水滴瓶 mission
 * v1.0.10: 水滴瓶探测扩大到整个 window.rawData，字段名单扩充，探针日志打印顶层键/关键词路径/被拒候选
 * v1.0.8: 交叉抓参同时写 Loon 打卡状态键 pdd_loon_state_v1，cron 兜底也读它
 *
 * 用法见同目录 pdd_manor.README.md / pdd_manor.conf
 *
 * 双模式（自动识别，无需手动切换）：
 *   1) rewrite 钩子：打开拼多多 App 或微信小程序「多多果园」时自动捕获 Cookie（含 PDDAccessToken）、anti-token、UA
 *   2) cron 定时任务：拉取果园页面 SSR 状态(tubetoken/水滴/作物) -> 三餐领水(37265) -> 气泡领水(200263)
 *                     -> 每日打卡(36069)/免费化肥(37210)/免费水滴(36155)/储水罐(201763)/达标任务
 *                     -> 闯关领水(201802 浇水前后双检) -> 真人节奏浇水 -> 好友偷水(最多2位)
 *                     -> 遇到 10018 风控：浇水/偷水/任务/领水照常继续（降速+重试一次）
 *
 * 定时执行无静默跳过门禁：每次定时触发或手动运行都会完整执行、打印 [pdd_manor] 日志并发送 $notify 通知。
 */

const CONF = {
  defaultUa:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 ' +
    '(KHTML, like Gecko) Mobile/15E148 MicroMessenger/8.0.50(0x18003237) NetType/WIFI Language/zh_CN',
  gardenUrl: 'https://mobile.yangkeduo.com/garden_index_lz_0.html',
  origin: 'https://mobile.yangkeduo.com',
  missionActivityIds: [
    201488, 201634, 200370, 200144, 200338, 200217, 200214,
    200250, 200251, 201763, 202003, 201011, 201816, 201089,
  ],
  waterTimes: 10, // 单轮浇水上限（实际次数按水滴量算）
  waterAmount: 100,
  minWater: 0, // 留底水滴，默认不留
  stealWater: true,
  claimMissions: true,
  doBrowse: true,
  maxStealFriends: 2,
  delayScale: 1,
  browseTimeBudgetMs: 18000,
};

const SCRIPT_VERSION = 'v1.0.15';

const K = {
  cookie: 'pdd_manor_cookie',
  tubetoken: 'pdd_manor_tubetoken',
  antiToken: 'pdd_manor_anti_token',
  ua: 'pdd_manor_ua',
  legacyToken: 'ddgyck',
  waterTimes: 'pdd_manor_water_times',
  waterAmount: 'pdd_manor_water_amount',
  minWater: 'pdd_manor_min_water',
  stealWater: 'pdd_manor_steal_water',
  claimMissions: 'pdd_manor_claim_missions',
  doBrowse: 'pdd_manor_do_browse',
  bottle: 'pdd_manor_bottle',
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
function fmtErr(e) {
  if (!e) return 'unknown error';
  if (typeof e === 'string') return e;
  if (e.message) return String(e.message);
  try { const j = JSON.stringify(e); if (j && j !== '{}') return j; } catch (_) {}
  const parts = [];
  ['error','code','status','statusCode','description','reason'].forEach(k => { if (e[k] !== undefined) parts.push(k + '=' + e[k]); });
  if (parts.length) return parts.join(' ');
  try { return 'reject object keys=[' + Object.keys(e).join(',') + ']'; } catch (_) { return 'unknown reject'; }
}
function pbool(key, fallback) {
  const v = pget(key);
  if (v === null || v === undefined || v === '') return fallback;
  const s = String(v).trim().toLowerCase();
  return s === 'true' || s === '1';
}
function pint(key, fallback) {
  const v = pget(key);
  if (v === null || v === undefined || v === '') return fallback;
  const n = parseInt(String(v).trim(), 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}
function validWater(val) {
  if (val === null || val === undefined || val === '') return false;
  const n = Number(val);
  return Number.isFinite(n) && n >= 0;
}

function todayStr() {
  const d = new Date();
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
}

function secondsSinceMidnight() {
  const d = new Date();
  return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
}

const sleep = ms => new Promise(res => setTimeout(res, ms));

let RISK_SLOW = false;
async function humanDelay(minMs, maxMs) {
  if (RISK_SLOW) { minMs = Math.max(minMs, 4000); maxMs = Math.max(maxMs, 7000); }
  const scale = Number(CONF.delayScale);
  if (!Number.isFinite(scale) || scale <= 0) return;
  const span = Math.max(0, maxMs - minMs);
  const ms = Math.round((minMs + Math.random() * span) * scale);
  if (ms > 0) await sleep(ms);
}

function isRiskError(res) {
  if (!res || typeof res !== 'object') return false;
  if (Number(res.error_code) === 10018) return true;
  const msg = String(res.error_msg || '');
  return /用户状态异常|操作频繁|风控/.test(msg);
}

function checkRisk(res, state) {
  if (isRiskError(res)) {
    state.riskTripped = true;
    RISK_SLOW = true;
    return true;
  }
  return false;
}

function staySeconds(state) {
  return Math.max(5, Math.floor((Date.now() - (state.startTs || Date.now())) / 1000));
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
  return parseCookieStr(cookieStr)[name] || '';
}

// ========================= HTML SSR 解析 =========================
function extractRawData(html) {
  if (!html) return null;
  const marker = /window\.rawData\s*=\s*\{/;
  const m = marker.exec(html);
  if (!m) return null;

  const start = html.indexOf('{', m.index);
  if (start === -1) return null;

  let depth = 0;
  let inStr = false;
  let quote = '';
  let escaped = false;

  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inStr) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        inStr = false;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = true;
      quote = ch;
    } else if (ch === '{') {
      depth++;
    } else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(html.slice(start, i + 1));
        } catch (e) {
          return null;
        }
      }
    }
  }
  return null;
}

// ========================= HTTP 请求封装 =========================
function httpFetch(opts) {
  return new Promise((resolve, reject) => {
    $task.fetch(opts).then(resolve, reject);
  });
}

async function fetchGardenState(state) {
  let resp;
  try {
    resp = await fetchGardenOnce(state);
  } catch (e) {
    console.log('[pdd_manor] garden page fetch failed, retry: ' + fmtErr(e));
    await humanDelay(3000, 5000);
    try { resp = await fetchGardenOnce(state); }
    catch (e2) {
      console.log('[pdd_manor] garden page fetch failed again: ' + fmtErr(e2));
      return { error_code: 'fetch_failed', error_msg: fmtErr(e2) };
    }
  }
  console.log('[pdd_manor] garden page status=' + (resp.statusCode || resp.status || '?') + ' bodyLen=' + String(resp.body || '').length);
  const sc = getHeader(resp.headers, 'set-cookie');
  if (sc) {
    state.cookie = mergeCookies(state.cookie, sc);
    pset(K.cookie, state.cookie);
  }
  const rawData = extractRawData(resp.body || '');
  const info = rawData && rawData.globalStore && rawData.globalStore.playerInfo && rawData.globalStore.playerInfo.user_manor_info;
  if (info && rawData) info.__rawData = rawData;
  return info || null;
}

async function fetchGardenOnce(state) {
  const resp = await httpFetch({
    url: CONF.gardenUrl,
    method: 'GET',
    headers: {
      'User-Agent': state.ua,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Referer': CONF.origin + '/',
      'Cookie': state.cookie,
    },
  });
  return resp;
}

async function manorPostOnce(path, payload, state) {
  const bodyObj = Object.assign({ fun_pl: 10 }, payload || {});
  if (state.tubetoken) bodyObj.tubetoken = state.tubetoken;

  const headers = {
    'User-Agent': state.ua,
    'Accept': 'application/json, text/plain, */*',
    'Content-Type': 'application/json;charset=UTF-8',
    'Origin': CONF.origin,
    'Referer': CONF.gardenUrl,
    'Cookie': state.cookie,
  };
  if (state.antiToken) headers['anti-token'] = state.antiToken;

  const qs = [];
  if (path === '/manor/mission/complete' || path === '/manor/mission/complete/gain') {
    qs.push('ts=' + Date.now());
  }
  if (state.uid) qs.push('pdduid=' + encodeURIComponent(state.uid));
  const reqUrl = CONF.origin + '/proxy/api/api' + path + (qs.length ? '?' + qs.join('&') : '');

  const resp = await httpFetch({
    url: reqUrl,
    method: 'POST',
    headers,
    body: JSON.stringify(bodyObj),
  });

  const sc = getHeader(resp.headers, 'set-cookie');
  if (sc) {
    state.cookie = mergeCookies(state.cookie, sc);
    pset(K.cookie, state.cookie);
  }

  let data = {};
  try {
    data = JSON.parse(resp.body || '{}');
  } catch (e) {
    data = { error_msg: '非 JSON 响应: ' + String(resp.body || '').slice(0, 80) };
  }

  if (data && typeof data.tubetoken === 'string' && data.tubetoken) {
    state.tubetoken = data.tubetoken;
    pset(K.tubetoken, data.tubetoken);
  }
  if (data && data.activity_vo_map && data.activity_vo_map['201802']) {
    state.act201802 = data.activity_vo_map['201802'];
  }
  return data;
}

// 10018/网络失败重试一次（间隔拉长），不跳过后续偷水/任务/领水
async function manorPost(path, payload, state) {
  try {
    const res = await manorPostOnce(path, payload, state);
    if (isRiskError(res)) {
      checkRisk(res, state);
      await humanDelay(5000, 8000);
      return await manorPostOnce(path, payload, state);
    }
    return res;
  } catch (e) {
    await humanDelay(4000, 7000);
    return await manorPostOnce(path, payload, state);
  }
}

async function claim201802Ready(state, summary) {
  if (!state.act201802) return;
  const subTasks = Array.isArray(state.act201802.sub_task_list) ? state.act201802.sub_task_list : [];
  for (const t of subTasks) {
    if (!t || Number(t.status) !== 2) continue;
    await humanDelay(2000, 3500);
    const res = await manorPost('/manor/common/water/gain', {
      fun_id: 'wechat_app_home',
      type: 201802,
      low_end_device: 'false',
      params: { taskId: t.task_id, isFinalReward: false },
    }, state);
    if (res.success) {
      if (validWater(res.water_amount)) state.waterAmount = Number(res.water_amount);
      const gained = (res.reward_list || []).reduce((acc, r) => acc + Number(r.reward_amount || 0), 0);
      summary.count++;
      summary.water += gained;
    } else if (checkRisk(res, state)) {
      summary.err = String(res.error_msg || res.error_code);
      continue;
    }
  }
  const finalVo = state.act201802 && state.act201802.final_reward;
  if (finalVo && Number(finalVo.status) === 2) {
    await humanDelay(2000, 3500);
    const fRes = await manorPost('/manor/common/water/gain', {
      fun_id: 'wechat_app_home',
      type: 201802,
      low_end_device: 'false',
      params: { taskId: 1, isFinalReward: true },
    }, state);
    if (fRes.success) {
      if (validWater(fRes.water_amount)) state.waterAmount = Number(fRes.water_amount);
      const gained = (fRes.reward_list || []).reduce((acc, r) => acc + Number(r.reward_amount || 0), 0);
      summary.count++;
      summary.water += gained;
    } else if (checkRisk(fRes, state)) {
      summary.err = String(fRes.error_msg || fRes.error_code);
    }
  }
}


// ========================= 水滴瓶（明日领取）自动探测 =========================
// 浇水后水滴瓶累积（满700g得1400g），领取时间不固定（截图明日05:33）。
// 每次 cron 从 SSR state 深扫水滴瓶字段（金额+可领时间+mission/activity id），
// 存 prefs；到点后在三餐任务或每小时 bottle 任务里自动领取。
function bottleNormTime(v) {
  if (v === null || v === undefined || v === '') return 0;
  const now = Date.now();
  if (typeof v === 'string' && /[-/:]/.test(v)) {
    const t = Date.parse(v.replace(/-/g, '/'));
    if (Number.isFinite(t) && t >= now - 86400000 && t <= now + 3 * 86400000) return t;
    return 0;
  }
  let n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 0;
  // 倒计时秒数（小于一天且明显不是 epoch）：换算为可领时刻
  if (n < 172800) return now + n * 1000;
  if (n < 1e11) n *= 1000;
  if (n < now - 86400000 || n > now + 3 * 86400000) return 0;
  return n;
}
function bottleFmtTime(ts) {
  const d = new Date(ts), now = new Date();
  const hh = String(d.getHours()).padStart(2, '0'), mm = String(d.getMinutes()).padStart(2, '0');
  const sameDay = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const tmr = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  const isTmr = d.getFullYear() === tmr.getFullYear() && d.getMonth() === tmr.getMonth() && d.getDate() === tmr.getDate();
  return (sameDay ? '今日' : isTmr ? '明日' : (d.getMonth() + 1) + '/' + d.getDate() + ' ') + hh + ':' + mm;
}

function bottleDumpVo(name, obj) {
  // 全字段探针（递归3层），token 类打码防日志泄漏
  const seen = new Set();
  const walk = (o, d) => {
    if (!o || typeof o !== 'object') return o;
    if (seen.has(o)) return '[circular]';
    seen.add(o);
    if (d > 3) return Array.isArray(o) ? '[array len=' + o.length + ']' : '[object keys=' + Object.keys(o).join(',') + ']';
    if (Array.isArray(o)) return o.slice(0, 10).map(v => walk(v, d + 1));
    const out = {};
    for (const k of Object.keys(o)) {
      if (k === '__rawData') continue;
      out[k] = /token|cookie|sign/i.test(k) ? '[redacted]' : walk(o[k], d + 1);
    }
    return out;
  };
  try { console.log('[probe] bottle ' + name + '全字段: ' + JSON.stringify(walk(obj, 0)).slice(0, 2000)); } catch (e) {}
}
function bottleScan(info) {
  const AMT = ['bottle_amount','water_bag_amount','bag_amount','tomorrow_amount','next_day_amount','free_water_amount','stored_amount','store_amount','can_gain_amount','gain_amount','reward_amount','water_amount','amount','current_amount','stored_water','water_bag','bag_water','tomorrow_water','pending_amount','accumulated_amount','total_amount','value'];
  const TIME = ['next_available_time','available_time','can_gain_time','gain_time','draw_time','claim_time','unlock_time','next_gain_time','tomorrow_time','available_at','claim_at','expire_time','end_time','countdown','remain_time','remaining_time','left_time','wait_time','delay_time'];
  const root = (info && info.__rawData) || info;
  try { console.log('[probe] bottle SSR顶层键: ' + Object.keys(root || {}).join(',')); } catch (e) {}
  const cands = [], rejected = [], kwPaths = [], missionProbe = [];
  const stack = [[root, 'rawData', 0]];
  const seen = new Set();
  let nodes = 0;
  while (stack.length && nodes < 20000) {
    const [obj, path, depth] = stack.pop();
    if (!obj || typeof obj !== 'object' || seen.has(obj) || depth > 10) continue;
    seen.add(obj); nodes++;
    const keys = Object.keys(obj);
    const keyStr = (path + ' ' + keys.join(' ')).toLowerCase();
    // strong 只看路径本身，不看子键名：user_manor_info 含 bag 子键时曾误报其 water_amount（当前水滴）
    const strong = /bottle|water_bag|waterbag|reservoir|tomorrow|next_day|free_water|water_store|stored_water/.test(path.toLowerCase());
    if (strong && kwPaths.length < 20 && depth > 0) {
      const prim = {};
      for (const k of keys) { const v = obj[k]; if (v === null || typeof v !== 'object') prim[k] = v; }
      kwPaths.push(path + ' ' + JSON.stringify(prim).slice(0, 300));
    }
    let amt = 0, amtKey = '';
    for (const k of AMT) { const v = Number(obj[k]); if (Number.isFinite(v) && v > 0) { amt = v; amtKey = k; break; } }
    let claimAt = 0;
    for (const k of TIME) { const v = bottleNormTime(obj[k]); if (v) { claimAt = v; break; } }
    const ready = Number(obj.unified_status) === 300 ||
      (Number(obj.finished_count || 0) > Number(obj.drawed_count || 0) && Number(obj.finished_count || 0) > 0);
    let score = 0;
    if (strong) score += 5;
    if (/water/.test(keyStr)) score += 1;
    if (claimAt) score += 3;
    if (ready) score += 2;
    // 探针：mission_list 里明日到期/大额项打印全部原始字段，定位水滴瓶 mission
    if (/mission_list\.\d+$/.test(path)) {
      const exp = bottleNormTime(obj.expire_time) || bottleNormTime(obj.end_time);
      const tomorrow = new Date(); tomorrow.setHours(24, 0, 0, 0);
      if ((exp && exp <= tomorrow.getTime() + 86400000) || amt >= 100) {
        const prim = {};
        for (const k of keys) { const v = obj[k]; if (v === null || typeof v !== 'object') prim[k] = v; }
        missionProbe.push({ amt, line: path + ' ' + JSON.stringify(prim).slice(0, 600) });
      }
    }
    if (/user_manor_info$/.test(path)) {
      const prim = {};
      for (const k of keys) { const v = obj[k]; if (v === null || typeof v !== 'object') prim[k] = /token|cookie|sign/i.test(k) ? '[redacted]' : v; }
      console.log('[probe] bottle user_manor_info字段: ' + JSON.stringify(prim).slice(0, 600));
      console.log('[probe] bottle user_manor_info子键: ' + keys.filter(k => obj[k] && typeof obj[k] === 'object').join(','));
    }
    // SSR 无瓶字段、mission 明日项皆下单类：accumulate_water_vo 疑似储水，water_upper_limit_vo 疑似上限/瓶
    if (/\.accumulate_water_vo$/.test(path)) bottleDumpVo('accumulate_water_vo', obj);
    if (/\.water_upper_limit_vo$/.test(path)) bottleDumpVo('water_upper_limit_vo', obj);
    const mMission = /mission_list\.(\d+)/.exec(path);
    const mActivity = /activity_vo_map\.(\d+)/.exec(path);
    const genericAmt = ['water_amount','amount','current_amount','total_amount','value'].includes(amtKey);
    if (amt > 0 && path !== 'rawData' && !/user_manor_info$/.test(path) && !(genericAmt && !strong && !claimAt && !ready)) {
      if ((claimAt || ready || strong) && score >= 4) {
        cands.push({ amount: amt, claimAt, ready, score, path, amtKey,
          missionType: mMission ? Number(mMission[1]) : 0,
          activityId: mActivity ? Number(mActivity[1]) : 0 });
      } else if (strong || score >= 3) {
        rejected.push(path + ' amt=' + amt + '(' + amtKey + ') score=' + score + ' claimAt=' + claimAt + ' ready=' + ready);
      }
    }
    for (const k of keys) {
      if (k === '__rawData') continue;
      const v = obj[k];
      if (v && typeof v === 'object') stack.push([v, path + '.' + k, depth + 1]);
    }
  }
  for (const l of kwPaths) console.log('[probe] bottle 关键词路径: ' + l);
  for (const l of rejected.slice(0, 10)) console.log('[probe] bottle 被拒候选: ' + l);
  missionProbe.sort((a, b) => b.amt - a.amt);
  for (const m of missionProbe.slice(0, 15)) console.log('[probe] bottle mission明日项: ' + m.line);
  cands.sort((a, b) => b.score - a.score || b.amount - a.amount);
  console.log('[probe] bottle 扫描节点=' + nodes + ' 候选=' + cands.length + (cands[0] ? ' 最优=' + JSON.stringify(cands[0]) : ''));
  return cands[0] || null;
}
async function bottleProbeAndClaim(info, state, lines) {
  let b = bottleScan(info);
  if (b) {
    pset(K.bottle, JSON.stringify(Object.assign({ seenAt: Date.now() }, b)));
    console.log('[pdd_manor] bottle probe: ' + JSON.stringify(b));
  } else {
    try { b = JSON.parse(pget(K.bottle) || 'null'); } catch (e) { b = null; }
    // 清旧误报 saved：user_manor_info.water_amount 是当前水滴，不是水滴瓶
    if (b && (/user_manor_info$/.test(String(b.path || '')) || b.amtKey === 'water_amount')) {
      console.log('[pdd_manor] bottle probe: 清除旧误报 saved ' + JSON.stringify(b));
      pset(K.bottle, ''); b = null;
    }
    if (b) console.log('[pdd_manor] bottle probe: no field in SSR, using saved ' + JSON.stringify(b));
  }
  if (!b || !(b.amount > 0)) { lines.push('🍼 水滴瓶: 未探测到（浇水后下轮自动再探）'); return; }
  const due = b.ready || (b.claimAt && b.claimAt <= Date.now());
  if (!due) {
    lines.push('🍼 水滴瓶: ' + b.amount + 'g，' + (b.claimAt ? bottleFmtTime(b.claimAt) + '可领' : '待可领') + '（每小时自动探测领取）');
    return;
  }
  // 到点领取：mission 走 complete/gain -> complete，activity 走 common/water/gain
  const attempts = [];
  if (b.missionType) {
    attempts.push(['/manor/mission/complete/gain', { mission_type: b.missionType, gain_time: 1, no_reward: false, store_to_water_bag: false, extra_info_map: {} }]);
    attempts.push(['/manor/mission/complete', { mission_type: b.missionType, fun_id: 'wechat_app_home', store_to_water_bag: false }]);
  }
  if (b.activityId) {
    attempts.push(['/manor/common/water/gain', { fun_id: 'wechat_app_home', type: b.activityId, low_end_device: 'false', params: { operation_type: 1, operation_channel: 5 } }]);
  }
  if (!attempts.length) {
    lines.push('🍼 水滴瓶: ' + b.amount + 'g 已到领取时间，但未识别领取接口（路径 ' + (b.path || '?') + '），请手动领一次并反馈日志');
    return;
  }
  for (const [path, payload] of attempts) {
    try {
      await humanDelay(1500, 2500);
      const res = await manorPost(path, payload, state);
      const gained = Array.isArray(res.reward_list)
        ? res.reward_list.reduce((acc, r) => acc + Number(r.reward_amount || 0), 0)
        : Number(res.reward_amount || 0);
      if (res.success || res.result === true || gained > 0) {
        if (validWater(res.water_amount)) state.waterAmount = Number(res.water_amount);
        else if (gained > 0) state.waterAmount += gained;
        pset(K.bottle, '');
        lines.push('🍼 水滴瓶: 已领取 +' + (gained || b.amount) + 'g');
        return;
      }
      checkRisk(res, state);
      console.log('[pdd_manor] bottle claim ' + path + ' -> ' + JSON.stringify(res).slice(0, 200));
    } catch (e) {
      console.log('[pdd_manor] bottle claim err: ' + fmtErr(e));
    }
  }
  lines.push('🍼 水滴瓶: ' + b.amount + 'g 到点但领取未成功，下轮再试');
}

// ========================= 果园自动化流程 =========================

// 浇水（核心操作）：次数按水滴量算，单轮上限 waterTimes；10018 后仍浇但降速，浇水本身遇风控才停
async function doWatering(state, lines, opts) {
  const perCost = opts.perCost, minWater = opts.minWater;
  const cap = Math.max(0, opts.waterTimes - (state.wateredTotal || 0));
  const affordable = Math.floor(Math.max(0, state.waterAmount - minWater) / perCost);
  const planned = Math.min(cap, affordable);
  if (planned <= 0) {
    if (!opts.quiet) lines.push('ℹ️ 浇水: 剩余水滴 ' + state.waterAmount + 'g，保留阈值 ' + minWater + 'g');
    return 0;
  }
  let cnt = 0, err = '';
  for (let i = 0; i < planned; i++) {
    if (state.waterAmount - perCost < minWater) break;
    if (i > 0) await humanDelay(state.riskTripped ? 3000 : 1000, state.riskTripped ? 5000 : 3000);
    try {
      const wRes = await manorPost('/manor/water/cost', {
        screen_token: state.tubetoken || '',
        atw: i > 0,
        location_auth: false,
        last_stay_time: staySeconds(state),
        can_trigger_random_mission: false,
        product_scene: 0,
        minor: false,
        mission_type: 0,
        cost_water_amount: perCost,
        merge_cost: true,
        fun_id: 'wechat_app_home',
        lower_end_device: false,
        cost_water_competition_in_scene_icon: false,
        is_small_screen: true,
      }, state);
      if (wRes.error_code || wRes.error_msg) {
        err = String(wRes.error_msg || wRes.error_code);
        checkRisk(wRes, state);
        break;
      }
      cnt++;
      state.wateredTotal = (state.wateredTotal || 0) + 1;
      if (validWater(wRes.now_water_amount)) state.waterAmount = Number(wRes.now_water_amount);
      else state.waterAmount -= perCost;
      if (wRes.product) state.product = wRes.product;
    } catch (e) {
      err = fmtErr(e);
      break;
    }
  }
  if (cnt > 0) lines.push('🚿 浇水: ' + cnt + ' 次 (共 ' + (cnt * perCost) + 'g)');
  else if (err) lines.push('⚠️ 浇水受阻: ' + err);
  return cnt;
}

async function runManorFlows(state, lines, opts) {
  const bottleOnly = Boolean(opts && opts.bottleOnly);
  const claimMissions = pbool(K.claimMissions, CONF.claimMissions);
  const stealWater = pbool(K.stealWater, CONF.stealWater);
  const doBrowse = pbool(K.doBrowse, CONF.doBrowse);
  const waterTimes = pint(K.waterTimes, CONF.waterTimes);
  const perCost = pint(K.waterAmount, CONF.waterAmount) || 100;
  const minWater = pint(K.minWater, CONF.minWater);

  state.startTs = Date.now();
  state.riskTripped = false;
  state.act201802 = null;

  // 1) 获取 SSR 初始状态
  const info = await fetchGardenState(state);
  if (info && info.error_code === 'fetch_failed') { lines.push('⚠️ 果园页面请求失败: ' + info.error_msg + '（检查节点/分流，mobile.yangkeduo.com 需可达）'); return; }
  if (!info || info.error_code === 40001) {
    const errDesc = info && (info.error_msg || info.error_code) ? ' (' + (info.error_msg || info.error_code) + ')' : '';
    lines.push('⚠️ 登录态已失效' + errDesc + '，请在微信小程序重新打开一次多多果园');
    return;
  }

  if (info.uid) {
    state.uid = String(info.uid);
  }
  if (info.tubetoken) {
    state.tubetoken = info.tubetoken;
    pset(K.tubetoken, info.tubetoken);
  }
  state.waterAmount = validWater(info.water_amount) ? Number(info.water_amount) : 0;
  state.act201802 = (info.activity_vo_map && info.activity_vo_map['201802']) || null;
  let product = info.product || {};

  const uidMasked = info.uid ? String(info.uid).slice(0, 4) + '****' : (info.nick_name || '本机');
  lines.push('🌳 账号: ' + uidMasked + ' | 初始水滴: ' + state.waterAmount + 'g');
  await humanDelay(1500, 2500);

  // 水滴瓶探测+到点领取（领到的水可直接浇）；bottle 模式只做这一件事
  await bottleProbeAndClaim(info, state, lines);
  if (bottleOnly) {
    lines.push('🌱 结余水滴: ' + state.waterAmount + 'g');
    return;
  }

  // 浇水优先：先把存量水滴浇掉，后面任务触发风控也不影响浇水
  state.wateredTotal = 0;
  await doWatering(state, lines, { waterTimes, perCost, minWater });
  if (state.product) product = state.product;

  const c201802Summary = { count: 0, water: 0, browseDone: 0, browseWater: 0, browseDeferred: false, err: '' };

  // 2) 三餐领水 (37265) + 气泡领水 (200263)
  if (claimMissions) {
    const m37265 = info.mission_list && info.mission_list['37265'];
    let mealAttempted = false;
    if (m37265 && Number(m37265.finished_count || 0) < Number(m37265.max_count || 3)) {
      const nowSec = secondsSinceMidnight();
      const inPeriod = Array.isArray(m37265.periodList) && m37265.periodList.some(
        p => nowSec >= Number(p.start || 0) && nowSec <= Number(p.end || 0)
      );
      if (inPeriod) {
        mealAttempted = true;
        try {
          const mealRes = await manorPost('/manor/mission/complete', {
            mission_type: 37265,
            fun_id: 'wechat_app_home',
            store_to_water_bag: false,
            biz_ext_map: { bag_type: 1, already_complete_scan: false, is_ui_plus_complete: false },
          }, state);
          if (mealRes.result === true) {
            if (validWater(mealRes.water_amount)) state.waterAmount = Number(mealRes.water_amount);
            lines.push('🍚 三餐领水: +' + (mealRes.reward_amount || 0) + 'g');
          } else if (mealRes.error_msg || mealRes.error_code) {
            checkRisk(mealRes, state);
            lines.push('⚠️ 三餐领水: ' + (mealRes.error_msg || mealRes.error_code));
          }
        } catch (e) {
          lines.push('⚠️ 三餐领水异常: ' + fmtErr(e));
        }
        await humanDelay(2000, 3500);
      }
    }
    if (!mealAttempted) {
      lines.push('🍚 三餐领水: 非时段或本轮已领');
    }

    const act200263 = info.activity_vo_map && info.activity_vo_map['200263'];
    if (act200263 && Number(act200263.status) === 1) {
      try {
        const gainRes = await manorPost('/manor/common/water/gain', {
          fun_id: 'wechat_app_home',
          type: 200263,
          low_end_device: 'false',
          params: { operation_type: 1, operation_channel: 5 },
        }, state);
        if (gainRes.success) {
          if (validWater(gainRes.water_amount)) {
            state.waterAmount = Number(gainRes.water_amount);
          }
          const gained = (gainRes.reward_list || []).reduce((acc, r) => acc + Number(r.reward_amount || 0), 0);
          lines.push('💧 气泡领水: +' + gained + 'g');
        } else if (gainRes.error_msg || gainRes.error_code) {
          checkRisk(gainRes, state);
          lines.push('⚠️ 气泡领水: ' + (gainRes.error_msg || gainRes.error_code));
        }
      } catch (e) {
        lines.push('⚠️ 气泡领水异常: ' + fmtErr(e));
      }
      await humanDelay(2000, 3500);
    }

    // 3) 每日打卡(36069) + 免费化肥(37210) + 免费水滴(36155) + 储水罐(201763) + 其他达标任务
    const dailyParts = [];
    const nowEpoch = Math.floor(Date.now() / 1000);
    const ssrMissions = info.mission_list || {};

    const m36069 = ssrMissions['36069'];
    if (
      m36069 &&
      Number(m36069.finished_count || 0) < Number(m36069.max_count || 1) &&
      Number(m36069.unified_status) === 200
    ) {
      try {
        const res36069 = await manorPost('/manor/mission/complete', { mission_type: 36069 }, state);
        if (res36069.result === true) {
          if (validWater(res36069.water_amount)) state.waterAmount = Number(res36069.water_amount);
          dailyParts.push('打卡成功');
        } else if (checkRisk(res36069, state)) {
          dailyParts.push('打卡风控重试后仍受限');
        }
      } catch (e) {
        dailyParts.push('打卡异常');
      }
      await humanDelay(2000, 3500);
    }

    const m37210 = ssrMissions['37210'];
    if (
      m37210 &&
      Number(m37210.finished_count || 0) < Number(m37210.max_count || 3) &&
      Number(m37210.unified_status) === 200 &&
      Number(m37210.next_available_time || 0) <= nowEpoch
    ) {
      try {
        const res37210 = await manorPost('/manor/mission/complete/gain', {
          mission_type: 37210,
          gain_time: 1,
          no_reward: false,
          store_to_water_bag: false,
        }, state);
        if (Array.isArray(res37210.reward_list) && res37210.reward_list.length > 0) {
          if (validWater(res37210.water_amount)) state.waterAmount = Number(res37210.water_amount);
          const fertAmt = res37210.reward_list.reduce((acc, r) => acc + Number(r.reward_amount || 0), 0);
          dailyParts.push('免费化肥 +' + fertAmt);
        } else if (checkRisk(res37210, state)) {
          dailyParts.push('化肥风控重试后仍受限');
        }
      } catch (e) {
        dailyParts.push('化肥异常');
      }
      await humanDelay(2000, 3500);
    }

    const m36155 = ssrMissions['36155'];
    if (
      m36155 &&
      Number(m36155.finished_count || 0) < Number(m36155.max_count || 3) &&
      Number(m36155.unified_status) === 200 &&
      Number(m36155.next_available_time || 0) <= nowEpoch
    ) {
      try {
        const res36155 = await manorPost('/manor/mission/complete/gain', {
          mission_type: 36155,
          gain_time: 1,
          no_reward: false,
          store_to_water_bag: false,
          extra_info_map: {},
        }, state);
        if (checkRisk(res36155, state)) {
          dailyParts.push('领水滴风控重试后仍受限');
        } else if (Array.isArray(res36155.reward_list) && res36155.reward_list.length > 0) {
          if (validWater(res36155.water_amount)) state.waterAmount = Number(res36155.water_amount);
          const freeWater = res36155.reward_list.reduce((acc, r) => acc + Number(r.reward_amount || 0), 0);
          dailyParts.push('免费水滴 +' + freeWater + 'g');
        }
      } catch (e) {
        dailyParts.push('免费水滴异常');
      }
      await humanDelay(2000, 3500);
    }

    {
      try {
        const mRes = await manorPost('/manor/mission/list', {
          mission_types: [],
          source: 'WATER_LIST_ICON',
          activity_id_list: CONF.missionActivityIds,
          fun_id: 'wechat_app_home',
          lower_end_device: false,
        }, state);
        if (checkRisk(mRes, state)) {
          dailyParts.push('任务查询风控重试后仍受限，用初始任务列表继续领');
        }
        {
          // 储水罐 201763 任务（走 /manor/water/gain）
          const m201763 = (mRes.activity_vo_map && mRes.activity_vo_map['201763'] && mRes.activity_vo_map['201763'].mission_list) ||
            (info.activity_vo_map && info.activity_vo_map['201763'] && info.activity_vo_map['201763'].mission_list) ||
            {};
          let tankCnt = 0;
          let tankWater = 0;
          for (const mk of Object.keys(m201763)) {
            const mv = m201763[mk];
            const mType = Number(mk);
            if (!mv || !Number.isFinite(mType)) continue;
            const ready = Number(mv.unified_status) === 300 || Number(mv.finished_count || 0) > Number(mv.drawed_count || 0);
            if (!ready) continue;
            await humanDelay(2000, 3500);
            const g201763 = await manorPost('/manor/water/gain', {
              activity_id: 201763,
              mission_type: mType,
            }, state);
            if (checkRisk(g201763, state)) {
              dailyParts.push('储水罐风控重试后仍受限');
              continue;
            }
            if (Array.isArray(g201763.reward_list) && g201763.reward_list.length > 0) {
              tankCnt++;
              tankWater += g201763.reward_list.reduce((acc, r) => acc + Number(r.reward_amount || 0), 0);
              if (validWater(g201763.water_amount)) state.waterAmount = Number(g201763.water_amount);
            }
          }
          if (tankCnt > 0) {
            dailyParts.push('储水罐 ' + tankCnt + ' 项(+' + tankWater + ')');
          }

          // 其他已达标任务（跳过 201763 与 201802）
          const candidates = [];
          const collectFrom = map => {
            if (!map || typeof map !== 'object') return;
            for (const mk of Object.keys(map)) {
              const mv = map[mk];
              if (mv && Number(mv.finished_count || 0) > Number(mv.drawed_count || 0)) {
                if (!candidates.includes(Number(mk))) candidates.push(Number(mk));
              }
            }
          };
          collectFrom(mRes.mission_list);
          collectFrom(info.mission_list);
          if (mRes.activity_vo_map && typeof mRes.activity_vo_map === 'object') {
            for (const ak of Object.keys(mRes.activity_vo_map)) {
              if (ak === '201763' || ak === '201802') continue;
              const avo = mRes.activity_vo_map[ak];
              if (avo) collectFrom(avo.mission_list);
            }
          }

          let claimedCnt = 0;
          let claimedWater = 0;
          for (const mType of candidates) {
            if (!Number.isFinite(mType)) continue;
            await humanDelay(2000, 3500);
            const cRes = await manorPost('/manor/mission/complete', {
              mission_type: mType,
              fun_id: 'wechat_app_home',
              store_to_water_bag: false,
            }, state);
            if (checkRisk(cRes, state)) {
              dailyParts.push('达标任务风控重试后仍受限');
              continue;
            }
            if (cRes.result) {
              claimedCnt++;
              claimedWater += Number(cRes.reward_amount || 0);
              if (validWater(cRes.water_amount)) state.waterAmount = Number(cRes.water_amount);
            }
          }
          if (claimedCnt > 0) {
            dailyParts.push('达标任务 ' + claimedCnt + ' 项(+' + claimedWater + 'g)');
          }
        }
      } catch (e) {
        dailyParts.push('任务查询异常: ' + fmtErr(e));
      }
    }

    lines.push('🎁 每日任务: ' + (dailyParts.length ? dailyParts.join(' / ') : '暂无可领'));

    // 4) 闯关领水 (201802) - 浇水前先领已达标项
    await claim201802Ready(state, c201802Summary);
  }

  // 5) 任务领到的水再浇一轮（10018 后也浇，降速）
  await doWatering(state, lines, { waterTimes, perCost, minWater, quiet: true });
  if (state.product) product = state.product;
  if (claimMissions) {
    await claim201802Ready(state, c201802Summary);
  }

  // 6) 201802 可选浏览任务（单轮最多 1 项且受时间预算约束）
  if (claimMissions && doBrowse && state.act201802) {
    const subTasks = Array.isArray(state.act201802.sub_task_list) ? state.act201802.sub_task_list : [];
    const browseTask = subTasks.find(
      t => t && Number(t.gain_type) === 3 && Number(t.status) === 1 && Number(t.target_scan_second || 0) > 0 && Number(t.target_scan_second) <= 30
    );
    if (browseTask) {
      const elapsed = Date.now() - state.startTs;
      const withinBudget = Number(CONF.delayScale) === 0 || elapsed < CONF.browseTimeBudgetMs;
      if (withinBudget) {
        const targetSec = Number(browseTask.target_scan_second || 30);
        await humanDelay(targetSec * 1000 + 1500, targetSec * 1000 + 3000);
        try {
          const bRes = await manorPost('/manor/common/water/gain', {
            type: 201802,
            params: { taskId: browseTask.task_id, isFinalReward: false },
            page_sn: '11051',
          }, state);
          if (bRes.success) {
            if (validWater(bRes.water_amount)) state.waterAmount = Number(bRes.water_amount);
            const gained = (bRes.reward_list || []).reduce((acc, r) => acc + Number(r.reward_amount || 0), 0);
            c201802Summary.browseDone = 1;
            c201802Summary.browseWater = gained;
            await claim201802Ready(state, c201802Summary);
          } else if (checkRisk(bRes, state)) {
            c201802Summary.err = String(bRes.error_msg || bRes.error_code);
          }
        } catch (e) {
          c201802Summary.err = fmtErr(e);
        }
      } else {
        c201802Summary.browseDeferred = true;
      }
    }
  }
  if (claimMissions) {
    const cParts = [];
    if (c201802Summary.count > 0) {
      cParts.push('达标领奖 ' + c201802Summary.count + ' 项 (+' + c201802Summary.water + 'g)');
    }
    if (c201802Summary.browseDone > 0) {
      cParts.push('浏览任务 (+' + c201802Summary.browseWater + 'g)');
    } else if (c201802Summary.browseDeferred) {
      cParts.push('浏览任务留待下轮');
    }
    if (c201802Summary.err) {
      cParts.push('受阻: ' + c201802Summary.err);
    }
    if (cParts.length > 0) {
      lines.push('🏆 闯关领水: ' + cParts.join(' / '));
    }
  }

  // 7) 好友偷水（低频最多 2 位，10018 后降速重试继续）
  if (stealWater) {
    await humanDelay(2000, 3500);
    try {
      const fRes = await manorPost('/manor-query/friend/list/page', { page_num: 1 }, state);
      if (fRes.error_code || fRes.error_msg) {
        checkRisk(fRes, state);
        lines.push('⚠️ 好友偷水: ' + (fRes.error_msg || fRes.error_code));
      } else {
        const targets = (fRes.friend_list || []).filter(
          f => f && f.uid && f.steal_water_status && Number(f.steal_water_status.status) === 2
        );
        let stolenTotal = 0;
        let stolenCnt = 0;
        let stealRiskMsg = '';
        for (const friend of targets.slice(0, CONF.maxStealFriends)) {
          await humanDelay(2500, 4000);
          const sRes = await manorPost('/manor/steal/water', {
            friend_uid: friend.uid,
            dog_status: 1,
          }, state);
          if (sRes.error_code || sRes.error_msg) {
            if (checkRisk(sRes, state)) stealRiskMsg = String(sRes.error_msg || sRes.error_code);
            continue;
          }
          const gain = Number(sRes.steal_amount || sRes.real_steal_friend_water || 0);
          if (gain > 0) {
            stolenTotal += gain;
            stolenCnt++;
          }
          if (sRes.water_amount !== undefined && validWater(sRes.water_amount)) state.waterAmount = Number(sRes.water_amount);
          if (sRes.left_can_steal_count !== undefined && Number(sRes.left_can_steal_count) <= 0) break;
        }
        if (stolenCnt > 0) {
          lines.push('🌊 好友偷水: ' + stolenCnt + ' 位 (+' + stolenTotal + 'g)');
        } else if (stealRiskMsg) {
          lines.push('⚠️ 好友偷水: 风控重试后仍受限 (' + stealRiskMsg + ')');
        } else {
          lines.push('🌊 好友偷水: 暂无可偷好友');
        }
      }
    } catch (e) {
      lines.push('⚠️ 偷水异常: ' + fmtErr(e));
    }
  }

  // 8) 风控保护提示与当前进度汇总
  if (state.riskTripped) {
    lines.push('🛡️ 风控: 触发临时风控(10018)，已降速重试，偷水/任务/领水照常继续');
  }
  const cookieKeyCount = Object.keys(parseCookieStr(state.cookie)).length;
  if ((state.riskTripped || lines.some(l => l.includes('用户状态异常'))) && (cookieKeyCount < 3 || !state.antiToken)) {
    lines.push(
      '💡 提示: 当前仅保存了部分凭证(Cookie ' + cookieKeyCount + ' 项' +
      (state.antiToken ? '' : '，缺 anti-token') +
      ')，请在拼多多 App 重新打开多多果园并点一次浇水，捕获完整 Cookie 与风控头后重试'
    );
  }
  let lvInfo = '';
  if (product && product.level !== undefined) {
    const harvestVo = product.limited_time_harvesting_period_vo;
    if (harvestVo && Number(harvestVo.target_weight || 0) > 0) {
      lvInfo = 'Lv.' + product.level + ' (果重 ' + Number(harvestVo.current_weight || 0).toFixed(2) + '/' + Number(harvestVo.target_weight) + '斤)';
    } else {
      lvInfo = 'Lv.' + product.level + ' (' + (product.level_own_amount || 0) + '/' + (product.level_amount || 0) + ')';
    }
  }
  lines.push('🌱 结余水滴: ' + state.waterAmount + 'g' + (lvInfo ? ' | 进度: ' + lvInfo : ''));
}

// ========================= 钩子模式 =========================
function hookMain() {
  try {
    const url = ($request && $request.url) || '';
    const headers = ($request && $request.headers) || {};

    const ck = getHeader(headers, 'cookie') || '';
    const hdrToken = getHeader(headers, 'accesstoken') || getHeader(headers, 'pddaccesstoken') || getHeader(headers, 'x-pdd-accesstoken') || '';
    const anti = getHeader(headers, 'anti-token') || getHeader(headers, 'anti-content') || '';
    const ua = getHeader(headers, 'user-agent') || '';
    const prevAnti = pget(K.antiToken) || '';
    const capturedAnti = Boolean(anti && anti.length > 50);

    if (capturedAnti) {
      pset(K.antiToken, anti);
    }
    if (ua && /mobile\.yangkeduo\.com/.test(url)) {
      pset(K.ua, ua);
    }

    let tokenVal = extractCookieVal(ck, 'PDDAccessToken') || hdrToken;
    const existing = pget(K.cookie) || '';
    const prevToken = extractCookieVal(existing, 'PDDAccessToken');
    const prevKeyCount = Object.keys(parseCookieStr(existing)).length;
    const ckMap = parseCookieStr(ck);
    const ckKeyCount = Object.keys(ckMap).length;
    let merged = existing;
    let updated = false;

    if (ck && ckKeyCount > 0 && (ck.includes('PDDAccessToken=') || ck.includes('pdd_user_id=') || prevToken || /garden|manor/i.test(url))) {
      merged = mergeCookies(existing, ck.split(';'));
      updated = true;
    } else if (hdrToken) {
      merged = mergeCookies(existing, ['PDDAccessToken=' + hdrToken]);
      updated = true;
    }

    const mergedKeyCount = Object.keys(parseCookieStr(merged)).length;
    if (updated) {
      pset(K.cookie, merged);
      tokenVal = extractCookieVal(merged, 'PDDAccessToken') || tokenVal;
    }

    const upgradedToFullCookie = mergedKeyCount > prevKeyCount && mergedKeyCount >= 3;
    const newlyCapturedAnti = capturedAnti && !prevAnti;
    const newToken = Boolean(tokenVal && tokenVal !== prevToken);

    if (updated || capturedAnti) {
      console.log('[pdd_manor] hook: cookieKeys=' + mergedKeyCount + ', hasAntiToken=' + Boolean(capturedAnti || prevAnti));
    }

    const lastNotifyAt = Number(pget('pdd_manor_notify_at') || 0);
    if ((newToken || upgradedToFullCookie || newlyCapturedAnti || ((updated || capturedAnti) && Date.now() - lastNotifyAt > 600000)) && typeof $notify === 'function') {
      if (newToken) console.log('[pdd_manor] hook: captured new PDDAccessToken');
      pset('pdd_manor_notify_at', String(Date.now()));
      $notify('拼多多果园凭证', '已更新凭证', 'Cookie (' + mergedKeyCount + ' 项) 与风控参数已保存');
    }
    // QX 同类型重写只跑第一条：果园与打卡规则重叠，本脚本先跑时顺手写打卡凭证，避免打卡抓不到
    // QX 与 Loon 打卡状态键不同(pdd_qx_state_v1 / pdd_loon_state_v1)，两个都写，Loon 里果园先跑也能喂打卡
    try {
      if (tokenVal || capturedAnti) {
        const uidM = /[?&]pdduid=(\d+)/.exec(url);
        const uidV = (uidM && uidM[1] !== '0' ? uidM[1] : '') || extractCookieVal(merged, 'pdd_user_id');
        ['pdd_qx_state_v1', 'pdd_loon_state_v1'].forEach(function (stateKey) {
          const dk = JSON.parse(pget(stateKey) || '{}') || {};
          let dkDirty = false;
          if (tokenVal && dk.token !== tokenVal) { dk.token = tokenVal; dk.cookies = dk.cookies || {}; dk.cookies.PDDAccessToken = tokenVal; dkDirty = true; }
          if (uidV && dk.uid !== uidV) { dk.uid = uidV; dkDirty = true; }
          if (capturedAnti && dk.antiToken !== anti) { dk.antiToken = anti; dkDirty = true; }
          if (dkDirty) { dk.updatedAt = Date.now(); pset(stateKey, JSON.stringify(dk)); }
        });
      }
    } catch (e) {}

    if (tokenVal) {
      pset(K.legacyToken, tokenVal);
    }
  } catch (e) {
    console.log('[pdd_manor] hook err: ' + fmtErr(e));
  }
  $done({});
}

// ========================= 定时任务模式 =========================
async function cronMain() {
  console.log('[pdd_manor] cron start ' + todayStr() + ' version=' + SCRIPT_VERSION);
  let cookie = (pget(K.cookie) || '').trim();
  if (!cookie) {
    let fallback = (pget('pdd_access_token') || pget(K.legacyToken) || '').trim();
    if (!fallback) { try { const dk = JSON.parse(pget('pdd_qx_state_v1') || pget('pdd_loon_state_v1') || '{}') || {}; const m = Object.assign({}, dk.apiCookies || {}, dk.cookies || {}); if (dk.token) m.PDDAccessToken = dk.token; if (dk.uid && !m.pdd_user_id) m.pdd_user_id = dk.uid; if (m.PDDAccessToken) fallback = Object.keys(m).filter(k => m[k]).map(k => k + '=' + m[k]).join('; '); if (dk.antiToken && !pget(K.antiToken)) pset(K.antiToken, dk.antiToken); } catch (e) {} }
    if (fallback) {
      cookie = fallback.includes('=') ? fallback : 'PDDAccessToken=' + fallback;
      pset(K.cookie, cookie);
      console.log('[pdd_manor] hydrated cookie from saved AccessToken');
    }
  }
  if (!cookie) {
    const msg = '未捕获到 Cookie，请开启重写后在拼多多 App 打开一次「多多果园」';
    console.log('[pdd_manor] ' + msg);
    if (typeof $notify === 'function') $notify('拼多多多多果园', todayStr(), '❌ ' + msg);
    $done();
    return;
  }

  const state = {
    cookie,
    uid: extractCookieVal(cookie, 'pdd_user_id') || '',
    tubetoken: (pget(K.tubetoken) || '').trim(),
    antiToken: (pget(K.antiToken) || '').trim(),
    ua: (pget(K.ua) || '').trim() || CONF.defaultUa,
    waterAmount: 0,
  };
  const cookieKeyCount = Object.keys(parseCookieStr(cookie)).length;
  console.log('[pdd_manor] init: cookieKeys=' + cookieKeyCount + ', hasAntiToken=' + Boolean(state.antiToken) + ', hasUid=' + Boolean(state.uid));

  const __srcPath = (typeof $environment !== 'undefined' && $environment && $environment.sourcePath) || '';
  const bottleOnly = (typeof $argument !== 'undefined' && /bottle/.test(String($argument || ''))) || /#bottle(?:$|[&?])/.test(String(__srcPath));
  const lines = [];
  try {
    await runManorFlows(state, lines, { bottleOnly });
  } catch (e) {
    lines.push('⚠️ 执行异常: ' + fmtErr(e));
  }

  const summary = lines.join('\n——\n');
  console.log('[pdd_manor] cron done:\n' + summary);
  if (lines.length && typeof $notify === 'function') {
    $notify('拼多多多多果园', todayStr(), summary);
  }
  $done();
}

// ========================= 入口 =========================
if ((typeof $request !== 'undefined' && $request) || (typeof $response !== 'undefined' && $response)) {
  hookMain();
} else if (typeof $prefs !== 'undefined' && typeof $task !== 'undefined') {
  cronMain().catch(e => {
    console.log('[pdd_manor] fatal: ' + (e && e.stack ? e.stack : fmtErr(e)));
    if (typeof $notify === 'function') {
      $notify('拼多多多多果园', '执行异常', fmtErr(e));
    }
    $done();
  });
}

// 供本地 Node 测试使用
if (typeof module !== 'undefined') {
  module.exports = {
    CONF,
    extractRawData,
    mergeCookies,
    extractCookieVal,
    manorPost,
    runManorFlows,
    bottleScan,
    hookMain,
    cronMain,
    pget,
    pset,
  };
}
