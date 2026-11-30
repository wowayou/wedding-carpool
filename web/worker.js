// SPDX-License-Identifier: AGPL-3.0-or-later
// 拼车出行规划的 Cloudflare Worker：多个行程、编辑链接鉴权、实时同步与历史版本、高德接口代理、方案页。
// 计算在浏览器里跑（Pyodide，见 web/pyworker.js），这里只做转发、计数和存储。
//
// 绑定：ROOM（Durable Object，每个行程一个实例）、USAGE（Durable Object，全站计数）、
//       DATA（KV：方案页、高德配额标记）、ASSETS（静态文件 dist/）
// 密钥：AMAP_KEY（站长的高德 Key）、ACCESS_CODE（站长口令，只用于登录管理页，不能当邀请码）
// 可选变量：TRIP_DAILY_LIMIT（用公共额度的行程每天的高德调用上限）、OWNER_DAILY_LIMIT（站长 Key 全站每天上限）、
//          OWNER_MONTHLY_LBS_BUDGET / OWNER_MONTHLY_SEARCH_BUDGET（站长 Key 每月的路线测距类、搜索类预算）

import pkg from '../package.json' with { type: 'json' }; // 版本号：/api/env 返回，页脚和更新记录也用它

// 只放行计算用到的高德接口
const AMAP_PATHS = new Set([
  '/v3/geocode/geo', '/v3/geocode/regeo', '/v5/place/text', '/v5/place/around', '/v5/place/polygon',
  '/v3/distance', '/v3/direction/driving', '/v3/direction/transit/integrated',
]);
const ID_RE = /^[a-z2-9]{10}$/; // 行程 id
const MAX_CONFIG_BYTES = 100 * 1024;
const MAX_PAGE_BYTES = 2 * 1024 * 1024;
const HISTORY_LIMIT = 100; // 每个行程保留的历史版本数
const HISTORY_MERGE_MS = 2 * 60 * 1000; // 同一个人 2 分钟内的连续保存合并成一个历史版本
const DEFAULT_TRIP_DAILY_LIMIT = 1500;
const DEFAULT_OWNER_DAILY_LIMIT = 4000;
// 站长 Key 每月预算，按高德的两类分别记；比高德的免费额度留一点余量。高德没有查剩余额度的接口，只能自己计数
const DEFAULT_OWNER_MONTHLY_BUDGET = { lbs: 140000, search: 4500 };
const DAILY_KEEP_DAYS = 35; // 每天的用量只保留这么久（月累计要用到整个自然月）
const DAILY_SHOW_DAYS = 30; // 管理页显示近多少天
// 流量统计（只记按天汇总的次数，不记 IP、完整 URL，不用 Cookie）
const STATS_PREFIX = 'st:'; // 每天一条记录：st:YYYY-MM-DD
const STATS_KEEP_DAYS = 35;
const STATS_SHOW_DAYS = 30;
const STATS_VALUE_CAP = 50; // 来源域名、from 参数、页面路径，每天每类最多记这么多个不同值，其余计入「其他」
const STATS_OTHER = '其他';
// 爬虫按 UA 归类，从上到下第一条命中的算；要增减爬虫改这张表（最后一类「other」兜底，不用动）
const BOT_RULES = [
  ['googlebot', /googlebot|googleother|google-inspectiontool|storebot-google|adsbot-google|apis-google/i],
  ['bingbot', /bingbot|msnbot|bingpreview/i],
  ['baiduspider', /baiduspider/i],
  ['bytespider', /bytespider/i],
  ['gptbot', /gptbot|chatgpt-user|oai-searchbot/i],
  ['claudebot', /claudebot|claude-web|claude-user|claude-searchbot|anthropic-ai/i],
  ['perplexitybot', /perplexitybot|perplexity-user/i],
  ['other', /bot\b|crawl|spider|slurp|scrapy|headlesschrome|python-requests|python-urllib|aiohttp|curl\/|wget\/|go-http-client|java\/|okhttp|libwww|node-fetch|axios|facebookexternalhit|embedly|linkpreview/i],
];
const BOT_NAMES = new Set(BOT_RULES.map(([name]) => name));
// 页面访问只统计这些路径（/guide/*、/for/* 只算存在的页面，见 route）
const PAGE_PATH_RE = /^\/(?:|demo|try|guide(?:\/[a-z0-9-]+)?|for\/[a-z0-9-]+|privacy|about)$/;
const CREATE_PER_IP_PER_DAY = 10;
// 数据保留期：出行日期后 60 天、最后一次编辑后 180 天，取较晚的那个；到期由行程实例的定时任务删除。
// 出行日期取去程日期和（开了返程时的）返程日期里较晚的那天：只规划返程、或返程在去程之后很久时，不能按去程日期早早删掉
const RETAIN_AFTER_TRAVEL_MS = 60 * 86400e3;
const RETAIN_IDLE_MS = 180 * 86400e3;
const SHARE_ATTEMPTS_PER_HOUR = 200; // 方案页访问口令每个方案页每小时的总上限（各来源合计）
const EDIT_CODE_TRIES_PER_HOUR = 10; // 编辑口令每个行程最近一小时内最多试错 10 次（滑动窗口）
const SHARE_ATTEMPTS_PER_IP_PER_HOUR = 10; // 方案页访问口令：同一来源每页每小时最多试 10 次（另有每页总上限，见 SHARE_ATTEMPTS_PER_HOUR）
const SHARE_CODE_MIN = 4; // 方案页访问口令最短 4 个字符
const SAVES_PER_MINUTE = 60; // 每个行程每分钟最多保存 60 次（正常自动保存远低于此），防一个行程刷爆存储写入额度
const PUBLISHES_PER_HOUR = 30; // 每个行程每小时最多发布 30 次方案页（KV 每天只有 1000 次免费写入）
const MAX_SOCKETS_PER_TRIP = 30; // 每个行程最多同时 30 个实时连接
const MAX_WS_MESSAGE = 2048; // 实时连接的单条消息上限（只用于在线名单和正在编辑的格子）
const RETAIN_TRAVEL_CAP_MS = 730 * 86400e3; // 出行日期再远，按它算的保留期最多到最后编辑后 2 年
const EDIT_CODE_LENGTH = [4, 20];
// 管理页登录：同一 IP 15 分钟内最多试错 5 次，全站每小时最多试错 30 次；会话令牌 24 小时过期
const ADMIN_FAILS_PER_IP = 5, ADMIN_IP_WINDOW_MS = 15 * 60e3;
const ADMIN_FAILS_GLOBAL = 30, ADMIN_GLOBAL_WINDOW_MS = 3600e3;
const ADMIN_SESSION_SECONDS = 86400;
const ADMIN_OPS_LIMIT = 50; // 管理操作记录保留条数
const TRACKED_TRIPS_LIMIT = 200; // 最近用过公共额度的行程，最多记这么多个
const OWNER_RESERVE_RATIO = 0.8; // 公共额度用过八成后，当天还没用过公共额度的行程不再分配，留给已经在算的
const INVITE_CREATING_MS = 60e3; // 刚领了邀请码名额、还在初始化的行程，这么久之内核对名额时不算「已不在」
const CREATE_PER_DAY = 200;
// 成功结果在 Cloudflare 节点上短期缓存，只为短时间内不重复调用，最长 1 小时；行车时间和路线跟路况走，20 分钟
const CACHE_SECONDS = { '/v3/distance': 1200, '/v3/direction/driving': 1200 };
const CACHE_MAX_SECONDS = 3600;
const BATCH_LIMIT = 40; // 免费套餐单次请求最多 50 个子请求
const AMAP_QPS = 3; // 高德个人 Key 的每秒调用上限按 3 算
const QUOTA_RE = /DAILY_QUERY_OVER_LIMIT|QUOTA_PLAN_RUN_OUT|SERVICE_EXPIRED/;
// 高德按类别分别给配额：搜索类（关键字、周边、多边形搜索）比路线、测距、地理编码少得多，用完了互不影响
const SEARCH_PATHS = new Set(['/v5/place/text', '/v5/place/around', '/v5/place/polygon']);
const quotaClass = (path) => (SEARCH_PATHS.has(path) ? 'search' : 'lbs');
const QPS_RE = /QPS|TOO_FREQUENT/;
const EMPTY_CONFIG = { venue: { name: '' }, options: { max_detour_min: 30, max_stops: 2 }, stations: [], people: [] };

const QUOTA_CLASSES = ['lbs', 'search'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const beijingDay = (now = Date.now()) => new Date(now + 8 * 3600e3).toISOString().slice(0, 10);
const DAY_MS = 86400e3;

function nextBeijingMidnight(now = Date.now()) {
  const day = 86400e3, offset = 8 * 3600e3;
  return (Math.floor((now + offset) / day) + 1) * day - offset;
}

function json(data, status = 200, headers = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...headers },
  });
}

class HttpError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

async function sha256(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// 常数时间比较：两边先哈希成等长，再逐字节比（运行时有 timingSafeEqual 就直接用）
async function safeEqual(a, b) {
  const digest = async (text) => new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text)));
  const [x, y] = await Promise.all([digest(String(a)), digest(String(b))]);
  if (typeof crypto.subtle.timingSafeEqual === 'function') return crypto.subtle.timingSafeEqual(x, y);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function randomId(length) {
  const alphabet = 'abcdefghijkmnpqrstuvwxyz23456789';
  return [...crypto.getRandomValues(new Uint8Array(length))].map((b) => alphabet[b % alphabet.length]).join('');
}

async function readJson(request, limit) {
  const text = await request.text();
  if (text.length > limit) throw new HttpError(413, '内容太大');
  try { return JSON.parse(text || '{}'); } catch { throw new HttpError(400, '请求格式不对'); }
}

// 来源 IP 只用于按天计数限速：加盐（站点密钥）并按北京时间日期轮换后取哈希，存下来的值不能反推 IP，也不能跨天关联
const ipHashOf = (request, env) => sha256(`${env.IP_SALT || env.ACCESS_CODE || 'carpool'}:${beijingDay()}:${request.headers.get('cf-connecting-ip') || 'unknown'}`);

function getCookie(request, name) {
  const cookie = request.headers.get('cookie') || '';
  return cookie.split(/;\s*/).find((c) => c.startsWith(`${name}=`))?.slice(name.length + 1) || '';
}

const limitOf = (env, name, fallback) => Number(env[name]) || fallback;
const roomOf = (env, id) => env.ROOM.get(env.ROOM.idFromName(id));
const usageOf = (env) => env.USAGE.get(env.USAGE.idFromName('global'));
// auth：{ key, code }，编辑密钥和编辑口令哈希（来自 Cookie），由 Worker 填写，不能让客户端自己带
// INTERNAL_HEADER 标记「Worker 自己发起的内部请求」：转发客户端请求时会删掉同名请求头，行程实例的内部接口没有它一律拒绝
const INTERNAL_HEADER = 'x-carpool-internal';
const internal = (path, body, auth) => new Request(`https://internal${path}`, {
  method: body === undefined ? 'GET' : 'POST',
  headers: { [INTERNAL_HEADER]: '1', ...(auth === undefined ? {} : { 'x-trip-key': auth.key, 'x-trip-code': auth.code || '' }) },
  body: body === undefined ? undefined : JSON.stringify(body),
});
// 客户端请求能直接转给行程实例的路径（其余内部接口只能由 Worker 自己调用）：方法 + 路径
const FORWARDABLE = [
  ['GET', /^\/config$/], ['POST', /^\/config$/], ['GET', /^\/sync$/],
  ['GET', /^\/history$/], ['GET', /^\/history\/\d+$/], ['POST', /^\/restore$/], ['POST', /^\/rename$/],
];
// 行程实例里只接受内部请求的路径
const ROOM_INTERNAL_ONLY = new Set(['/init', '/exists', '/auth', '/published', '/share', '/rotate', '/edit-code', '/amap-take', '/amap-refund', '/set-own-mode', '/scrub', '/delete']);
const SCRUB_BATCH_LIMIT = 40; // 一次最多清理的实例数：免费套餐每次请求的子请求上限是 50，每个实例占一次
const TRIP_MODES = new Set(['owner', 'own']);

// ---------- 流量统计：写入 Usage 实例，不拖慢响应 ----------

// 后台写一条统计事件：用 ctx.waitUntil，页面响应不等它；写失败只记日志，不影响页面
function track(env, ctx, event) {
  const job = Promise.resolve().then(() => usageOf(env).fetch(internal('/hit', event))).catch((err) => console.error('统计写入失败', err));
  ctx?.waitUntil?.(job);
}

function botOf(request) {
  const ua = request.headers.get('user-agent') || '';
  if (!ua) return 'other'; // 不带 UA 的不是正常浏览器
  return BOT_RULES.find(([, re]) => re.test(ua))?.[0] || null;
}

// 外站来源的域名（不记完整地址）；站内跳转、没有 Referer、解析不了都返回 null
function referrerHost(request, url) {
  try {
    const host = new URL(request.headers.get('referer') || '').hostname.toLowerCase().replace(/^www\./, '');
    const own = url.hostname.toLowerCase().replace(/^www\./, '');
    if (host === own || host.endsWith(`.${own}`) || !/^[a-z0-9.-]{1,60}$/.test(host)) return null;
    return host;
  } catch { return null; }
}

// 页面访问：只算 GET 且文件存在（200）的页面；爬虫单独计，不算页面访问；人要求 Accept 含 html
// 来源（Referer 域名、?from=）只在首页记
async function servePage(request, env, url, ctx) {
  const res = await env.ASSETS.fetch(request);
  if (request.method !== 'GET' || res.status !== 200) return res;
  const bot = botOf(request);
  if (bot) {
    track(env, ctx, { kind: 'bot', bot });
  } else if (/html/i.test(request.headers.get('accept') || '')) {
    const path = url.pathname.length > 1 ? url.pathname.replace(/\/$/, '') : '/';
    const event = { kind: 'page', path };
    if (path === '/') {
      const from = (url.searchParams.get('from') || '').toLowerCase();
      if (/^[a-z0-9-]{1,24}$/.test(from)) event.from = from;
      const ref = referrerHost(request, url);
      if (ref) event.ref = ref;
    }
    track(env, ctx, event);
  }
  return res;
}

// ---------- 新建行程 ----------

const tripNameOf = (body) => String(body.name || '').trim().slice(0, 60) || '未命名行程';

async function createTrip(request, env, ctx) {
  const body = await readJson(request, 4096);
  const name = tripNameOf(body);
  let mode;
  const code = String(body.code || '').trim();
  if (code) {
    mode = 'owner'; // 邀请码：用站点的公共额度（站长口令只能登录管理页，不能当邀请码）
  } else if (body.own === true) {
    mode = 'own'; // 自己的 Key：Key 只在用户的浏览器里，请求里带了 amapKey 也不读
  } else {
    return json({ error: '要么填邀请码，要么选用自己的高德 Key' }, 400);
  }
  // 先过新建限速（暂停新建、单个来源每天、全站每天），再验邀请码
  const usage = usageOf(env);
  const gate = await usage.fetch(internal('/create', { ip: await ipHashOf(request, env) }));
  if (!gate.ok) return gate;
  const refund = () => usage.fetch(internal('/create-refund', {})); // 没建成：退还全站名额（单个来源的计数保留，用来限制乱试）
  const id = randomId(10), key = randomId(24);
  let invite = null, tripLimit = null;
  if (code) {
    // 邀请码：检查有效、未过期、没用满，并占一个名额
    const res = await usage.fetch(internal('/invite-use', { code, tripId: id }));
    if (!res.ok) { await refund(); await sleep(800); return res; } // 拖慢猜邀请码
    ({ invite, tripLimit } = await res.json());
  }
  await roomOf(env, id).fetch(internal('/init', { id, name, mode, invite, tripLimit, keyHash: await sha256(key) }));
  track(env, ctx, { kind: 'create', source: code ? 'invite' : 'own' });
  return json({ id, key, url: `/t/${id}#k=${key}` });
}

// 站长在管理页用公共额度新建行程：仍算进全站每天新建总数，不受单 IP 限制，也不受「暂停新建」影响
async function adminCreateTrip(request, env, ctx) {
  const name = tripNameOf(await readJson(request, 1024));
  const gate = await usageOf(env).fetch(internal('/create', { ip: null, admin: true }));
  if (!gate.ok) return gate;
  const id = randomId(10), key = randomId(24);
  await roomOf(env, id).fetch(internal('/init', { id, name, mode: 'owner', invite: null, tripLimit: null, keyHash: await sha256(key) }));
  await usageOf(env).fetch(internal('/admin-log', { op: '用公共额度新建行程', target: id }));
  track(env, ctx, { kind: 'create', source: 'admin' });
  return json({ id, key, url: `/t/${id}#k=${key}` });
}

// ---------- 管理页：站长口令登录，管理邀请码、看用量、应急开关 ----------

const statusCacheKey = (url) => new Request(`${url.origin}/api/status`);

async function adminApi(request, env, url, ctx) {
  const sub = url.pathname.slice('/api/admin'.length);
  if (!env.ACCESS_CODE) return json({ error: '这个站点没有设置站长口令' }, 404);
  const usage = usageOf(env);
  const secure = url.protocol === 'https:' ? ' Secure;' : '';
  const cookie = (value, maxAge) => `adm=${value}; Path=/api/admin; HttpOnly;${secure} SameSite=Strict; Max-Age=${maxAge}`;
  if (sub === '/login' && request.method === 'POST') {
    const { code = '' } = await readJson(request, 1024);
    const ip = await ipHashOf(request, env);
    // 先记一次尝试再比较口令（同一次调用里检查加记录，并发也不会多放行）；口令对了在 /admin-login 里退还
    const gate = await usage.fetch(internal('/admin-attempt', { ip }));
    if (!gate.ok) return gate;
    if (!(await safeEqual(code, env.ACCESS_CODE))) {
      await sleep(800);
      return json({ error: '口令不对' }, 401);
    }
    // 登录成功发随机令牌；服务端只存令牌的哈希和过期时间
    const token = randomId(32);
    await usage.fetch(internal('/admin-login', { hash: await sha256(token), expiresAt: Date.now() + ADMIN_SESSION_SECONDS * 1000, ip }));
    return json({ ok: true }, 200, { 'set-cookie': cookie(token, ADMIN_SESSION_SECONDS) });
  }
  const token = getCookie(request, 'adm');
  const checked = token ? await usage.fetch(internal('/admin-check', { hash: await sha256(token) })) : null;
  if (!checked?.ok) return json({ error: '需要站长口令' }, 401);
  const post = request.method === 'POST';
  if (sub === '/stats') {
    return usage.fetch(internal('/stats', {
      ownerLimit: limitOf(env, 'OWNER_DAILY_LIMIT', DEFAULT_OWNER_DAILY_LIMIT), budgets: budgetsOf(env),
    }));
  }
  if (sub === '/logout-all' && post) {
    const res = await usage.fetch(internal('/admin-logout-all', {}));
    return json(await res.json(), 200, { 'set-cookie': cookie('', 0) });
  }
  if (sub === '/trips' && post) return adminCreateTrip(request, env, ctx);
  if (sub === '/invites' && post) return usage.fetch(internal('/invite-create', await readJson(request, 2048)));
  if (sub === '/invites/disable-all' && post) return usage.fetch(internal('/invite-disable-all', {}));
  if (sub === '/flags' && post) {
    const res = await usage.fetch(internal('/flags', await readJson(request, 1024)));
    await globalThis.caches?.default?.delete(statusCacheKey(url)); // 公开状态马上跟着变
    return res;
  }
  const one = sub.match(/^\/invites\/([a-z2-9]{8})$/);
  if (one && post) return usage.fetch(internal('/invite-update', { code: one[1], ...(await readJson(request, 1024)) }));
  if (sub === '/scrub-keys' && post) { // 一次性清理 3.15 以前存下的自带 Key（脚本 web/scrub-old-keys.mjs 调用）
    const { ids } = await readJson(request, 8 * 1024);
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > SCRUB_BATCH_LIMIT) return json({ error: `ids 要是数组，一次 1 到 ${SCRUB_BATCH_LIMIT} 个` }, 400);
    if (!ids.every((id) => typeof id === 'string' && /^[0-9a-f]{64}$/.test(id))) return json({ error: 'ids 里每个都要是 64 位十六进制的实例 id' }, 400);
    let exists = 0, scrubbed = 0;
    for (const id of ids) {
      const res = await env.ROOM.get(env.ROOM.idFromString(id)).fetch(internal('/scrub', {}));
      const r = await res.json();
      if (r.exists) exists += 1;
      if (r.scrubbed) scrubbed += 1;
    }
    await usage.fetch(internal('/admin-log', { op: '清理旧的自带 Key', target: `清掉 ${scrubbed} 个 / 查了 ${ids.length} 个` }));
    return json({ checked: ids.length, exists, scrubbed });
  }
  const block = sub.match(/^\/trip-block\/([a-z2-9]{10})$/);
  if (block && post) return usage.fetch(internal('/trip-block', { id: block[1], ...(await readJson(request, 1024)) }));
  return json({ error: 'not found' }, 404);
}

const budgetsOf = (env) => ({
  lbs: limitOf(env, 'OWNER_MONTHLY_LBS_BUDGET', DEFAULT_OWNER_MONTHLY_BUDGET.lbs),
  search: limitOf(env, 'OWNER_MONTHLY_SEARCH_BUDGET', DEFAULT_OWNER_MONTHLY_BUDGET.search),
});

// 公开的额度状态：只有粗粒度信息，不含行程、邀请码；在节点上缓存 60 秒，免得每次打开首页都去问全站计数
async function publicStatus(env, url) {
  const cache = globalThis.caches?.default; // 只在 Cloudflare 上有
  const hit = cache && (await cache.match(statusCacheKey(url)));
  if (hit) return hit;
  const res = await usageOf(env).fetch(internal('/public-status', {
    ownerLimit: limitOf(env, 'OWNER_DAILY_LIMIT', DEFAULT_OWNER_DAILY_LIMIT), budgets: budgetsOf(env),
  }));
  const out = json(await res.json(), 200, { 'cache-control': 'public, max-age=60' });
  if (cache) await cache.put(statusCacheKey(url), out.clone());
  return out;
}

// ---------- 行程内的接口 ----------

const tripCookie = (name, id, value, secure, maxAge = 7776000) => `${name}_${id}=${value}; Path=/api/t/${id}; HttpOnly;${secure} SameSite=Lax; Max-Age=${maxAge}`;

async function tripApi(request, env, url, id, sub, ctx) {
  const room = roomOf(env, id);
  const secure = url.protocol === 'https:' ? ' Secure;' : '';
  if (sub === '/session' && request.method === 'POST') {
    // 用编辑链接里的密钥（设了编辑口令的还要口令）换 Cookie，只对这个行程路径生效（WebSocket 也会带上）
    const { key = '', code = '' } = await readJson(request, 1024);
    const res = await room.fetch(internal('/auth', { code: String(code) }, { key: String(key) }));
    if (!res.ok) { if (res.status !== 404) await sleep(500); return res; } // 拖慢猜密钥和口令（行程已不存在的不用拖）
    const { editCodeHash, ...info } = await res.json();
    const out = json(info, 200, { 'set-cookie': tripCookie('tk', id, key, secure) });
    if (editCodeHash) out.headers.append('set-cookie', tripCookie('tc', id, editCodeHash, secure));
    return out;
  }
  const key = getCookie(request, `tk_${id}`);
  if (!key) return json({ error: '需要用编辑链接打开', status: '0', info: 'UNAUTHORIZED' }, 401);
  const auth = { key, code: getCookie(request, `tc_${id}`) };
  if (request.headers.get('upgrade') === 'websocket' && request.headers.get('origin') !== url.origin) {
    return json({ error: '只接受本站发起的连接' }, 403); // 防止其他网站借用户的 Cookie 建立同步连接
  }
  if (sub === '/amap-batch' || sub.startsWith('/amap/')) return tripAmap(request, env, url, room, auth, sub);
  if (sub === '/page' && request.method === 'POST') return publishPage(request, env, url, room, auth, ctx);
  if (sub === '/share' && request.method === 'POST') return shareSettings(request, env, room, auth);
  if (sub === '/rotate-key' && request.method === 'POST') return rotateKey(request, env, url, room, auth, id);
  if (sub === '/edit-code' && request.method === 'POST') return editCodeSettings(request, room, secure, auth, id);
  if (sub === '/own-mode' && request.method === 'POST') { // 改用自己的高德 Key：公共额度用完时可以接着算；Key 只在浏览器里，这里只改模式
    return room.fetch(internal('/set-own-mode', {}, auth));
  }
  if (sub === '/delete' && request.method === 'POST') {
    const res = await room.fetch(internal('/delete', {}, auth));
    if (res.ok) {
      const { shareId } = await res.clone().json();
      if (shareId) await env.DATA.delete(`page:${shareId}`);
    }
    return res;
  }
  // 其余只有白名单里的（配置、同步、历史、恢复、改名）交给行程实例；init、amap-take 这类内部接口不能从外面到达
  if (!FORWARDABLE.some(([method, re]) => method === request.method && re.test(sub))) return json({ error: 'not found' }, 404);
  let forward;
  if (request.method === 'POST') { // 按实际读到的字节数限制大小（只看 Content-Length 会被分块上传绕过）
    const text = await request.text();
    if (new TextEncoder().encode(text).length > MAX_CONFIG_BYTES) return json({ error: '内容太大' }, 413);
    forward = new Request(`https://internal${sub}${url.search}`, { method: 'POST', headers: request.headers, body: text });
  } else {
    forward = new Request(`https://internal${sub}${url.search}`, request);
  }
  forward.headers.delete(INTERNAL_HEADER); // 客户端不能冒充内部请求
  forward.headers.set('x-trip-key', auth.key);
  forward.headers.set('x-trip-code', auth.code); // 总是覆盖，不接受客户端自己带的
  return room.fetch(forward);
}

// 方案页存在 KV：键是方案页自己的 id（不是行程 id，可以单独作废），口令哈希放在元数据里，过期时间跟着行程保留期走
const pageOptions = (share) => ({
  metadata: { codeHash: share.codeHash || null },
  expiration: Math.floor((share.deadline + 86400e3) / 1000),
});

async function publishPage(request, env, url, room, auth, ctx) {
  const { html } = await readJson(request, MAX_PAGE_BYTES);
  if (typeof html !== 'string' || !html.startsWith('<!doctype html>')) return json({ error: '方案页内容不对' }, 400);
  const res = await room.fetch(internal('/published', {}, auth)); // 先鉴权并记下发布时间
  if (!res.ok) return res;
  const share = await res.json();
  await env.DATA.put(`page:${share.shareId}`, html, pageOptions(share));
  track(env, ctx, { kind: 'publish' });
  return json({ share: share.public });
}

async function shareSettings(request, env, room, auth) {
  const body = await readJson(request, 1024);
  const res = await room.fetch(internal('/share', body, auth));
  if (!res.ok) return res;
  const share = await res.json();
  if (share.action === 'stop') {
    await env.DATA.delete(`page:${share.shareId}`);
  } else {
    const from = share.oldShareId || share.shareId;
    const { value, metadata } = await env.DATA.getWithMetadata(`page:${from}`);
    if (value !== null && value !== undefined) {
      await env.DATA.put(`page:${share.shareId}`, value, pageOptions(share));
      if (share.oldShareId) await env.DATA.delete(`page:${share.oldShareId}`);
    } else if (metadata) {
      await env.DATA.delete(`page:${from}`);
    }
  }
  return json({ share: share.public });
}

async function rotateKey(request, env, url, room, auth, id) {
  const { clientId = '' } = await readJson(request, 1024);
  const next = randomId(24);
  const res = await room.fetch(internal('/rotate', { keyHash: await sha256(next), clientId }, auth));
  if (!res.ok) return res;
  const secure = url.protocol === 'https:' ? ' Secure;' : '';
  return json({ key: next, url: `/t/${id}#k=${next}` }, 200, { 'set-cookie': tripCookie('tk', id, next, secure) }); // 编辑口令不受影响
}

// 设置或清除编辑口令（空字符串表示清除）；发起人拿到新的口令 Cookie，其他在线连接由行程实例断开
async function editCodeSettings(request, room, secure, auth, id) {
  const { code = '', client_id: clientId = '' } = await readJson(request, 1024);
  const res = await room.fetch(internal('/edit-code', { code: String(code), clientId }, auth));
  if (!res.ok) return res;
  const { editCodeHash } = await res.json();
  return json({ editCode: Boolean(editCodeHash) }, 200, {
    'set-cookie': editCodeHash ? tripCookie('tc', id, editCodeHash, secure) : tripCookie('tc', id, '', secure, 0),
  });
}

// Worker 自己生成的简单页面（口令页、方案页 404）：引用 /design.css（构建时由 web/design.css 生成），类名用 c- 前缀。
// design.css 不存在或加载失败时，页面自带的这段最小样式兜底，保证能看；兜底放在 <link> 前面，design.css 的同名规则会覆盖它
const FALLBACK_CSS = `:root{color-scheme:light dark;--bg:#f7f4ee;--surface:#fff;--line:#e5ddd0;--line-strong:#cfc4b3;--ink:#221e1a;--ink-2:#5a5148;--accent:#b4442c;--on-accent:#fff;--danger:#b91c1c}
@media (prefers-color-scheme:dark){:root{--bg:#161412;--surface:#1f1c19;--line:#35302a;--line-strong:#4a443c;--ink:#efe9e1;--ink-2:#bdb4a8;--accent:#e47a5f;--on-accent:#1a0f0b;--danger:#f87171}}
body{margin:0;min-height:100vh;display:grid;place-items:center;background:var(--bg);color:var(--ink);font:15px/1.65 -apple-system,"PingFang SC","HarmonyOS Sans SC","Microsoft YaHei","Noto Sans CJK SC",system-ui,sans-serif}
.wc-box{width:min(420px,88vw)}.c-card{background:var(--surface);border:1px solid var(--line);border-radius:12px;padding:24px}
h1{font-size:18px;line-height:1.3;margin:0 0 8px}p,li{color:var(--ink-2);font-size:14px}ul{padding-left:1.2em;margin:8px 0 16px}
.c-input{width:100%;box-sizing:border-box;font:inherit;padding:8px 10px;border:1px solid var(--line-strong);border-radius:8px;background:var(--surface);color:var(--ink)}
.c-btn{display:inline-block;box-sizing:border-box;font:inherit;padding:8px 16px;border:0;border-radius:8px;background:var(--accent);color:var(--on-accent);text-decoration:none;cursor:pointer}
.c-btn-block{width:100%;margin-top:12px;text-align:center}.c-field-error{color:var(--danger);min-height:1.4em;margin:6px 0 0;font-size:14px}`;

function simplePage(title, body, status) {
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex"><title>${title}</title>
<style>${FALLBACK_CSS}</style><link rel="stylesheet" href="/design.css"></head>
<body><main class="wc-box">${body}</main></body></html>`;
  return new Response(html, { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex' } });
}

// 方案页不存在：可能还没发布、已停止分享、换了新链接，或行程已删除、到期
function sharePageGone() {
  return simplePage('找不到这个方案页', `<div class="c-card"><h1>找不到这个方案页</h1>
<p>可能的原因：</p><ul><li>链接没复制完整，或有错字</li><li>发起人还没有发布方案页</li><li>发起人已经停止分享，或换了新的链接</li><li>行程已经删除或到期，方案页跟着自动删除了</li></ul>
<p>可以问一下发给你链接的人要最新的链接。</p><a class="c-btn c-btn-primary c-btn-block" href="/">回到首页</a></div>`, 404);
}

// 方案页：有访问口令的先要口令；口令对了发一个只对这个方案页路径有效的 Cookie
function codePage(id, message, status) {
  return simplePage('输入访问口令', `<form class="c-card" method="post" action="/p/${id}"><h1>这个出行方案设了访问口令</h1><p>口令由发起人设置，问一下发给你链接的人。</p>
<input class="c-input" name="code" autocomplete="off" autofocus required><div class="c-field-error err">${message}</div><button class="c-btn c-btn-primary c-btn-block">查看方案</button></form>`, status);
}

// 方案页的 HTML 是编辑者的浏览器生成后上传的，不能当作本站的可信代码：放进沙箱（独立的匿名来源），
// 读不到本站的 localStorage（里面有编辑链接）和 Cookie；只放行内嵌的脚本和样式，不能发请求、不能提交表单。
// 地图（v3.16 起）画在 iframe 里：frame-src 只放本站，嵌的是 /map/share（只用不带底图的画法，不加载高德；方案页自己不放行任何外部脚本）。
// 旧方案页（3.16 以前发布的）HTML 里还是 Leaflet：脚本、样式、瓦片都被这套策略拦下，页面里「Leaflet 没加载就把地图那块藏起来」的老逻辑生效，
// 所以旧方案页不显示地图，其余照常；重新发布一次就有新地图。
const SHARE_CSP = [
  'sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals allow-top-navigation-by-user-activation',
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: https://carpool.eigentime.org', // 后一个是站点图标
  "frame-src 'self'",
  "connect-src 'none'", "form-action 'none'", "base-uri 'none'", "frame-ancestors 'none'",
].join('; ');

async function sharePage(request, env, url, id, ctx) {
  const { value: html, metadata } = await env.DATA.getWithMetadata(`page:${id}`);
  if (html === null || html === undefined) {
    return sharePageGone();
  }
  const codeHash = metadata?.codeHash;
  if (codeHash && request.method === 'POST') {
    const gate = await usageOf(env).fetch(internal('/share-attempt', { id, ip: await ipHashOf(request, env) }));
    if (!gate.ok) return codePage(id, '试得太多了，请一小时后再试', 429);
    const form = await request.formData().catch(() => null);
    const code = String(form?.get('code') || '').trim();
    if ((await sha256(`${id}:${code}`)) !== codeHash) {
      await sleep(800);
      return codePage(id, '口令不对', 401);
    }
    const secure = url.protocol === 'https:' ? ' Secure;' : '';
    return new Response(null, { status: 303, headers: {
      location: `/p/${id}`, 'set-cookie': `pc_${id}=${codeHash}; Path=/p/${id}; HttpOnly;${secure} SameSite=Lax; Max-Age=2592000`,
    } });
  }
  if (codeHash && getCookie(request, `pc_${id}`) !== codeHash) return codePage(id, '', 401);
  if (request.method === 'GET' && !botOf(request)) track(env, ctx, { kind: 'shareView' }); // 方案页被打开
  return new Response(html, {
    headers: {
      'content-type': 'text/html; charset=utf-8', 'cache-control': 'private, no-cache', 'x-robots-tag': 'noindex',
      'content-security-policy': SHARE_CSP, 'x-content-type-options': 'nosniff', 'referrer-policy': 'strict-origin',
    },
  });
}

// ---------- 地图页面（v3.16）----------

// /map 用高德 JS API，要放开 unsafe-eval（实测不放开地图加载不完），所以单独成一个页面，只有它用这套宽松的策略；
// 编辑页、示例页、方案页自己的策略不放宽，用 iframe 嵌它。取值依据：docs/v3.16-plan.md 第四节
const MAP_CSP = [
  "default-src 'none'",
  "script-src 'self' https://webapi.amap.com https://jsapi-service.amap.com https://restapi.amap.com https://vdata.amap.com 'wasm-unsafe-eval' 'unsafe-eval'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob: https://*.amap.com https://*.is.autonavi.com",
  "connect-src 'self' https://*.amap.com",
  "base-uri 'none'", "form-action 'none'",
].join('; ');

// /map/share：方案页嵌的，只用不带底图的画法（只画点、线、标签、图例，自己的脚本和样式），不加载高德，所以什么都不放行：
// 没有高德的域名、没有 unsafe-eval，也没有图片和网络请求。取值依据：docs/v3.16-plan.md 切片 4
const MAP_SHARE_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "base-uri 'none'", "form-action 'none'",
].join('; ');

// /map：编辑页、试玩、示例页嵌，加 frame-ancestors 'self'（别的网站嵌不了）。页面里的 Key 是 env.AMAP_JS_KEY（不是秘密，
// 靠高德控制台的域名白名单限制），没设就填空，地图页面改用不带底图的画法。
// /map/share：方案页嵌。方案页在 CSP 沙箱里，来源是 null，加不了 frame-ancestors（写 'self' 也不匹配），也不带 X-Frame-Options，
// 任何人都能直接打开或嵌入。不填 Key（env.AMAP_JS_KEY 设了也不填），没有东西可借，所以不检查 Referer
async function mapPage(request, env, url, share) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method not allowed' }, 405);
  const res = await env.ASSETS.fetch(new Request(new URL('/map', url)));
  if (res.status !== 200) return res;
  const key = !share && /^[0-9A-Za-z]{16,64}$/.test(env.AMAP_JS_KEY || '') ? env.AMAP_JS_KEY : ''; // 只放行字母数字，免得变量里的怪字符破坏页面
  const html = (await res.text()).replace(/<meta name="amap-js-key" content="[^"]*">/, `<meta name="amap-js-key" content="${key}">`);
  const headers = {
    'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-robots-tag': 'noindex',
    'content-security-policy': share ? MAP_SHARE_CSP : `${MAP_CSP}; frame-ancestors 'self'`,
  };
  if (!share) headers['x-frame-options'] = 'SAMEORIGIN';
  return new Response(request.method === 'HEAD' ? null : html, { headers });
}

// ---------- 高德代理 ----------

const cacheKeyOf = (origin, path, query) => {
  const params = new URLSearchParams(query);
  params.delete('key');
  return new Request(`${origin}/__amap_cache${path}?${params}`);
};

async function fromCache(origin, path, query) {
  const cache = globalThis.caches?.default; // 只在 Cloudflare 上有；自定义域名下才生效
  const hit = cache && (await cache.match(cacheKeyOf(origin, path, query)));
  return hit ? hit.json() : null;
}

async function fetchAmap(origin, item, apiKey, quotaKey, env) { // quotaKey：这个 Key 这一类接口的配额标记
  const params = new URLSearchParams(item.query);
  params.set('key', apiKey);
  let data;
  try {
    data = JSON.parse(await (await fetch(`https://restapi.amap.com${item.path}?${params}`)).text());
  } catch (err) {
    return { status: '0', info: 'NETWORK_ERROR', error: `连不上高德：${err.message}` };
  }
  if (QUOTA_RE.test(String(data.info || ''))) {
    const until = nextBeijingMidnight();
    await env.DATA.put(quotaKey, String(until), { expiration: Math.floor(until / 1000) + 3600 }); // 过了次日零点就没用了，自动删除
  } else if (String(data.status) === '1' && globalThis.caches?.default) {
    await caches.default.put(cacheKeyOf(origin, item.path, item.query), new Response(JSON.stringify(data), {
      headers: { 'content-type': 'application/json', 'cache-control': `max-age=${CACHE_SECONDS[item.path] ?? CACHE_MAX_SECONDS}` },
    }));
  }
  return data;
}

// 站长 Key（公共额度）拿不到时的提示；文案都含「额度」，编辑页靠它弹出「改用自己的 Key」
const CLASS_LABEL = { lbs: '路线和测距', search: '地点搜索' };
function ownerLimitError(reason, cls) {
  const own = '改用自己的高德 Key 能马上继续';
  const errors = {
    INVITE_DISABLED: '建这个行程用的邀请码已停用，不能再用站点的公共额度；改用自己的高德 Key 就能继续',
    INVITE_DAILY_LIMIT: `建这个行程用的邀请码，今天的公共额度合计用完了（名下所有行程一起算）；${own}，或者明天再来`,
    OWNER_RESERVED: '站点今天的公共额度快用完了，剩下的优先留给已经在算的行程；改用自己的高德 Key 能马上继续，或者明天再来',
    PUBLIC_PAUSED: `站点暂时停用了公共额度；${own}`,
    TRIP_BLOCKED: `这个行程的公共额度被停用了；${own}`,
    MONTHLY_BUDGET: `站点这个月「${CLASS_LABEL[cls]}」的公共额度已用完；${own}，或者下个月再来`,
  };
  const info = errors[reason] ? reason : 'OWNER_DAILY_LIMIT';
  return { status: '0', info, error: errors[reason] || '站点今天共用的高德额度已用完。明天再试，或者改用自己的高德 Key' };
}

async function tripAmap(request, env, url, room, auth, sub) {
  let items;
  const single = sub.startsWith('/amap/');
  if (single) {
    items = [{ path: sub.slice('/amap'.length), query: url.search.slice(1) }];
  } else {
    const { requests } = await readJson(request, 200 * 1024);
    if (!Array.isArray(requests)) return json({ error: '请求格式不对：requests 要是数组' }, 400);
    if (requests.length > BATCH_LIMIT) return json({ error: `一次最多 ${BATCH_LIMIT} 个请求` }, 400);
    items = requests.map((r) => (r && typeof r === 'object' ? { path: String(r.path), query: String(r.query ?? '') } : { path: '', query: '' }));
  }
  // 查询参数：不允许自带 key（任何大小写），去掉会改变返回格式或签名的参数（返回一律是 JSON）
  const STRIP = new Set(['callback', 'output', 'sig']);
  const paramProblem = (query) => [...new URLSearchParams(query).keys()].some((k) => k.toLowerCase() === 'key');
  for (const r of items) {
    const params = new URLSearchParams(r.query);
    for (const k of [...params.keys()]) if (STRIP.has(k.toLowerCase())) params.delete(k);
    r.query = params.toString();
  }
  const results = items.map((r) => (!AMAP_PATHS.has(r.path) ? { status: '0', info: 'PATH_NOT_ALLOWED' }
    : paramProblem(r.query) ? { status: '0', info: 'PARAM_NOT_ALLOWED' } : null));
  await Promise.all(items.map(async (r, i) => { if (!results[i]) results[i] = await fromCache(url.origin, r.path, r.query); }));
  const misses = results.map((r, i) => (r === null ? i : -1)).filter((i) => i >= 0);

  // 鉴权，并按行程的每日上限领取调用次数（缓存命中不算）
  const grant = await room.fetch(internal('/amap-take', {
    n: misses.length,
    limit: limitOf(env, 'TRIP_DAILY_LIMIT', DEFAULT_TRIP_DAILY_LIMIT),
  }, auth));
  if (!grant.ok) return grant;
  const { granted: tripGranted, limit: tripLimit, usedBefore, invite, tripId, createdAt } = await grant.json();
  const tripLimitError = { status: '0', info: 'TRIP_DAILY_LIMIT', error: `这个行程今天的高德调用已到上限（${tripLimit} 次），明天再试` };
  const apiKey = env.AMAP_KEY;
  const keyHash = (await sha256(apiKey || '')).slice(0, 16);
  const quotaKeyOf = (i) => `amap_quota_until:${keyHash}:${quotaClass(items[i].path)}`; // 按 Key 和接口类别记，互不影响
  const blockedOf = (i) => ({
    status: '0', info: 'DAILY_QUERY_OVER_LIMIT', infocode: '10003',
    error: quotaClass(items[i].path) === 'search'
      ? '高德的地点搜索配额已用完（搜索类配额比路线类少得多），北京时间零点前不再搜索；已经定好位置的地点，计算行车时间不受影响'
      : '高德今日配额已用完，北京时间零点前不再调用',
  });
  const spent = new Set(); // 已经用完配额的类别
  const checked = new Set(); // 每一类的配额标记只读一次（一批最多 40 个请求，标记只有两个）
  for (const i of misses) {
    const cls = quotaClass(items[i].path);
    if (checked.has(cls)) continue;
    checked.add(cls);
    if (Date.now() < (Number(await env.DATA.get(quotaKeyOf(i))) || 0)) spent.add(cls);
  }
  const open = misses.filter((i) => !spent.has(quotaClass(items[i].path)));
  for (const i of misses) if (spent.has(quotaClass(items[i].path))) results[i] = blockedOf(i);
  for (const i of open.slice(tripGranted)) results[i] = tripLimitError;
  let todo = open.slice(0, tripGranted);
  if (todo.length) { // 走代理的一律是公共额度，全部护栏都要过（宁可拦错，不能放过）
    // 站长 Key：按类别向全站计数领取（每日总上限、每月预算、应急开关都在那边判断）
    const want = { lbs: 0, search: 0 };
    for (const i of todo) want[quotaClass(items[i].path)] += 1;
    const res = await usageOf(env).fetch(internal('/owner-take', {
      want, limit: limitOf(env, 'OWNER_DAILY_LIMIT', DEFAULT_OWNER_DAILY_LIMIT), budgets: budgetsOf(env),
      tripLimit: limitOf(env, 'TRIP_DAILY_LIMIT', DEFAULT_TRIP_DAILY_LIMIT), invite, fresh: usedBefore === 0, tripId, createdAt,
    }));
    const { granted: ownerGranted, reasons } = await res.json();
    const given = { lbs: 0, search: 0 };
    const before = todo.length;
    todo = todo.filter((i) => {
      const cls = quotaClass(items[i].path);
      if (given[cls] < ownerGranted[cls]) { given[cls] += 1; return true; }
      results[i] = ownerLimitError(reasons[cls], cls);
      return false;
    });
    // 公共额度没给的，行程当天的计数也退回去（不然暂停或全站用满时，行程自己的额度会被白白扣掉）
    if (todo.length < before) await room.fetch(internal('/amap-refund', { n: before - todo.length }, auth));
  }
  // 没命中缓存的按每秒 AMAP_QPS 个发；被限流的等一会儿再试一次
  for (const round of [0, 1]) {
    if (round) {
      todo = todo.filter((i) => QPS_RE.test(String(results[i].info || '')) && !spent.has(quotaClass(items[i].path)));
      if (todo.length) await sleep(1000);
    }
    const queue = [...todo];
    while (queue.length) {
      const started = Date.now();
      const wave = queue.splice(0, AMAP_QPS);
      const out = await Promise.all(wave.map((i) => fetchAmap(url.origin, items[i], apiKey, quotaKeyOf(i), env)));
      wave.forEach((i, j) => {
        results[i] = out[j];
        if (QUOTA_RE.test(String(out[j].info || ''))) spent.add(quotaClass(items[i].path));
      });
      for (let q = queue.length - 1; q >= 0; q--) { // 配额用完：同一类的剩下的不再请求
        const i = queue[q];
        if (spent.has(quotaClass(items[i].path))) { results[i] = blockedOf(i); queue.splice(q, 1); }
      }
      if (queue.length) await sleep(Math.max(0, 1000 - (Date.now() - started)));
    }
  }
  if (!single) return json({ results });
  const [data] = results;
  return json(data, data.info === 'PATH_NOT_ALLOWED' ? 403 : data.info === 'NETWORK_ERROR' ? 502 : 200);
}

// ---------- 每个行程一个实例：配置、版本、历史、在线名单 ----------

export class ConfigRoom {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // 客户端心跳由运行时直接回复，不唤醒实例
    if (typeof WebSocketRequestResponsePair !== 'undefined') {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  get storage() { return this.ctx.storage; }

  // 同一个行程的请求逐个处理：读 meta、算哈希、读请求体之间有 await，并发时另一个请求可能插进来，
  // 用旧的 meta 写回去会盖掉别人的改动（比如重置编辑链接后的新密钥被并发的改名盖回旧的）。实时同步连接不排队
  exclusive(fn) {
    const run = (this.queue || Promise.resolve()).then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (ROOM_INTERNAL_ONLY.has(path) && request.headers.get(INTERNAL_HEADER) !== '1') return json({ error: 'not found' }, 404);
    return path === '/sync' ? this.handle(request) : this.exclusive(() => this.handle(request));
  }

  // 每分钟、每小时这类限频只放在实例内存里（不额外写存储）；实例被回收后重新计，够用
  overLimit(name, windowMs, max) {
    const now = Date.now();
    this.windows ||= {};
    const list = (this.windows[name] || []).filter((t) => now - t < windowMs);
    if (list.length >= max) { this.windows[name] = list; return true; }
    list.push(now);
    this.windows[name] = list;
    return false;
  }

  async handle(request) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === '/init') return this.init(await request.json());
    const meta = await this.storage.get('meta');
    const staleKey = Boolean(meta && 'amapKey' in meta);
    if (meta && 'amapKey' in meta) { // 3.15 以前存下的自己的 Key：收到任何请求都删掉（懒删除）
      delete meta.amapKey;
      await this.storage.put('meta', meta);
    }
    // 全站计数核对邀请码名额时问：这个行程还在不在、是不是还用这个邀请码的公共额度（不用密钥，只回答这两件事）
    if (path === '/exists') return json({ exists: Boolean(meta), invite: meta && meta.mode !== 'own' ? meta.invite || null : null });
    // 管理接口的一次性清理（scrub-keys）用：上面的懒删除已经清掉了，这里只回报这次有没有清；行程不存在也回答
    if (path === '/scrub') return json({ exists: Boolean(meta), scrubbed: staleKey });
    if (!meta) { // 行程已删除或到期：和「密钥不对」分开，让编辑页能提示。行程 id 是 10 位随机串，说出「存在与否」不会帮人猜到什么
      return json({ error: '这个行程已经删除或到期', status: '0', info: 'TRIP_GONE' }, 404);
    }
    if (meta.keyHash !== (await sha256(request.headers.get('x-trip-key') || ''))) {
      return json({ error: '编辑链接无效或已失效', status: '0', info: 'UNAUTHORIZED' }, 401);
    }
    if (path !== '/auth' && meta.editCodeHash && request.headers.get('x-trip-code') !== meta.editCodeHash) {
      // 设了编辑口令：Cookie 里的口令哈希也要对（包括实时同步连接）
      return json({ error: '需要输入编辑口令', status: '0', info: 'EDIT_CODE_REQUIRED' }, 401);
    }
    if (!meta.shareId && meta.pageAt) { // v3 之前发布过的行程：方案页沿用 /p/<行程 id>，重新发布时更新的还是大家手里的那个链接
      meta.shareId = meta.id;
      await this.storage.put('meta', meta);
    }
    const body = request.method === 'POST' ? await request.json().catch(() => ({})) : null;
    if (path === '/auth') return this.auth(meta, body);
    if (path === '/sync') return this.connect(request);
    if (path === '/config' && request.method === 'GET') return this.read(meta);
    if (path === '/config') {
      if (this.overLimit('save', 60e3, SAVES_PER_MINUTE)) return json({ error: '保存得太频繁了，稍等一下再试' }, 429);
      return this.save(body);
    }
    if (path === '/history') return json({ history: [...((await this.storage.get('hindex')) || [])].reverse() });
    const version = path.match(/^\/history\/(\d+)$/)?.[1];
    if (version) {
      const config = await this.storage.get(`h:${version}`);
      return config ? json({ version: Number(version), config }) : json({ error: '这个版本已经不在历史里了' }, 404);
    }
    if (path === '/restore') return this.restore(body);
    if (path === '/rename') return this.rename(meta, body);
    if (path === '/published') {
      if (this.overLimit('publish', 3600e3, PUBLISHES_PER_HOUR)) return json({ error: `每小时最多发布 ${PUBLISHES_PER_HOUR} 次方案页，稍后再试` }, 429);
      meta.shareId ||= randomId(10);
      meta.pageAt = Date.now();
      await this.storage.put('meta', meta);
      return this.shareReply(meta, {});
    }
    if (path === '/share') {
      meta.shareId ||= randomId(10);
      const extra = { action: body.action };
      if (body.action === 'code') {
        const code = String(body.code || '').trim().slice(0, 20);
        if (code && code.length < SHARE_CODE_MIN) return json({ error: `访问口令至少 ${SHARE_CODE_MIN} 个字符` }, 400);
        meta.shareCode = code || null;
      }
      if (body.action === 'stop') meta.pageAt = null;
      if (body.action === 'new-link') { extra.oldShareId = meta.shareId; meta.shareId = randomId(10); }
      await this.storage.put('meta', meta);
      return this.shareReply(meta, extra);
    }
    if (path === '/rotate') {
      // 换编辑密钥：旧链接和旧 Cookie 立即失效；除发起人外，已连着的实时连接都断开
      meta.keyHash = body.keyHash;
      await this.storage.put('meta', meta);
      this.kickOthers(body.clientId, 4001, 'key rotated');
      return json({ ok: true });
    }
    if (path === '/edit-code') return this.setEditCode(meta, body);
    if (path === '/amap-take') return this.take(meta, body);
    if (path === '/amap-refund') { // 公共额度没给的那部分，退回行程当天的计数
      const today = beijingDay();
      const usage = await this.storage.get('usage');
      if (usage?.day === today) await this.storage.put('usage', { day: today, count: Math.max(0, usage.count - (Number(body.n) || 0)) });
      return json({ ok: true });
    }
    if (path === '/set-own-mode') {
      meta.mode = 'own';
      await this.storage.put('meta', meta);
      await this.storage.delete('usage'); // 之前的用量算在公共额度上，改用自己的 Key 后不再经过这里
      await this.tellUsage('/invite-release', { id: meta.id }); // 不再用公共额度，还回邀请码的名额
      this.broadcast({ type: 'meta', name: meta.name, mode: 'own' });
      return json({ mode: 'own' });
    }
    if (path === '/delete') {
      if (request.method !== 'POST') return json({ error: 'not found' }, 404);
      this.broadcast({ type: 'deleted' });
      if (meta.shareId) await this.env.DATA.delete(`page:${meta.shareId}`); // 方案页在实例里就删，不依赖外层
      await this.storage.deleteAlarm?.();
      await this.storage.deleteAll(); // 配置、历史、用量都清掉；实例没有数据后由平台回收
      await this.forget(meta.id);
      return json({ deleted: true, shareId: meta.shareId || null });
    }
    return json({ error: 'not found' }, 404);
  }

  // 用编辑密钥换会话（密钥已在 fetch 里验过）；设了编辑口令的还要口令，每小时最多试错 EDIT_CODE_TRIES_PER_HOUR 次
  async auth(meta, { code = '' }) {
    if (meta.editCodeHash) {
      code = String(code).trim();
      if (!code) return json({ error: '这个行程设了编辑口令，请输入', status: '0', info: 'EDIT_CODE_REQUIRED' }, 401);
      const now = Date.now();
      const saved = await this.storage.get('codeTries');
      const tries = (Array.isArray(saved) ? saved : []).filter((t) => now - t < 3600e3); // 最近一小时内的试错
      if (tries.length >= EDIT_CODE_TRIES_PER_HOUR) {
        const wait = Math.ceil((tries[0] + 3600e3 - now) / 60e3);
        return json({ error: `试错太多了，请 ${wait} 分钟后再试`, status: '0', info: 'TOO_MANY_TRIES' }, 429);
      }
      if ((await sha256(`${meta.id}:edit:${code}`)) !== meta.editCodeHash) {
        await this.storage.put('codeTries', [...tries, now]);
        return json({ error: '编辑口令不对', status: '0', info: 'EDIT_CODE_WRONG' }, 401);
      }
    }
    return json({ name: meta.name, mode: meta.mode, editCodeHash: meta.editCodeHash || null });
  }

  // 设置或清除编辑口令；设置后除发起人外的在线连接都断开（关闭码 4003），要重新输入口令
  async setEditCode(meta, { code = '', clientId = '' }) {
    code = String(code).trim();
    const [min, max] = EDIT_CODE_LENGTH;
    if (code && (code.length < min || code.length > max)) return json({ error: `编辑口令要 ${min} 到 ${max} 个字符` }, 400);
    meta.editCodeHash = code ? await sha256(`${meta.id}:edit:${code}`) : null;
    await this.storage.put('meta', meta);
    await this.storage.delete('codeTries');
    if (code) this.kickOthers(clientId, 4003, 'edit code changed');
    return json({ editCodeHash: meta.editCodeHash });
  }

  kickOthers(clientId, code, reason) {
    for (const ws of this.ctx.getWebSockets()) {
      if ((ws.deserializeAttachment() || {}).clientId !== clientId) {
        try { ws.close(code, reason); } catch { /* 已经断了 */ }
      }
    }
  }

  async init({ id, name, mode, keyHash, invite = null, tripLimit = null }) {
    if (await this.storage.get('meta')) return json({ error: '行程已存在' }, 409);
    const limitOk = tripLimit === null || (Number.isInteger(tripLimit) && tripLimit > 0 && tripLimit <= 100000);
    if (!TRIP_MODES.has(mode) || !/^[0-9a-f]{64}$/.test(String(keyHash)) || !limitOk) {
      return json({ error: '行程参数不对' }, 400);
    }
    const now = Date.now();
    const meta = { id, name, mode, keyHash, invite, tripLimit, createdAt: now, pageAt: null, shareId: randomId(10), shareCode: null };
    await this.storage.put('meta', meta);
    await this.storage.put('state', { config: structuredClone(EMPTY_CONFIG), version: 1, at: now, author: '' });
    await this.schedule(meta, EMPTY_CONFIG, now);
    return json({ ok: true });
  }

  // ---- 方案页 ----
  async shareReply(meta, extra) {
    const state = await this.storage.get('state');
    const codeHash = meta.shareCode ? await sha256(`${meta.shareId}:${meta.shareCode}`) : null;
    const share = { url: meta.pageAt ? `/p/${meta.shareId}` : null, at: meta.pageAt, code: meta.shareCode || '' };
    this.broadcast({ type: 'share', share });
    return json({ shareId: meta.shareId, codeHash, deadline: this.deadlineOf(state.config, state.at), public: share, ...extra });
  }

  // ---- 数据保留期 ----
  deadlineOf(config, lastEdit) {
    // 去程和返程日期各自解析成北京时间当天零点，取能解析的里最晚的；去程日期照旧算进去，所以保留期只会比旧规则长
    const dayOf = (text) => {
      const m = String(text || '').match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})/);
      return m ? Date.UTC(+m[1], +m[2] - 1, +m[3]) - 8 * 3600e3 : NaN;
    };
    const days = [dayOf(config?.options?.travel_date), config?.return?.enabled ? dayOf(config.return.date) : NaN].filter(Number.isFinite);
    const travel = days.length ? Math.max(...days) : NaN;
    const byTravel = Number.isFinite(travel) ? Math.min(travel + RETAIN_AFTER_TRAVEL_MS, lastEdit + RETAIN_TRAVEL_CAP_MS) : 0; // 出行日期填得再远也有上限
    return Math.max(byTravel, lastEdit + RETAIN_IDLE_MS);
  }

  async schedule(meta, config, lastEdit) {
    const deadline = this.deadlineOf(config, lastEdit);
    if (meta.deadline && Math.abs(deadline - meta.deadline) < 12 * 3600e3) return; // 变化不大就不重设，省写入
    meta.deadline = deadline;
    await this.storage.put('meta', meta);
    await this.storage.setAlarm(deadline);
  }

  // 通知全站计数；失败只记日志（邀请码名额满时，全站计数会自己核对一遍，见 Usage 的 /invite-use）
  async tellUsage(path, body) {
    try { await this.env.USAGE.get(this.env.USAGE.idFromName('global')).fetch(internal(path, body)); }
    catch (err) { console.error('通知全站计数失败', err); }
  }

  // 行程删除或到期后，全站计数里「最近用过公共额度的行程」去掉它，邀请码的名额也还回去
  forget(id) { return this.tellUsage('/trip-forget', { id }); }

  alarm() { return this.exclusive(() => this.expire()); }

  async expire() {
    const meta = await this.storage.get('meta');
    const state = await this.storage.get('state');
    if (!meta || !state) return;
    const deadline = this.deadlineOf(state.config, state.at);
    if (Date.now() < deadline) { // 期间又有人编辑过或改了出行日期：顺延
      meta.deadline = deadline;
      await this.storage.put('meta', meta);
      await this.storage.setAlarm(deadline);
      return;
    }
    if (meta.shareId) await this.env.DATA.delete(`page:${meta.shareId}`);
    this.broadcast({ type: 'deleted' });
    await this.storage.deleteAll();
    await this.forget(meta.id);
  }

  async read(meta) {
    const state = await this.storage.get('state');
    const usage = await this.storage.get('usage');
    if (!meta.deadline) await this.schedule(meta, state.config, state.at); // v3 之前建的行程补上保留期
    return json({
      config: state.config, version: state.version, author: state.author, at: state.at,
      name: meta.name, mode: meta.mode, expiresAt: meta.deadline, editCode: Boolean(meta.editCodeHash),
      share: { url: meta.pageAt && meta.shareId ? `/p/${meta.shareId}` : null, at: meta.pageAt, code: meta.shareCode || '' },
      usage: usage?.day === beijingDay() ? usage.count : 0,
    });
  }

  async save({ config, base_version: base, client_id: clientId, author = '', note = '' }) {
    if (!config || typeof config !== 'object' || Array.isArray(config)) return json({ error: '配置格式不对' }, 400);
    if (new TextEncoder().encode(JSON.stringify(config)).length > MAX_CONFIG_BYTES) return json({ error: '配置太大' }, 413);
    const state = await this.storage.get('state');
    if (base !== undefined && base !== state.version) {
      // 别人先保存了：把最新的给回去，由浏览器合并后再存
      return json({ error: '配置已被别人更新', conflict: true, config: state.config, version: state.version, author: state.author }, 409);
    }
    const next = await this.commit(config, String(author).slice(0, 30), String(note).slice(0, 200));
    this.broadcast({ type: 'config', config, version: next.version, client_id: clientId, author: next.author });
    return json({ saved: true, version: next.version });
  }

  async restore({ version, author = '', client_id: clientId }) {
    const config = await this.storage.get(`h:${version}`);
    if (!config) return json({ error: '这个版本已经不在历史里了' }, 404);
    const next = await this.commit(config, String(author).slice(0, 30), `恢复到版本 ${version}`, true);
    this.broadcast({ type: 'config', config, version: next.version, client_id: clientId, author: next.author, restored: Number(version) });
    return json({ saved: true, version: next.version, config });
  }

  // 写入新版本并记历史；同一个人 2 分钟内的连续保存合并成一条历史
  async commit(config, author, note, restore = false) {
    const state = await this.storage.get('state');
    const now = Date.now();
    const next = { config, version: state.version + 1, at: now, author };
    await this.storage.put('state', next);
    const index = (await this.storage.get('hindex')) || [];
    const last = index.at(-1);
    if (!restore && last && !last.restore && last.author === author && now - last.firstAt < HISTORY_MERGE_MS) {
      await this.storage.delete(`h:${last.version}`);
      Object.assign(last, { version: next.version, at: now });
      if (note && !last.notes.includes(note)) last.notes = [...last.notes, note].slice(-6);
    } else {
      index.push({ version: next.version, at: now, firstAt: now, author, notes: note ? [note] : [], restore });
    }
    await this.storage.put(`h:${next.version}`, config);
    while (index.length > HISTORY_LIMIT) await this.storage.delete(`h:${index.shift().version}`);
    await this.storage.put('hindex', index);
    await this.schedule(await this.storage.get('meta'), config, now);
    return next;
  }

  async rename(meta, { name }) {
    meta.name = String(name || '').trim().slice(0, 60) || meta.name;
    await this.storage.put('meta', meta);
    this.broadcast({ type: 'meta', name: meta.name });
    return json({ name: meta.name });
  }

  async take(meta, { n = 0, limit }) {
    // 自己的 Key 由浏览器直接调用高德，不走代理（旧页面还在走代理时给明确的错误）
    if (meta.mode === 'own') {
      return json({ error: '这个行程用自己的 Key，由浏览器直接调用；请刷新页面', status: '0', info: 'OWN_KEY_IN_BROWSER' }, 409);
    }
    if (meta.tripLimit) limit = meta.tripLimit; // 用邀请码建的行程按邀请码设的上限
    const today = beijingDay();
    const usage = await this.storage.get('usage');
    const used = usage?.day === today ? usage.count : 0;
    const granted = Math.max(0, Math.min(Number(n) || 0, limit - used));
    if (granted) await this.storage.put('usage', { day: today, count: used + granted });
    return json({
      invite: meta.invite || null,
      granted, limit, usedBefore: used, used: used + granted, tripId: meta.id, createdAt: meta.createdAt,
    });
  }

  // ---- 实时同步：在线名单、谁在编辑哪一格 ----
  sockets(except) {
    return this.ctx.getWebSockets().filter((ws) => ws !== except);
  }

  broadcast(message, except) {
    const text = JSON.stringify(message);
    for (const ws of this.sockets(except)) {
      try { ws.send(text); } catch { /* 已断开的连接由 webSocketClose 清理 */ }
    }
  }

  presence(except) {
    return this.sockets(except).map((ws) => ws.deserializeAttachment() || {}).filter((p) => p.clientId);
  }

  async connect(request) {
    if (request.headers.get('upgrade') !== 'websocket') return json({ error: '需要 WebSocket 连接' }, 426);
    if (this.ctx.getWebSockets().length >= MAX_SOCKETS_PER_TRIP) return json({ error: '这个行程同时打开的人太多了' }, 429);
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({});
    server.send(JSON.stringify({ type: 'hello', version: (await this.storage.get('state')).version }));
    return new Response(null, { status: 101, webSocket: client });
  }

  webSocketMessage(ws, message) {
    if (typeof message !== 'string' || message.length > MAX_WS_MESSAGE) return;
    let msg;
    try { msg = JSON.parse(message); } catch { return; }
    const me = ws.deserializeAttachment() || {};
    if (msg.type === 'join') {
      Object.assign(me, { clientId: String(msg.clientId).slice(0, 40), name: String(msg.name || '').slice(0, 30) || '匿名', focus: null });
    } else if (msg.type === 'focus') {
      me.focus = msg.path ? String(msg.path).slice(0, 120) : null;
    } else {
      return;
    }
    ws.serializeAttachment(me);
    this.broadcast({ type: 'presence', people: this.presence() });
  }

  webSocketClose(ws, code, reason) {
    try { ws.close(code, reason); } catch { /* 已经关了 */ }
    this.broadcast({ type: 'presence', people: this.presence(ws) }, ws);
  }

  webSocketError(ws) {
    this.webSocketClose(ws, 1011, 'error');
  }
}

const emptyStatsDay = () => ({
  pages: 0, paths: {}, bots: {}, refs: {}, froms: {},
  creates: { invite: 0, own: 0, admin: 0 }, active: 0, publishes: 0, shareViews: 0,
});

// 给「名字 → 次数」的表加一次；这张表里最多 STATS_VALUE_CAP 个不同的名字，超出的和不合规的计入「其他」
function bumpName(map, name) {
  const valid = typeof name === 'string' && /^[a-z0-9./-]{1,60}$/.test(name);
  const known = Object.keys(map).filter((k) => k !== STATS_OTHER).length;
  const key = valid && (Object.hasOwn(map, name) || known < STATS_VALUE_CAP) ? name : STATS_OTHER;
  map[key] = (map[key] || 0) + 1;
}

// ---------- 全站计数：新建行程的频率、站长 Key 的用量、邀请码、管理会话和应急开关 ----------

export class Usage {
  constructor(ctx, env = {}) { this.ctx = ctx; this.env = env; }

  // 应急开关：管理页存的值，加上环境变量强制打开的（FORCE_PUBLIC_PAUSED、FORCE_CREATION_PAUSED 设为 1）。
  // 环境变量不依赖管理页登录：管理页登不进去时（比如被人试错锁住）也能在 Cloudflare 后台或用 wrangler 打开
  async flagsOf() {
    const flags = { ...((await this.storage.get('flags')) || {}) };
    const forced = { publicPaused: this.env.FORCE_PUBLIC_PAUSED === '1', creationPaused: this.env.FORCE_CREATION_PAUSED === '1' };
    for (const [k, v] of Object.entries(forced)) if (v) flags[k] = true;
    return { flags, forced };
  }

  get storage() { return this.ctx.storage; }

  // 每天的站长 Key 用量：{ 'YYYY-MM-DD': { lbs, search } }，只留 DAILY_KEEP_DAYS 天
  async loadDaily(today) {
    const daily = await this.storage.get('daily');
    if (daily) return daily;
    const old = await this.storage.get('owner'); // 升级前只有当天的总数，不分类：按路线类算，宁多勿少
    return old?.day === today ? { [today]: { lbs: old.count, search: 0 } } : {};
  }

  async saveDaily(daily, now = Date.now()) {
    const oldest = beijingDay(now - (DAILY_KEEP_DAYS - 1) * DAY_MS);
    for (const day of Object.keys(daily)) if (day < oldest) delete daily[day];
    await this.storage.put('daily', daily);
  }

  // 今天和本月的用量
  usageOf(daily, today) {
    const sum = (days) => Object.fromEntries(QUOTA_CLASSES.map((c) => [c, days.reduce((n, d) => n + (daily[d]?.[c] || 0), 0)]));
    const month = Object.keys(daily).filter((d) => d.slice(0, 7) === today.slice(0, 7));
    return { today: sum([today]), month: sum(month) };
  }

  // 把行程从所有邀请码名下去掉（删除、到期、改用自己的 Key）
  async releaseInvite(id) {
    const invites = (await this.storage.get('invites')) || {};
    let changed = false;
    for (const inv of Object.values(invites)) {
      const i = inv.trips.indexOf(id);
      if (i >= 0) { inv.trips.splice(i, 1); changed = true; }
    }
    if (changed) await this.storage.put('invites', invites);
  }

  // 邀请码名下已经不在、或者不再用这个邀请码的行程。刚在新建的（领了名额还没初始化完）不算，免得误删
  async staleInviteTrips(inv) {
    const now = Date.now();
    const stale = new Set();
    if (!this.env.ROOM) return stale;
    await Promise.all(inv.trips.map(async (id) => {
      if (now - (this.creating?.get(id) || 0) < INVITE_CREATING_MS) return;
      try {
        const res = await this.env.ROOM.get(this.env.ROOM.idFromName(id)).fetch(internal('/exists', {}));
        const info = await res.json();
        if (!info.exists || info.invite !== inv.code) stale.add(id);
      } catch (err) { console.error('核对邀请码名下的行程失败', id, err); } // 问不到就当它还在，宁可少还名额
    }));
    for (const [id, at] of this.creating || []) if (now - at >= INVITE_CREATING_MS) this.creating.delete(id);
    return stale;
  }

  // 记一条管理操作，只留最近 ADMIN_OPS_LIMIT 条
  async log(op, target = '') {
    const ops = (await this.storage.get('ops')) || [];
    ops.unshift({ at: Date.now(), op, target });
    await this.storage.put('ops', ops.slice(0, ADMIN_OPS_LIMIT));
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    const body = await request.json();
    const today = beijingDay();
    if (path === '/create-refund') { // 没建成（Key 不对、邀请码不对）：退还全站名额
      const saved = (await this.storage.get('create')) || {};
      if (saved.day === today && saved.total > 0) { saved.total -= 1; await this.storage.put('create', saved); }
      return json({ ok: true });
    }
    if (path === '/create') {
      const { flags } = await this.flagsOf();
      if (flags.creationPaused && !body.admin) return json({ error: '站点暂停了新建行程', info: 'CREATION_PAUSED' }, 503);
      const saved = (await this.storage.get('create')) || {};
      const stats = saved.day === today ? saved : { day: today, total: 0, ips: {} };
      if (stats.total >= CREATE_PER_DAY) return json({ error: '今天新建的行程太多了，明天再试' }, 429);
      if (body.ip && (stats.ips[body.ip] || 0) >= CREATE_PER_IP_PER_DAY) return json({ error: '你今天新建的行程太多了，明天再试' }, 429);
      stats.total += 1;
      if (body.ip) stats.ips[body.ip] = (stats.ips[body.ip] || 0) + 1;
      await this.storage.put('create', stats);
      return json({ ok: true });
    }
    if (path === '/share-attempt') {
      // 每个来源每页每小时 SHARE_ATTEMPTS_PER_IP_PER_HOUR 次，每页各来源合计 SHARE_ATTEMPTS_PER_HOUR 次：
      // 只按页计的话，知道链接的人故意试错就能让所有人这一小时都打不开
      const hour = Math.floor(Date.now() / 3600e3);
      const saved = (await this.storage.get('attempts')) || {};
      const attempts = saved.hour === hour && saved.byIp ? saved : { hour, counts: {}, byIp: {} };
      const who = `${body.id}:${body.ip || ''}`;
      attempts.counts[body.id] = (attempts.counts[body.id] || 0) + 1;
      attempts.byIp[who] = (attempts.byIp[who] || 0) + 1;
      await this.storage.put('attempts', attempts);
      const over = attempts.byIp[who] > SHARE_ATTEMPTS_PER_IP_PER_HOUR || attempts.counts[body.id] > SHARE_ATTEMPTS_PER_HOUR;
      return over ? json({ error: 'too many' }, 429) : json({ ok: true });
    }
    if (path === '/trip-forget') {
      const trips = (await this.storage.get('trips')) || [];
      const left = trips.filter((t) => t.id !== body.id);
      if (left.length !== trips.length) await this.storage.put('trips', left);
      await this.releaseInvite(body.id);
      return json({ ok: true });
    }
    if (path === '/invite-release') { // 行程改用自己的 Key：不再占邀请码的名额
      await this.releaseInvite(body.id);
      return json({ ok: true });
    }
    if (path === '/hit') return this.hit(body, today);
    if (path === '/owner-take') return this.ownerTake(body, today);
    if (path === '/public-status') return this.publicStatus(body, today);
    // ---- 管理会话 ----
    if (path === '/admin-attempt') {
      // 登录前：试错超了就直接拒绝；没超就先记一次尝试（检查和记录在同一次调用里，并发也不会多放行），口令对了再在 /admin-login 退还
      const now = Date.now();
      const fails = (await this.storage.get('adminFails')) || { ips: {}, all: [] };
      for (const [ip, list] of Object.entries(fails.ips)) {
        const recent = list.filter((t) => now - t < ADMIN_IP_WINDOW_MS);
        if (recent.length) fails.ips[ip] = recent; else delete fails.ips[ip];
      }
      fails.all = fails.all.filter((t) => now - t < ADMIN_GLOBAL_WINDOW_MS);
      if ((fails.ips[body.ip] || []).length >= ADMIN_FAILS_PER_IP) return json({ error: '登录试错太多了，请 15 分钟后再试' }, 429);
      if (fails.all.length >= ADMIN_FAILS_GLOBAL) return json({ error: '站点登录试错太多了，请一小时后再试；急需停用公共额度时，见管理页应急手册里的环境变量开关' }, 429);
      fails.ips[body.ip] = [...(fails.ips[body.ip] || []), now];
      fails.all.push(now);
      await this.storage.put('adminFails', fails);
      return json({ ok: true });
    }
    if (path === '/admin-login') {
      const fails = (await this.storage.get('adminFails')) || { ips: {}, all: [] };
      if (fails.ips[body.ip]?.length) { // 口令对了：退还刚才预先记下的那次尝试
        fails.ips[body.ip].pop();
        fails.all.pop();
        await this.storage.put('adminFails', fails);
      }
      const sessions = (await this.storage.get('admin')) || {};
      for (const [hash, until] of Object.entries(sessions)) if (until < Date.now()) delete sessions[hash];
      sessions[body.hash] = body.expiresAt;
      await this.storage.put('admin', sessions);
      await this.log('登录管理页');
      return json({ ok: true });
    }
    if (path === '/admin-check') {
      const sessions = (await this.storage.get('admin')) || {};
      return sessions[body.hash] > Date.now() ? json({ ok: true }) : json({ error: '需要站长口令' }, 401);
    }
    if (path === '/admin-logout-all') {
      await this.storage.put('admin', {});
      await this.log('退出所有管理会话');
      return json({ ok: true });
    }
    if (path === '/admin-log') {
      await this.log(body.op, body.target);
      return json({ ok: true });
    }
    // ---- 应急开关 ----
    if (path === '/flags') {
      const flags = (await this.storage.get('flags')) || {};
      const names = { publicPaused: '公共额度', creationPaused: '新建行程' };
      for (const [name, label] of Object.entries(names)) {
        if (typeof body[name] !== 'boolean' || Boolean(flags[name]) === body[name]) continue;
        flags[name] = body[name];
        await this.log(`${body[name] ? '暂停' : '恢复'}${label}`);
      }
      await this.storage.put('flags', flags);
      return json({ flags });
    }
    if (path === '/trip-block') {
      const trips = (await this.storage.get('trips')) || [];
      const trip = trips.find((t) => t.id === body.id);
      if (!trip) return json({ error: '这个行程不在最近使用公共额度的名单里' }, 404);
      trip.blocked = Boolean(body.blocked);
      await this.storage.put('trips', trips);
      await this.log(trip.blocked ? '停用行程的公共额度' : '恢复行程的公共额度', trip.id);
      return json({ trip });
    }
    // ---- 邀请码 ----
    if (path === '/invite-use') {
      const code = String(body.code).toLowerCase();
      const check = (inv) => {
        if (!inv) return json({ error: '邀请码不对' }, 401);
        if (!inv.active) return json({ error: '这个邀请码已停用' }, 403);
        if (inv.expiresAt && Date.now() > inv.expiresAt) return json({ error: '这个邀请码已过期' }, 403);
        return null;
      };
      let invites = (await this.storage.get('invites')) || {};
      let inv = invites[code];
      const bad = check(inv);
      if (bad) return bad;
      if (inv.trips.length >= inv.maxTrips) {
        // 满了：先核对名下的行程是不是都还在用这个邀请码。修复之前删掉或到期的行程没有还名额，
        // 通知全站计数失败的也会漏掉，在这里补上。核对要问各个行程实例，期间可能有别的请求改过邀请码，所以问完重新读一遍
        const stale = await this.staleInviteTrips(inv);
        if (stale.size) {
          invites = (await this.storage.get('invites')) || {};
          inv = invites[code];
          const again = check(inv);
          if (again) return again;
          inv.trips = inv.trips.filter((id) => !stale.has(id));
          await this.storage.put('invites', invites);
        }
      }
      if (inv.trips.length >= inv.maxTrips) return json({ error: `这个邀请码最多同时有 ${inv.maxTrips} 个行程，已经用满了；删掉不用的行程就能再建` }, 403);
      inv.trips.push(body.tripId);
      (this.creating ||= new Map()).set(body.tripId, Date.now());
      await this.storage.put('invites', invites);
      return json({ invite: inv.code, tripLimit: inv.tripDailyLimit || null });
    }
    if (path === '/invite-create') {
      const invites = (await this.storage.get('invites')) || {};
      const code = randomId(8);
      invites[code] = {
        code, note: String(body.note || '').slice(0, 60), maxTrips: Math.max(1, Math.min(Number(body.maxTrips) || 3, 1000)),
        tripDailyLimit: Number(body.tripDailyLimit) > 0 ? Math.min(Number(body.tripDailyLimit), 100000) : null,
        expiresAt: Number(body.days) > 0 ? Date.now() + Number(body.days) * 86400e3 : null,
        active: true, createdAt: Date.now(), trips: [], usage: null,
      };
      await this.storage.put('invites', invites);
      await this.log('新建邀请码', code);
      return json({ invite: invites[code] });
    }
    if (path === '/invite-update') {
      const invites = (await this.storage.get('invites')) || {};
      const inv = invites[body.code];
      if (!inv) return json({ error: '没有这个邀请码' }, 404);
      inv.active = Boolean(body.active);
      await this.storage.put('invites', invites);
      await this.log(inv.active ? '启用邀请码' : '停用邀请码', inv.code);
      return json({ invite: inv });
    }
    if (path === '/invite-disable-all') {
      const invites = (await this.storage.get('invites')) || {};
      const on = Object.values(invites).filter((inv) => inv.active);
      for (const inv of on) inv.active = false;
      await this.storage.put('invites', invites);
      await this.log('停用所有邀请码', `${on.length} 个`);
      return json({ disabled: on.length });
    }
    if (path === '/stats') {
      const create = (await this.storage.get('create')) || {};
      const daily = await this.loadDaily(today);
      const { today: used, month } = this.usageOf(daily, today);
      const invites = Object.values((await this.storage.get('invites')) || {})
        .map((inv) => ({ ...inv, usedToday: inv.usage?.day === today ? inv.usage.count : 0 }))
        .sort((a, b) => b.createdAt - a.createdAt);
      const trips = [...((await this.storage.get('trips')) || [])].reverse() // 最近用过的在前；今天没用就显示 0
        .map((t) => ({ ...t, usedToday: t.lastDay === today ? t.usedToday : 0 }));
      const days = Array.from({ length: DAILY_SHOW_DAYS }, (_, i) => {
        const day = beijingDay(Date.now() - i * DAY_MS);
        return { day, lbs: daily[day]?.lbs || 0, search: daily[day]?.search || 0 };
      });
      return json({
        ownerUsedToday: used.lbs + used.search, ownerLimit: body.ownerLimit,
        createdToday: create.day === today ? create.total : 0, invites, trips,
        ...(await this.flagsOf()), ops: (await this.storage.get('ops')) || [], // flags 含环境变量强制的；forced 标出哪些是环境变量强制的
        quota: { today: used, month, budgets: body.budgets, days },
        traffic: await this.traffic(today),
      });
    }
    return json({ error: 'not found' }, 404);
  }

  // ---- 流量统计：每天一条 st:YYYY-MM-DD，只有次数；新的一天写入第一条时顺便清掉超过 STATS_KEEP_DAYS 天的 ----

  async statsBump(today, update) {
    const key = STATS_PREFIX + today;
    let day = await this.storage.get(key);
    if (!day) {
      day = emptyStatsDay();
      const oldest = beijingDay(Date.now() - (STATS_KEEP_DAYS - 1) * DAY_MS);
      const old = [...(await this.storage.list({ prefix: STATS_PREFIX })).keys()].filter((k) => k < STATS_PREFIX + oldest);
      for (let i = 0; i < old.length; i += 100) await this.storage.delete(old.slice(i, i + 100));
    }
    update(day);
    await this.storage.put(key, day);
  }

  // Worker 在后台发来的事件：page（页面访问）、bot（爬虫）、create（新建行程）、publish（发布方案页）、shareView（方案页被打开）
  async hit(body, today) {
    await this.statsBump(today, (d) => {
      if (body.kind === 'page') {
        d.pages += 1;
        bumpName(d.paths, body.path);
        if (body.ref) bumpName(d.refs, body.ref);
        if (body.from) bumpName(d.froms, body.from);
      } else if (body.kind === 'bot') {
        const name = BOT_NAMES.has(body.bot) ? body.bot : 'other';
        d.bots[name] = (d.bots[name] || 0) + 1;
      } else if (body.kind === 'create' && body.source in d.creates) {
        d.creates[body.source] += 1;
      } else if (body.kind === 'publish') {
        d.publishes += 1;
      } else if (body.kind === 'shareView') {
        d.shareViews += 1;
      }
    });
    return json({ ok: true });
  }

  // 近 STATS_SHOW_DAYS 天的统计，新的在前，没有记录的天补零
  async traffic(today) {
    const saved = await this.storage.list({ prefix: STATS_PREFIX });
    const days = Array.from({ length: STATS_SHOW_DAYS }, (_, i) => {
      const day = beijingDay(Date.now() - i * DAY_MS);
      return { day, ...(saved.get(STATS_PREFIX + day) || emptyStatsDay()) };
    });
    return { days };
  }

  // 站长 Key 按类别领取调用次数。顺序：应急开关 → 行程是否被停用 → 邀请码 → 八成预留 → 每日总上限和每月预算
  async ownerTake(body, today) {
    const { flags } = await this.flagsOf();
    const daily = await this.loadDaily(today);
    const { today: used, month } = this.usageOf(daily, today);
    const total = used.lbs + used.search;
    const refuse = (reason) => json({
      granted: { lbs: 0, search: 0 }, reasons: { lbs: reason, search: reason }, used: total,
    });
    if (flags.publicPaused) return refuse('PUBLIC_PAUSED');
    const trips = (await this.storage.get('trips')) || [];
    if (body.tripId && trips.find((t) => t.id === body.tripId)?.blocked) return refuse('TRIP_BLOCKED');
    const invites = (await this.storage.get('invites')) || {};
    const inv = body.invite ? invites[body.invite] : null;
    if (body.invite && (!inv || !inv.active)) return refuse('INVITE_DISABLED');
    if (body.fresh && total >= body.limit * OWNER_RESERVE_RATIO) return refuse('OWNER_RESERVED');
    let room = Math.max(0, body.limit - total); // 全站今天还剩多少
    // 一个邀请码当天合计最多「名额 × 每个行程每天上限」：名额删了能还，不能靠删了再建绕开每个行程的上限
    let inviteRoom = Infinity;
    if (inv) {
      const cap = inv.maxTrips * (inv.tripDailyLimit || Number(body.tripLimit) || DEFAULT_TRIP_DAILY_LIMIT);
      inviteRoom = Math.max(0, cap - (inv.usage?.day === today ? inv.usage.count : 0));
    }
    const granted = {}, reasons = {};
    for (const cls of QUOTA_CLASSES) {
      const want = Math.max(0, Number(body.want?.[cls]) || 0);
      const left = Math.max(0, body.budgets[cls] - month[cls]); // 这一类本月预算还剩多少
      granted[cls] = Math.min(want, left, room, inviteRoom);
      if (granted[cls] < want) {
        reasons[cls] = inviteRoom < Math.min(left, room) ? 'INVITE_DAILY_LIMIT' : left <= room ? 'MONTHLY_BUDGET' : 'OWNER_DAILY_LIMIT';
      }
      room -= granted[cls];
      inviteRoom -= granted[cls];
    }
    const sum = granted.lbs + granted.search;
    if (sum) {
      daily[today] = { lbs: used.lbs + granted.lbs, search: used.search + granted.search };
      await this.saveDaily(daily);
      if (inv) {
        inv.usage = inv.usage?.day === today ? { day: today, count: inv.usage.count + sum } : { day: today, count: sum };
        await this.storage.put('invites', invites);
      }
      if (body.tripId) {
        // 当天有计算的行程数：这个行程当天第一次领到额度时计一次
        if (trips.find((t) => t.id === body.tripId)?.lastDay !== today) await this.statsBump(today, (d) => { d.active += 1; });
        await this.touchTrip(trips, body, today, sum);
      }
    }
    return json({ granted, reasons, used: total + sum });
  }

  // 记下最近用过公共额度的行程：只记 id、新建时间、邀请码、最后使用日、今天用量，不记名称和内容
  async touchTrip(trips, body, today, count) {
    let i = trips.findIndex((t) => t.id === body.tripId);
    const trip = i >= 0 ? trips.splice(i, 1)[0] : { id: body.tripId, createdAt: body.createdAt || null, invite: body.invite || null, blocked: false };
    trip.usedToday = trip.lastDay === today ? trip.usedToday + count : count;
    trip.lastDay = today;
    trips.push(trip); // 最近用过的放最后
    while (trips.length > TRACKED_TRIPS_LIMIT) { // 满了先挤掉最久没用的，被停用的尽量留着
      i = trips.findIndex((t) => !t.blocked);
      trips.splice(i >= 0 ? i : 0, 1);
    }
    await this.storage.put('trips', trips);
  }

  // 公开状态：粗粒度的百分比，不含具体次数、行程、邀请码
  async publicStatus({ ownerLimit, budgets }, today) {
    const { flags } = await this.flagsOf();
    const { today: used, month } = this.usageOf(await this.loadDaily(today), today);
    const total = used.lbs + used.search;
    const pct = (n, of) => Math.min(100, Math.round((100 * n) / of));
    let level = 'ok';
    if (total >= ownerLimit * 0.8) level = 'tight';
    if (total >= ownerLimit || month.lbs >= budgets.lbs) level = 'out';
    if (flags.publicPaused) level = 'paused';
    return json({ public: { level, usedPct: pct(total, ownerLimit), searchMonthPct: pct(month.search, budgets.search) }, creating: !flags.creationPaused });
  }
}

// ---------- 入口 ----------

// Worker 生成的响应（JSON、方案页、口令页、编辑页、404）也要带安全头；静态文件的同一组头在 web/_headers。
// 两处要保持一致。X-Frame-Options 和 frame-ancestors 只能放在响应头里，meta 标签里无效。
// 例外（只有这两个）：/map 的 X-Frame-Options 是 SAMEORIGIN（地图页面要被本站页面嵌）；/map/share 不带 X-Frame-Options
// （嵌它的方案页在沙箱里，来源是 null，SAMEORIGIN 也会挡住；它不填 Key，没有要保护的，见 mapPage）。静态文件里的 /map.html 没有走这两个入口，不会被直接访问
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'referrer-policy': 'strict-origin-when-cross-origin',
  'strict-transport-security': 'max-age=15552000',
  'permissions-policy': 'geolocation=(), camera=(), microphone=()',
};

function withSecurityHeaders(res, extra = {}) {
  if (res.status === 101 || res.webSocket) return res; // WebSocket 升级响应不能改
  const out = new Response(res.body, res); // 复制一份，ASSETS 等来源的响应头是只读的
  // 方案页自带的 referrer-policy 等更严格的设置保留，其余补齐
  for (const [k, v] of Object.entries({ ...SECURITY_HEADERS, ...extra })) if (v !== null && !out.headers.has(k)) out.headers.set(k, v); // extra 里写 null：这一项不加
  return out;
}

// 改动状态的请求只接受本站页面发起的：带了 Origin 但不是本站就拒绝；不带的（curl、部分旧浏览器的同源 POST）放行
function crossSiteMutation(request, url) {
  const origin = request.headers.get('origin');
  if (!origin || origin === url.origin) return false;
  if (!['POST', 'DELETE', 'PUT', 'PATCH'].includes(request.method)) return false;
  return url.pathname.startsWith('/api/') || /^\/p\/[a-z2-9]{10,12}$/.test(url.pathname);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const isEditPage = /^\/t\/[a-z2-9]{10}\/?$/.test(url.pathname) || /^\/try(?:\.html)?\/?$/.test(url.pathname); // 试玩页就是编辑页的静态副本
    const extra = isEditPage ? { 'content-security-policy': "frame-ancestors 'none'" } : url.pathname === '/map/share' ? { 'x-frame-options': null } : {};
    return withSecurityHeaders(await route(request, env, url, ctx), extra);
  },
};

async function route(request, env, url, ctx) {
  const { pathname } = url;
  try {
    if (crossSiteMutation(request, url)) return json({ error: '只接受本站发起的请求' }, 403);
    if (pathname === '/api/env') return json({ mode: 'online', ownerKey: Boolean(env.ACCESS_CODE && env.AMAP_KEY), version: pkg.version });
    if (pathname === '/map' || pathname === '/map/share') return await mapPage(request, env, url, pathname === '/map/share');
    if (pathname === '/api/status' && request.method === 'GET') return await publicStatus(env, url);
    if (pathname === '/api/trips' && request.method === 'POST') return await createTrip(request, env, ctx);
    if (pathname.startsWith('/api/admin/')) return await adminApi(request, env, url, ctx);
    const trip = pathname.match(/^\/api\/t\/([a-z2-9]+)(\/.*)$/);
    if (trip) return ID_RE.test(trip[1]) ? await tripApi(request, env, url, trip[1], trip[2], ctx) : json({ error: '行程不存在' }, 404);
    if (pathname.startsWith('/api/')) return json({ error: 'not found' }, 404);
    const page = pathname.match(/^\/p\/([a-z2-9]{10,12})$/);
    // 方案页：链接本身是访问凭证，可另设口令。10 位是方案页 id，12 位是 v1 单独发布的旧链接
    if (page) return await sharePage(request, env, url, page[1], ctx);
    if (/^\/t\/[a-z2-9]{10}\/?$/.test(pathname)) return env.ASSETS.fetch(new Request(new URL('/edit', url)));
    if (PAGE_PATH_RE.test(pathname.length > 1 ? pathname.replace(/\/$/, '') : pathname)) return await servePage(request, env, url, ctx); // 页面访问计数
    return env.ASSETS.fetch(request);
  } catch (err) {
    // 4xx 是我们自己抛的、写给用户看的提示；其余不把内部错误原文交给客户端
    if (err.status && err.status < 500) return json({ error: err.message }, err.status);
    console.error('未处理的错误', err);
    return json({ error: '服务器出错了，请稍后再试' }, 500);
  }
}
