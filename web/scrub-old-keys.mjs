// SPDX-License-Identifier: AGPL-3.0-or-later
// 一次性清理 3.15 以前存在行程实例里的「自己的高德 Key」（3.15 起只在收到请求时懒删除，没再打开的行程还存着）。
// 做法：用 Cloudflare API 列出这个 Worker 的 ConfigRoom 实例，再用站长口令登录管理页，分批调 POST /api/admin/scrub-keys。
// 用法：node web/scrub-old-keys.mjs（可重复运行，清完再跑 scrubbed 应为 0）。
// 环境变量：CLOUDFLARE_API_TOKEN（没有就用 wrangler auth token）、CLOUDFLARE_ACCOUNT_ID（没有就自动找）、
//   ACCESS_CODE（没有就读仓库根目录 .access_code）、SITE_ORIGIN（默认官方站）、WORKER_NAME（默认 wedding-carpool）。
// 只打印数量；令牌、口令、Cookie 一律不打印、不写文件。
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.cloudflare.com/client/v4';
const WORKER = process.env.WORKER_NAME || 'wedding-carpool';
const SITE = (process.env.SITE_ORIGIN || 'https://carpool.eigentime.org').replace(/\/+$/, '');
const BATCH = 40; // 和 Worker 的 SCRUB_BATCH_LIMIT 一致

function die(msg) { console.error(msg); process.exit(1); }

function apiToken() {
  if (process.env.CLOUDFLARE_API_TOKEN) return process.env.CLOUDFLARE_API_TOKEN;
  let out;
  try { out = execFileSync('npx', ['wrangler', 'auth', 'token', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }); }
  catch { die('取不到 Cloudflare 令牌：设置 CLOUDFLARE_API_TOKEN，或先 wrangler login'); }
  try { const t = JSON.parse(out).token; if (t) return t; } catch { /* 不是 JSON：下面用正则找 */ }
  const m = out.match(/[A-Za-z0-9_-]{30,}/);
  if (!m) die('wrangler 没有返回可用的令牌');
  return m[0];
}

const token = apiToken();
async function cf(path) {
  const res = await fetch(`${API}${path}`, { headers: { authorization: `Bearer ${token}` } });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data.success === false) die(`Cloudflare 接口出错（${path.split('?')[0]}）：${(data.errors || []).map((e) => e.message).join('；') || res.status}`);
  return data;
}

const isRoomNs = (n) => n.script === WORKER && n.class === 'ConfigRoom';
async function findNamespace() {
  const namespaces = async (acct) => (await cf(`/accounts/${acct}/workers/durable_objects/namespaces`)).result || [];
  if (process.env.CLOUDFLARE_ACCOUNT_ID) {
    const acct = process.env.CLOUDFLARE_ACCOUNT_ID;
    const ns = (await namespaces(acct)).find(isRoomNs);
    if (!ns) die(`账户里没有 ${WORKER} 的 ConfigRoom 命名空间`);
    return { acct, ns };
  }
  for (const a of (await cf('/accounts')).result || []) {
    const ns = (await namespaces(a.id)).find(isRoomNs);
    if (ns) return { acct: a.id, ns };
  }
  return die(`所有账户里都没有 ${WORKER} 的 ConfigRoom 命名空间`);
}

async function listIds({ acct, ns }) {
  const ids = [];
  let cursor = '';
  do {
    const data = await cf(`/accounts/${acct}/workers/durable_objects/namespaces/${ns.id}/objects?limit=1000${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`);
    for (const o of data.result || []) if (o.hasStoredData) ids.push(o.id);
    cursor = data.result_info?.cursor || '';
  } while (cursor);
  return ids;
}

function accessCode() {
  if (process.env.ACCESS_CODE) return process.env.ACCESS_CODE;
  try { return readFileSync(join(ROOT, '.access_code'), 'utf8').trim(); }
  catch { return die('没有站长口令：设置 ACCESS_CODE，或在仓库根目录放 .access_code'); }
}

async function adminLogin() {
  const res = await fetch(`${SITE}/api/admin/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: SITE }, // Worker 会校验 Origin
    body: JSON.stringify({ code: accessCode() }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) die(`管理页登录失败（${res.status}）：${data.error || '无说明'}`);
  const m = (res.headers.getSetCookie?.() || [res.headers.get('set-cookie') || '']).join(';').match(/adm=[^;\s]+/);
  if (!m) die('登录成功但没有拿到会话 Cookie');
  return m[0];
}

const target = await findNamespace();
const ids = await listIds(target);
console.log(`ConfigRoom 实例（有数据的）：${ids.length} 个`);
if (!ids.length) process.exit(0);
const cookie = await adminLogin();
const sum = { checked: 0, exists: 0, scrubbed: 0 };
for (let i = 0; i < ids.length; i += BATCH) {
  const res = await fetch(`${SITE}/api/admin/scrub-keys`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: SITE, cookie },
    body: JSON.stringify({ ids: ids.slice(i, i + BATCH) }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) die(`清理接口出错（${res.status}）：${data.error || '无说明'}（已处理 ${sum.checked} 个）`);
  for (const k of Object.keys(sum)) sum[k] += data[k] || 0;
}
console.log(`查了 ${sum.checked} 个，其中存在 ${sum.exists} 个，清掉 ${sum.scrubbed} 个`);
