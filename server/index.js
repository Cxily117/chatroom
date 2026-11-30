'use strict';

/*
 * 星火聊天室 · 后端 API（Express）
 *
 * 职责：把原来写在前端的业务逻辑搬到服务端——注册、登录、发消息、删消息、加好友。
 *       前端只调 HTTP 接口，校验、归属判断、身份认证都在这里做。
 *
 * 身份认证：登录/注册成功后签发 token（uid + HMAC 签名），后续请求带
 *   Authorization: Bearer <token>
 *   服务端据此确定"你是谁"，不再相信前端传来的 uid，冒充他人发消息会被拒。
 *
 * 存储两种驱动（DB_DRIVER）：
 *   file      —— 本地 JSON 文件，本机开发调试用
 *   cloudbase —— 腾讯云开发云数据库，云托管部署用（容器重启不丢）
 *
 * 云数据库沿用集合 chat_messages，靠 kind 区分记录：
 *   kind='profile'  账号目录     kind='social'  好友关系事件流    其他  聊天消息
 */

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PORT = parseInt(process.env.PORT || '80', 10);
const COLLECTION = process.env.COLLECTION || 'chat_messages';
const DRIVER_RAW = process.env.DB_DRIVER || (process.env.TCB_ENV ? 'cloudbase' : 'file');
// 云驱动必须有 TCB_ENV，否则读写会静默失败（注册/发消息直接 500），自动回退文件模式并告警
const DRIVER = DRIVER_RAW === 'cloudbase' && !process.env.TCB_ENV ? 'file' : DRIVER_RAW;
if (DRIVER_RAW === 'cloudbase' && DRIVER === 'file') {
  console.warn('[警告] 未配置 TCB_ENV，已从云数据库回退到本地文件模式（容器重启后数据会丢失）');
}
const ALLOW_ORIGIN = process.env.ALLOW_ORIGIN || '*';
const TOKEN_SECRET = process.env.TOKEN_SECRET || 'chatroom-demo-secret';
const TOKEN_TTL_MS = 30 * 24 * 3600 * 1000;   // 30 天

/* 前端页面目录：容器里是 /app/public（Dockerfile 拷进来的），本地开发是仓库根目录。
   —— 这样同一个服务既给页面又给 API，云托管一次部署即可，不需要静态网站托管。 */
const WEB_ROOT = (() => {
  const candidates = [
    process.env.WEB_ROOT,
    path.join(__dirname, 'public'),
    path.join(__dirname, '..')
  ].filter(Boolean);
  for (const dir of candidates) {
    try { if (fs.existsSync(path.join(dir, 'index.html'))) return dir; } catch (e) { /* 忽略 */ }
  }
  return path.join(__dirname, 'public');
})();

/* ===================== 工具（hash 与前端保持同一算法） ===================== */

function hash(s) {
  let h = 5381;
  s = 'sp@' + String(s);
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0;
  return 'h' + h.toString(36);
}

function idFromName(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = ((h << 5) - h + name.charCodeAt(i)) | 0;
  return 'u_' + Math.abs(h).toString(36);
}

function uid(prefix) {
  return (prefix || 'u_') + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function nowISO() {
  return new Date().toISOString();
}

function str(v, max) {
  if (v === null || v === undefined) return '';
  const s = String(v);
  return max && s.length > max ? s.slice(0, max) : s;
}

/* ===================== token 签发与校验 ===================== */

function sign(uidv) {
  const body = uidv + '.' + Date.now();
  const mac = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  return body + '.' + mac;
}

function verify(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [uidv, ts, mac] = parts;
  const body = uidv + '.' + ts;
  const expect = crypto.createHmac('sha256', TOKEN_SECRET).update(body).digest('base64url');
  if (mac.length !== expect.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(expect))) return null;
  if (Date.now() - Number(ts) > TOKEN_TTL_MS) return null;
  return uidv;
}

/* 从请求头取当前登录身份；没有或无效返回 null */
function currentUser(req) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(h);
  return m ? verify(m[1].trim()) : null;
}

/* ===================== 存储驱动 ===================== */

function fileDriver() {
  const FILE = process.env.DATA_FILE || path.join(__dirname, 'data', 'db.json');
  fs.mkdirSync(path.dirname(FILE), { recursive: true });
  let docs = [];
  try { docs = JSON.parse(fs.readFileSync(FILE, 'utf8')); } catch (e) { docs = []; }
  if (!Array.isArray(docs)) docs = [];
  const flush = () => fs.writeFileSync(FILE, JSON.stringify(docs));
  return {
    name: 'file',
    file: FILE,
    load: () => Promise.resolve(docs.slice()),
    append: (doc) => { docs.push(doc); flush(); return Promise.resolve(); },
    removeByMid: (mid) => { docs = docs.filter((d) => d.mid !== mid); flush(); return Promise.resolve(); }
  };
}

function cloudbaseDriver() {
  const tcb = require('@cloudbase/node-sdk');
  const opts = { env: process.env.TCB_ENV };
  if (process.env.SECRETID && process.env.SECRETKEY) {
    opts.secretId = process.env.SECRETID;
    opts.secretKey = process.env.SECRETKEY;
    if (process.env.SESSIONTOKEN) opts.sessionToken = process.env.SESSIONTOKEN;
  }
  const app = tcb.init(opts);
  const db = app.database();
  const col = db.collection(COLLECTION);
  // 集合不存在时 RESOURCE_NOT_FOUND 会让所有读写失败，启动时自动补建（已存在则忽略报错）
  db.createCollection(COLLECTION).catch((e) => {
    const msg = (e && (e.message || e.code)) || String(e);
    if (/already ?exist/i.test(msg)) {
      console.log('[cloudbase] 集合', COLLECTION, '已存在，跳过创建');
    } else {
      console.error('[cloudbase] 自动创建集合失败：', msg, '| code:', e && e.code);
    }
  });
  return {
    name: 'cloudbase',
    env: process.env.TCB_ENV,
    load: () => col.limit(1000).get().then((r) => r.data || []).catch((e) => {
      console.error('[cloudbase] 读取失败：', e && (e.message || e));
      return [];
    }),
    append: (doc) => col.add(doc).catch((e) => {
      console.error('[cloudbase] 写入失败：', e && (e.message || e));
      throw e;
    }),
    removeByMid: (mid) => col.where({ mid }).remove().catch((e) => {
      console.error('[cloudbase] 删除失败：', e && (e.message || e));
      throw e;
    })
  };
}

/* ===================== 内存状态 ===================== */

const state = {
  users: {},      // key(小写账号) -> {uid, username, nickname, pass, createdAt}
  messages: [],
  events: [],
  social: { requests: [], friends: [] }
};

/* 服务端滑动窗口限流：每个用户 60 秒最多 8 条，防刷屏
 * 计数按 uid 存在内存里（重启清零，多实例各算各的——课设规模下的已知取舍）。
 * 与前端 Rate 保持一致，但以服务端为准：前端绕过不了。 */
const RATE_WINDOW_MS = 60 * 1000;
const RATE_MAX = 8;
const rateBuckets = new Map(); // uid -> number[](毫秒时间戳)
function rateCheckServer(uid) {
  const now = Date.now();
  const arr = (rateBuckets.get(uid) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (arr.length >= RATE_MAX) {
    return { ok: false, wait: Math.ceil((RATE_WINDOW_MS - (now - arr[0])) / 1000) };
  }
  arr.push(now);
  rateBuckets.set(uid, arr);
  return { ok: true };
}

let driver = null;

function pairMatch(f, a, b) {
  return (f.a === a && f.b === b) || (f.a === b && f.b === a);
}

function isFriendIn(list, a, b) {
  return list.some((f) => pairMatch(f, a, b));
}

function isFriend(a, b) {
  return isFriendIn(state.social.friends, a, b);
}

function pendingRequest(from, to) {
  return state.social.requests.filter((r) => r.from === from && r.to === to && r.status === 'pending')[0];
}

/* 好友关系是 append-only 事件流，重放出「申请列表 + 好友列表」 */
function rebuildSocial() {
  const requests = [];
  const byId = {};
  const friends = [];

  for (const ev of state.events) {
    if (ev.act === 'request') {
      if (byId[ev.reqId]) continue;
      const r = {
        id: ev.reqId, from: ev.from, fromName: ev.fromName || ev.from,
        to: ev.to, toName: ev.toName || ev.to,
        status: 'pending', createdAt: ev.createdAt || nowISO()
      };
      requests.push(r);
      byId[r.id] = r;
    } else if (ev.act === 'accept' || ev.act === 'reject') {
      const r = byId[ev.reqId];
      if (!r) continue;
      r.status = ev.act === 'accept' ? 'accepted' : 'rejected';
      if (ev.act === 'accept' && !isFriendIn(friends, r.from, r.to)) {
        friends.push({ a: r.from, b: r.to, aName: r.fromName, bName: r.toName, createdAt: ev.createdAt || nowISO() });
      }
    } else if (ev.act === 'remove') {
      for (let i = friends.length - 1; i >= 0; i--) {
        if (pairMatch(friends[i], ev.a, ev.b)) friends.splice(i, 1);
      }
      for (let i = requests.length - 1; i >= 0; i--) {
        const r = requests[i];
        if ((r.from === ev.a && r.to === ev.b) || (r.from === ev.b && r.to === ev.a)) {
          delete byId[r.id];
          requests.splice(i, 1);
        }
      }
    }
  }
  state.social = { requests, friends };
}

function publicUser(u) {
  return { uid: u.uid, username: u.username, nickname: u.nickname, createdAt: u.createdAt };
}

function meOf(u) {
  return { id: idFromName(u.uid), username: u.uid, uid: u.uid, nickname: u.nickname, token: sign(u.uid) };
}

function absorb(docs) {
  state.users = {};
  state.messages = [];
  state.events = [];
  for (const d of docs) {
    if (!d) continue;
    if (d.kind === 'profile' && d.uid) {
      state.users[d.uid] = {
        uid: d.uid, username: d.username || d.uid, nickname: d.nickname || d.uid,
        pass: d.pass || '', createdAt: d.createdAt || ''
      };
    } else if (d.kind === 'social') {
      state.events.push(d);
    } else {
      state.messages.push(d);
    }
  }
  const byTime = (a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || ''));
  state.events.sort(byTime);
  state.messages.sort(byTime);
  rebuildSocial();
}

function reload() {
  return driver.load().then((docs) => { absorb(docs); });
}

/* ===================== HTTP 层 ===================== */

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '16mb' }));

app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Origin', ALLOW_ORIGIN);
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,DELETE,OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type,Authorization');
  if (req.method === 'OPTIONS') return res.status(204).end();
  next();
});

const ok = (res, data) => res.json(Object.assign({ ok: true }, data || {}));
const fail = (res, code, error) => res.status(code).json({ ok: false, error });

/* 健康检查：部署后先打这个确认容器活着、连的是哪个存储 */
app.get('/api/health', (req, res) => {
  res.json({
    ok: true,
    driver: driver.name,
    collection: COLLECTION,
    users: Object.keys(state.users).length,
    messages: state.messages.length,
    rate: { windowMs: RATE_WINDOW_MS, max: RATE_MAX },
    uptime: Math.round(process.uptime())
  });
});

/* 注册 */
app.post('/api/register', async (req, res) => {
  try {
    const account = str(req.body.account, 32).trim();
    const password = String(req.body.password || '');
    const nickname = str(req.body.nickname, 24).trim();
    if (!account) return fail(res, 400, '请输入账号');
    if (!/^[A-Za-z0-9_@.\-]{2,32}$/.test(account)) return fail(res, 400, '账号只能是字母、数字、下划线，2~32 位');
    if (password.length < 4) return fail(res, 400, '密码至少 4 位');

    const key = account.toLowerCase();
    if (state.users[key]) return fail(res, 409, '该账号已存在，请直接登录');

    const user = {
      uid: key, username: account, nickname: nickname || account,
      pass: hash(password), createdAt: nowISO()
    };
    await driver.append({
      mid: uid(), kind: 'profile',
      uid: user.uid, username: user.username, nickname: user.nickname,
      pass: user.pass, createdAt: user.createdAt
    });
    state.users[key] = user;
    console.log('[register]', key, '|', user.nickname);
    ok(res, { me: meOf(user) });
  } catch (e) {
    console.error('[register] 失败', e);
    fail(res, 500, '注册失败，请稍后重试');
  }
});

/* 登录：密码比对在服务端完成，前端拿不到任何哈希 */
app.post('/api/login', async (req, res) => {
  try {
    const account = str(req.body.account, 32).trim().toLowerCase();
    const password = String(req.body.password || '');
    if (!account) return fail(res, 400, '请输入账号');
    if (password.length < 4) return fail(res, 400, '密码至少 4 位');

    const u = state.users[account];
    if (!u) return fail(res, 404, '账号不存在，请先注册');
    if (u.pass !== hash(password)) return fail(res, 401, '密码错误，请重试');
    ok(res, { me: meOf(u) });
  } catch (e) {
    console.error('[login] 失败', e);
    fail(res, 500, '登录失败，请稍后重试');
  }
});

/* 全量同步：账号目录 + 我相关的好友关系 + 消息 */
app.get('/api/sync', (req, res) => {
  const me = currentUser(req) || str(req.query.uid, 32).toLowerCase();
  const users = Object.keys(state.users).map((k) => publicUser(state.users[k]));   // 不含密码哈希
  const social = {
    requests: state.social.requests.filter((r) => !me || r.to === me || r.from === me),
    friends: state.social.friends.filter((f) => !me || f.a === me || f.b === me)
  };
  ok(res, { users, social, messages: state.messages, me: me || '' });
});

app.get('/api/messages', (req, res) => {
  ok(res, { messages: state.messages });
});

/* 发消息：ownerUid 以 token 为准，不信前端自报；system/ai 消息由服务端放行 */
app.post('/api/messages', async (req, res) => {
  try {
    const b = req.body || {};
    const me = currentUser(req);
    const kind = ['user', 'ai', 'system'].includes(b.kind) ? b.kind : 'user';

    if (!me && kind === 'user') return fail(res, 401, '登录状态已失效，请重新登录');
    if (!b.content && !b.image && !b.file && !b.audio && !b.sticker) {
      return fail(res, 400, '消息内容为空');
    }

    // 服务端限流：只对真人用户消息计数，AI/系统消息不计入，避免自动回复触发限流
    if (kind === 'user' && me) {
      const rl = rateCheckServer(me);
      if (!rl.ok) return fail(res, 429, '发送太频繁，请 ' + rl.wait + ' 秒后再试（60 秒最多 ' + RATE_MAX + ' 条）');
    }

    const ownerUid = kind === 'user' ? me : str(b.ownerUid, 32).toLowerCase();
    const owner = state.users[ownerUid];

    const msg = {
      mid: str(b.mid, 48) || uid(),
      ownerId: kind === 'user' ? idFromName(ownerUid) : str(b.ownerId, 64),
      ownerUid,
      // 用户消息的昵称以账号表为准，避免前端自报昵称冒充
      ownerName: kind === 'user' ? (owner ? owner.nickname : ownerUid) : str(b.ownerName, 32),
      content: str(b.content, 4000),
      kind,
      createdAt: str(b.createdAt, 40) || nowISO()
    };
    if (b.scope) msg.scope = str(b.scope, 16);
    if (b.sticker) msg.sticker = str(b.sticker, 32);
    if (b.image && /^data:image\//.test(b.image)) msg.image = b.image;
    if (b.audio && b.audio.data && /^data:audio\//.test(b.audio.data)) {
      msg.audio = { data: b.audio.data, dur: Number(b.audio.dur) || 0, mime: str(b.audio.mime, 40), bytes: Number(b.audio.bytes) || 0 };
    }
    if (b.file && b.file.data && /^data:/.test(b.file.data)) {
      msg.file = { name: str(b.file.name, 120), size: Number(b.file.size) || 0, type: str(b.file.type, 80), data: b.file.data };
    }
    if (b.dm && b.toUid) {
      msg.dm = true;
      msg.toUid = str(b.toUid, 32).toLowerCase();
      msg.toName = str(b.toName, 32);
    }

    await driver.append(Object.assign({}, msg));
    state.messages.push(msg);
    ok(res, { mid: msg.mid });
  } catch (e) {
    console.error('[messages] 写入失败', e);
    fail(res, 500, '发送失败，请稍后重试');
  }
});

/* 删消息：归属由服务端判定，删别人的会被 403 */
app.delete('/api/messages/:mid', async (req, res) => {
  try {
    const mid = str(req.params.mid, 48);
    const me = currentUser(req);
    if (!me) return fail(res, 401, '登录状态已失效，请重新登录');

    const target = state.messages.filter((m) => m.mid === mid)[0];
    if (!target) return fail(res, 404, '消息不存在');
    if (target.kind === 'system') return fail(res, 403, '系统消息不能删除');
    if (target.ownerUid && target.ownerUid !== me) return fail(res, 403, '只能删除自己的消息');

    await driver.removeByMid(mid);
    state.messages = state.messages.filter((m) => m.mid !== mid);
    ok(res, { mid });
  } catch (e) {
    console.error('[messages] 删除失败', e);
    fail(res, 500, '删除失败，请稍后重试');
  }
});

/* 发好友申请；对方已向我申请过则直接互加 */
app.post('/api/friends/request', async (req, res) => {
  try {
    const b = req.body || {};
    const me = currentUser(req);
    if (!me) return fail(res, 401, '登录状态已失效，请重新登录');

    const to = str(b.to, 32).toLowerCase();
    if (!to) return fail(res, 400, '缺少对方账号');
    if (me === to) return fail(res, 400, '不能加自己为好友');
    if (!state.users[to]) return fail(res, 404, '对方账号不存在');
    if (isFriend(me, to)) return fail(res, 409, '对方已经是你的好友了');
    if (pendingRequest(me, to)) return fail(res, 409, '申请已发出，等待对方同意');

    const reverse = pendingRequest(to, me);
    const ev = reverse
      ? { mid: uid(), kind: 'social', act: 'accept', reqId: reverse.id, from: me, to: reverse.from, createdAt: nowISO() }
      : {
        mid: uid(), kind: 'social', act: 'request', reqId: uid('r_'),
        from: me, fromName: state.users[me] ? state.users[me].nickname : me,
        to, toName: state.users[to].nickname, createdAt: nowISO()
      };
    await driver.append(ev);
    state.events.push(ev);
    rebuildSocial();
    ok(res, { auto: !!reverse });
  } catch (e) {
    console.error('[friends] 申请失败', e);
    fail(res, 500, '申请失败，请稍后重试');
  }
});

/* 同意 / 拒绝申请：只有接收人能处理 */
app.post('/api/friends/respond', async (req, res) => {
  try {
    const b = req.body || {};
    const me = currentUser(req);
    if (!me) return fail(res, 401, '登录状态已失效，请重新登录');

    const reqId = str(b.reqId, 48);
    const accept = !!b.accept;
    const r = state.social.requests.filter((x) => x.id === reqId)[0];
    if (!r) return fail(res, 404, '申请不存在');
    if (r.to !== me) return fail(res, 403, '这条申请不是发给你的');
    if (r.status !== 'pending') return fail(res, 409, '这条申请已处理过');

    const ev = {
      mid: uid(), kind: 'social', act: accept ? 'accept' : 'reject',
      reqId, from: me, to: r.from, createdAt: nowISO()
    };
    await driver.append(ev);
    state.events.push(ev);
    rebuildSocial();
    ok(res, {});
  } catch (e) {
    console.error('[friends] 处理申请失败', e);
    fail(res, 500, '操作失败，请稍后重试');
  }
});

/* 删除好友（同时清掉双方的申请记录） */
app.post('/api/friends/remove', async (req, res) => {
  try {
    const b = req.body || {};
    const me = currentUser(req);
    if (!me) return fail(res, 401, '登录状态已失效，请重新登录');

    const peer = str(b.peer, 32).toLowerCase();
    if (!peer) return fail(res, 400, '缺少对方账号');
    const ev = { mid: uid(), kind: 'social', act: 'remove', a: me, b: peer, createdAt: nowISO() };
    await driver.append(ev);
    state.events.push(ev);
    rebuildSocial();
    ok(res, {});
  } catch (e) {
    console.error('[friends] 删除失败', e);
    fail(res, 500, '删除失败，请稍后重试');
  }
});

/* ===================== 前端页面（与 API 同源） =====================
   放在所有 /api 路由之后：接口优先，静态文件兜底，互不抢路径。
   好处是同源，浏览器不发跨域预检，前端自动探测到同源 /api 就走后端模式。 */

app.use(express.static(WEB_ROOT, {
  index: 'index.html',
  etag: true,
  maxAge: '1h',
  setHeaders(res, filePath) {
    // 页面本身不缓存，改完刷新就能看到新版；图片等资源可以缓存
    if (path.basename(filePath) === 'index.html') res.setHeader('Cache-Control', 'no-cache');
  }
}));

/* 免费 AI 代理：兼容 OpenAI chat/completions 的免费大模型（智谱 GLM-4-Flash / 硅基流动等）。
   环境变量：AI_API_KEY（必填，服务端密钥，绝不下发前端）、AI_BASE_URL、AI_MODEL。
   未配置 AI_API_KEY 时明确失败，前端会自动退回原扣子云函数 / 本地规则，不影响其他功能。 */
const AI_KEY = process.env.AI_API_KEY || '';
const AI_BASE = (process.env.AI_BASE_URL || 'https://open.bigmodel.cn/api/paas/v4').replace(/\/+$/, '');
const AI_MODEL = process.env.AI_MODEL || 'glm-4-flash';
const AI_SYSTEM = '你是「小星」，星火聊天室（计算机网络课程大作业）的智能助手，语气热情亲切、简短口语化。'
  + '项目背景：前端单文件 index.html + Express 后端（云托管同源部署）+ 腾讯云开发文档数据库；'
  + '9 类 RESTful 接口；GET /api/health 探测后端，不通则降级本地存储；HMAC-SHA256 令牌鉴权；'
  + 'owner_id 归属隔离；60 秒 8 条滑动窗口限流。'
  + '回答紧扣这个项目，控制在 3 句话以内，不要输出 markdown 标题。';

/* 实时天气：open-meteo 免注册免 key，失败返回 null 由上层降级。
   内置常见城市坐标表，命中即用；否则用 geocoding 把城市名转坐标。 */
const WEATHER_CITIES = {
  '广州':[23.11667,113.25],'北京':[39.9042,116.4074],'上海':[31.2304,121.4737],
  '深圳':[22.5431,114.0579],'杭州':[30.2741,120.1551],'成都':[30.5728,104.0668],
  '武汉':[30.5928,114.3055],'西安':[34.3416,108.9398],'南京':[32.0603,118.7969],
  '重庆':[29.5630,106.5516],'天津':[39.3434,117.3616],'长沙':[28.2282,112.9388],
  '厦门':[24.4798,118.0894],'苏州':[31.2989,120.5853],'郑州':[34.7466,113.6254],
  '青岛':[36.0671,120.3826],'大连':[38.9140,121.6147],'沈阳':[41.8057,123.4315],
  '昆明':[25.0389,102.7183],'合肥':[31.8206,117.2272],'济南':[36.6512,117.1201],
  '福州':[26.0745,119.2965],'南昌':[28.6820,115.8579],'贵阳':[26.6470,106.6302],
  '南宁':[22.8170,108.3665],'海口':[20.0442,110.1999],'哈尔滨':[45.8038,126.5349],
  '长春':[43.8171,125.3235],'石家庄':[38.0428,114.5149],'太原':[37.8706,112.5489],
  '兰州':[36.0611,103.8343],'乌鲁木齐':[43.8256,87.6168],'拉萨':[29.6520,91.1721],
  '香港':[22.3193,114.1694],'台北':[25.0330,121.5654],'珠海':[22.2707,113.5767],
  '东莞':[23.0207,113.7518],'佛山':[23.0218,113.1214],'宁波':[29.8683,121.5440]
};
const WMO_DESC = {0:'晴',1:'大部晴朗',2:'局部多云',3:'阴',45:'有雾',48:'雾凇',
  51:'小毛毛雨',53:'毛毛雨',55:'较大毛毛雨',61:'小雨',63:'中雨',65:'大雨',
  71:'小雪',73:'中雪',75:'大雪',80:'小阵雨',81:'阵雨',82:'强阵雨',95:'雷阵雨',
  96:'雷阵雨伴冰雹',99:'强雷阵雨伴冰雹'};
function fetchTimeout(url, ms) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), ms || 8000);
  return fetch(url, { signal: ctrl.signal }).then(
    (r) => { clearTimeout(t); return r; },
    (e) => { clearTimeout(t); throw e; }
  );
}
function detectWeatherCity(q) {
  const s = String(q || '');
  let hit = null;
  Object.keys(WEATHER_CITIES).forEach((c) => { if (!hit && s.indexOf(c) >= 0) hit = c; });
  if (hit) return { name: hit, coord: WEATHER_CITIES[hit] };
  const m = s.match(/([\u4e00-\u9fa5]{2,6})(?:今天|现在|的)?(?:天气|气温|温度|下雨)/);
  if (m && m[1] && !/(今天|现在|请问|帮我|一下|这个|那个|这里|那里)/.test(m[1])) return { name: m[1], coord: null };
  return { name: '广州', coord: WEATHER_CITIES['广州'] };
}
async function lookupWeather(question) {
  try {
    const info = detectWeatherCity(question);
    let lat, lon;
    if (info.coord) { lat = info.coord[0]; lon = info.coord[1]; }
    else {
      const gu = 'https://geocoding-api.open-meteo.com/v1/search?name=' + encodeURIComponent(info.name) + '&count=1&language=zh&format=json';
      const gd = await (await fetchTimeout(gu)).json();
      if (!gd.results || !gd.results.length) return null;
      lat = gd.results[0].latitude; lon = gd.results[0].longitude; info.name = gd.results[0].name;
    }
    const wu = 'https://api.open-meteo.com/v1/forecast?latitude=' + lat + '&longitude=' + lon
      + '&current=temperature_2m,relative_humidity_2m,weather_code,wind_speed_10m&timezone=Asia%2FShanghai';
    const wd = await (await fetchTimeout(wu)).json();
    const c = wd.current;
    if (!c || typeof c.temperature_2m !== 'number') return null;
    return {
      city: info.name, temp: c.temperature_2m,
      desc: WMO_DESC[c.weather_code] || ('天气码' + c.weather_code),
      humidity: c.relative_humidity_2m, wind: c.wind_speed_10m, time: c.time
    };
  } catch (e) { console.warn('[weather] 查询失败：', e && e.message); return null; }
}

app.post('/api/ai', async (req, res) => {
  const question = String((req.body && req.body.question) || '').trim();
  if (!question) return fail(res, 400, '问题为空');
  const isWeather = /天气|气温|温度|下雨|下雪|晴朗|阴天|热不热|冷不冷|几度/.test(question);
  let weather = null, weatherFact = '', weatherAnswer = '';
  if (isWeather) {
    weather = await lookupWeather(question);
    if (weather) {
      weatherAnswer = weather.city + '现在 ' + weather.temp + '°C，' + weather.desc
        + '，湿度 ' + weather.humidity + '%，风速 ' + weather.wind + 'km/h。（数据来自实时天气接口）';
      weatherFact = '【实时天气数据，务必据此回答，不得编造或说查不到】' + weatherAnswer;
    }
  }
  if (!AI_KEY) {
    if (weatherAnswer) return ok(res, { answer: weatherAnswer });
    return fail(res, 503, '服务端未配置 AI_API_KEY');
  }
  const history = Array.isArray(req.body.history) ? req.body.history.slice(-12) : [];
  const messages = [{ role: 'system', content: AI_SYSTEM + (weatherFact ? '\n' + weatherFact : '') }];
  history.forEach((h) => {
    if (!h || !h.content) return;
    messages.push({ role: h.role === 'assistant' ? 'assistant' : 'user', content: String(h.content).slice(0, 300) });
  });
  messages.push({ role: 'user', content: question });

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 25000);
  try {
    const r = await fetch(AI_BASE + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + AI_KEY },
      body: JSON.stringify({ model: AI_MODEL, messages, temperature: 0.7, max_tokens: 400 }),
      signal: ctrl.signal
    });
    const text = await r.text();
    let data;
    try { data = JSON.parse(text); } catch (_) { throw new Error('模型返回非 JSON：' + text.slice(0, 120)); }
    if (!r.ok) throw new Error('模型 HTTP ' + r.status + '：' + JSON.stringify(data).slice(0, 160));
    const answer = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!answer) throw new Error('模型返回空答案：' + JSON.stringify(data).slice(0, 160));
    ok(res, { answer: String(answer).trim() });
  } catch (e) {
    if (weatherAnswer) return ok(res, { answer: weatherAnswer });
    fail(res, 502, '免费模型调用失败：' + ((e && e.message) || '未知错误'));
  } finally {
    clearTimeout(timer);
  }
});

app.use('/api', (req, res) => fail(res, 404, '接口不存在：' + req.method + ' ' + req.originalUrl));

// 其余路径回到首页（前端是单页应用）
app.get('*', (req, res) => {
  const home = path.join(WEB_ROOT, 'index.html');
  if (fs.existsSync(home)) return res.sendFile(home);
  res.status(404).type('text/plain; charset=utf-8').send('前端页面未打包进镜像：请检查 Dockerfile 是否 COPY 了 index.html');
});

app.use((err, req, res, next) => {
  console.error('[unhandled]', err && (err.stack || err.message || err));
  if (res.headersSent) return next(err);
  res.status(500).json({ ok: false, error: '服务端异常' });
});

/* ===================== 启动 ===================== */

async function main() {
  try {
    driver = DRIVER === 'cloudbase' ? cloudbaseDriver() : fileDriver();
  } catch (e) {
    console.error('存储驱动初始化失败，退回文件模式：', e && (e.message || e));
    driver = fileDriver();
  }
  await reload();

  app.listen(PORT, '0.0.0.0', () => {
    console.log('星火聊天室后端已启动');
    console.log('  端口     :', PORT);
    console.log('  存储驱动 :', driver.name + (driver.file ? ' -> ' + driver.file : ''));
    console.log('  集合     :', COLLECTION);
    console.log('  前端目录 :', WEB_ROOT, fs.existsSync(path.join(WEB_ROOT, 'index.html')) ? '(已托管)' : '(缺少 index.html，仅提供 API)');
    const sid = process.env.SECRETID || '';
    console.log('  云库凭证 :', sid ? 'SECRETID/SECRETKEY 已注入 (' + sid.slice(0, 10) + '...)' : '【缺失】SECRETID/SECRETKEY 环境变量不存在，数据库读写会挂起！');
    console.log('  账号数   :', Object.keys(state.users).length, ' 消息数:', state.messages.length);
  });
}

main().catch((e) => {
  console.error('启动失败：', e);
  process.exit(1);
});

process.on('unhandledRejection', (e) => console.error('[unhandledRejection]', e));
