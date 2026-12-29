// 免费咨询预约：公开预约页 + 管理后台，零外部依赖。
// 管理后台与 /api/admin/* 不在应用内做认证，必须由前置 nginx（Authelia）保护。
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, getSettings, saveSettings, nowIso } from './db.js';

const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || '0.0.0.0';
const VERSION = process.env.APP_VERSION || 'dev';
// 线上由 nginx 反代：只信任 nginx 写入的 X-Real-IP（应用端口仅本机/容器网络可达）。
// 本地直接访问（没有 nginx）时不读任何转发头，避免伪造 IP 绕过限速。
const TRUST_PROXY = process.env.TRUST_PROXY === '1';
const HERE = dirname(fileURLToPath(import.meta.url));
const db = openDb();

const TZ = 'Asia/Shanghai';
const TIME_RE = /^([01]\d|2[0-3]):(00|30)$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const SLOT_RE = /^\d{4}-\d{2}-\d{2} ([01]\d|2[0-3]):[0-5]\d$/;
const STATUSES = new Set(['pending', 'confirmed', 'cancelled']);
const MIN_PROBLEM_LEN = 40;
const BOOKING_RATE_LIMIT = Number(process.env.BOOKING_RATE_LIMIT || 8);
const BOOKING_RATE_WINDOW_MS = Number(process.env.BOOKING_RATE_WINDOW_MS || 10 * 60 * 1000);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NOTIFY_WEBHOOK_URL = process.env.NOTIFY_WEBHOOK_URL || '';
const NOTIFY_WEBHOOK_TOKEN = process.env.NOTIFY_WEBHOOK_TOKEN || '';

// ---------- 基础工具 ----------
const pad2 = (n) => String(n).padStart(2, '0');

function send(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
  });
  res.end(body);
}

const HTML_HEADERS = {
  'content-type': 'text/html; charset=utf-8',
  'cache-control': 'no-cache',
  'x-content-type-options': 'nosniff',
};

function sendHtml(res, name, headOnly) {
  const file = join(HERE, name);
  if (!existsSync(file)) return send(res, 500, { error: 'missing page: ' + name });
  const body = readFileSync(file);
  res.writeHead(200, { ...HTML_HEADERS, 'content-length': body.length });
  res.end(headOnly ? undefined : body);
}

function sendAsset(res, name, type, headOnly, cacheControl = 'public, max-age=86400') {
  const file = join(HERE, name);
  if (!existsSync(file)) return send(res, 404, { error: 'not found' });
  const body = readFileSync(file);
  res.writeHead(200, {
    'content-type': type,
    'content-length': body.length,
    'cache-control': cacheControl,
  });
  res.end(headOnly ? undefined : body);
}

function badRequest(message) {
  const err = new Error(message);
  err.status = 400;
  return err;
}

async function readBody(req, limit = 64 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) {
      const err = new Error('请求内容过大');
      err.status = 413;
      throw err;
    }
    chunks.push(c);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw badRequest('请求格式不对');
  }
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const real = req.headers['x-real-ip'];
    if (typeof real === 'string' && real.trim()) return real.trim();
  }
  return req.socket.remoteAddress || 'unknown';
}

// ---------- 限速（内存） ----------
const buckets = new Map();
function rateLimited(key, limit, windowMs) {
  const now = Date.now();
  const list = (buckets.get(key) || []).filter((t) => now - t < windowMs);
  list.push(now);
  buckets.set(key, list);
  return list.length > limit;
}

// ---------- 北京时间日期 ----------
function beijingDateBase() {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date());
  const get = (t) => parts.find((p) => p.type === t).value;
  return Date.UTC(+get('year'), +get('month') - 1, +get('day'));
}

function beijingToday() {
  const base = beijingDateBase();
  const d = new Date(base);
  return d.getUTCFullYear() + '-' + pad2(d.getUTCMonth() + 1) + '-' + pad2(d.getUTCDate());
}

function addMinutes(time, minutes) {
  const [h, m] = time.split(':').map(Number);
  const total = h * 60 + m + minutes;
  return pad2(Math.floor(total / 60) % 24) + ':' + pad2(total % 60);
}

// ---------- 设置校验 ----------
function normalizeSettings(input) {
  if (!input || typeof input !== 'object') throw badRequest('设置格式不对');
  const w = input.weekly && typeof input.weekly === 'object' ? input.weekly : {};
  const weekly = {};
  for (let d = 0; d < 7; d++) {
    const raw = Array.isArray(w[d]) ? w[d] : Array.isArray(w[String(d)]) ? w[String(d)] : [];
    const times = [...new Set(raw.filter((t) => typeof t === 'string' && TIME_RE.test(t)))].sort();
    if (times.length > 12) throw badRequest('每天最多 12 个时段');
    weekly[String(d)] = times;
  }

  const rawBlocked = Array.isArray(input.blockedDates) ? input.blockedDates : [];
  const blockedDates = [...new Set(rawBlocked.filter((s) => typeof s === 'string' && DATE_RE.test(s)))].sort();
  if (blockedDates.length > 365) throw badRequest('关闭日期太多了');

  let daysAhead = 30;
  if (input.daysAhead !== undefined && input.daysAhead !== null) {
    daysAhead = Number(input.daysAhead);
    if (!Number.isInteger(daysAhead) || daysAhead < 1 || daysAhead > 90) {
      throw badRequest('提前开放天数需在 1–90 之间');
    }
  }
  return { weekly, blockedDates, daysAhead };
}

// ---------- 可约时段 ----------
function activeTaken() {
  const rows = db.prepare("SELECT slot FROM bookings WHERE status <> 'cancelled'").all();
  return new Set(rows.map((r) => r.slot));
}

function computeAllDays(settings, taken) {
  const blocked = new Set(settings.blockedDates || []);
  const base = beijingDateBase();
  const out = [];
  for (let i = 1; i <= settings.daysAhead; i++) {
    const dt = new Date(base + i * 86400000);
    const y = dt.getUTCFullYear();
    const m = dt.getUTCMonth();
    const d = dt.getUTCDate();
    const date = y + '-' + pad2(m + 1) + '-' + pad2(d);
    const dow = dt.getUTCDay();
    const configured = settings.weekly[String(dow)] || [];
    let status = 'available';
    let reason = '';
    let times = [];
    if (blocked.has(date)) {
      status = 'blocked';
      reason = '已关闭';
    } else if (!configured.length) {
      status = 'unavailable';
      reason = '当天无时段';
    } else {
      times = configured.filter((t) => !taken.has(date + ' ' + t));
      if (!times.length) {
        status = 'full';
        reason = '已约满';
      }
    }
    out.push({ date, weekday: dow, times, status, reason });
  }
  return out;
}

function computeDays(settings, taken) {
  return computeAllDays(settings, taken)
    .filter((d) => d.status === 'available')
    .map(({ date, weekday, times }) => ({ date, weekday, times }));
}

// ---------- 校验预约内容 ----------
function normalizeBooking(body) {
  if (!body || typeof body !== 'object') throw badRequest('请求格式不对');
  const str = (v) => (typeof v === 'string' ? v.trim() : '');
  const name = str(body.name);
  const title = str(body.title);
  const identity = str(body.identity);
  let scale = str(body.scale);
  let industry = str(body.industry);
  let role = str(body.role);
  const wechat = str(body.wechat);
  const email = str(body.email);
  const problem = str(body.problem);
  const note = str(body.note);
  const slot = str(body.slot);

  if (!name || name.length > 60) throw badRequest('称呼不能为空，且不超过 60 字');
  if (!['先生', '女士'].includes(title)) throw badRequest('请选择先生或女士');
  if (!['company', 'individual'].includes(identity)) throw badRequest('请选择公司或个人');
  if (identity === 'company') {
    if (!scale) throw badRequest('请选择公司规模');
    if (!industry) throw badRequest('请选择行业');
    if (!role) throw badRequest('请选择角色');
    if (scale.length > 40 || industry.length > 80 || role.length > 80) {
      throw badRequest('规模 / 行业 / 角色内容过长');
    }
  } else {
    scale = '';
    industry = '';
    role = '';
  }
  if (!wechat && !email) throw badRequest('微信和邮箱至少填一个');
  if (wechat.length > 120) throw badRequest('微信号不能超过 120 字');
  if (email.length > 120) throw badRequest('邮箱不能超过 120 字');
  if (email && !EMAIL_RE.test(email)) throw badRequest('邮箱格式不对');
  if (!problem) throw badRequest('请填写最想解决的问题');
  if (problem.length < MIN_PROBLEM_LEN) {
    throw badRequest(`问题描述不够具体，请至少写 ${MIN_PROBLEM_LEN} 字，说明现状、已尝试的方法和期望结果`);
  }
  if (problem.length > 1000) throw badRequest('问题不能超过 1000 字');
  if (note.length > 500) throw badRequest('备注不能超过 500 字');
  if (!SLOT_RE.test(slot)) throw badRequest('时段格式不对');

  // company / contact 保留给旧数据/旧展示兼容；新字段才是结构化的信息来源。
  const company = identity === 'company' ? '公司' : '个人';
  const contact = [
    wechat ? '微信：' + wechat : '',
    email ? '邮箱：' + email : '',
  ].filter(Boolean).join('；');
  return {
    name, title, company, contact, identity, scale, industry, role,
    wechat, email, problem, note, slot, consent: body.consent ? 1 : 0,
  };
}

function bookingPayload(row) {
  return { ...row, consent: !!row.consent };
}

// ---------- 通知（Bluebird webhook → Bark / 飞书等） ----------
async function notifyWebhook(title, body, event) {
  if (!NOTIFY_WEBHOOK_URL || !NOTIFY_WEBHOOK_TOKEN) return;
  try {
    const res = await fetch(NOTIFY_WEBHOOK_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': 'Bearer ' + NOTIFY_WEBHOOK_TOKEN,
      },
      body: JSON.stringify({ title, body, event }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.warn('通知发送失败：HTTP ' + res.status);
  } catch (err) {
    console.warn('通知发送失败：' + (err && err.message ? err.message : err));
  }
}

function bookingNotifyText(row) {
  const fullName = (row.name || '') + (row.title || '');
  const identity = row.identity === 'company' ? '公司' : row.identity === 'individual' ? '个人' : (row.company || '');
  const lines = [
    '时间：' + row.slot + '–' + (row.slot_end || '') + '（北京时间）',
    '称呼：' + fullName + (identity ? ' · ' + identity : ''),
  ];
  if (row.scale) lines.push('规模：' + row.scale);
  if (row.industry) lines.push('行业：' + row.industry);
  if (row.role) lines.push('角色：' + row.role);
  if (row.wechat) lines.push('微信：' + row.wechat);
  if (row.email) lines.push('邮箱：' + row.email);
  if (row.problem) lines.push('问题：' + row.problem);
  if (row.note) lines.push('备注：' + row.note);
  if (row.consent) lines.push('案例展示：同意（脱敏）');
  lines.push('管理后台：https://consult.hancic.site/admin');
  return lines.join('\n');
}

function notifyBooking(action, row) {
  const labels = {
    created: '新预约',
    confirmed: '预约已确认',
    cancelled: '预约已取消',
    restored: '预约已恢复为待确认',
    deleted: '预约已删除',
  };
  const fullName = (row.name || '') + (row.title || '');
  const title = (labels[action] || '预约变动') + ' · ' + row.slot + ' · ' + fullName;
  void notifyWebhook(title, bookingNotifyText(row), 'booking.' + action);
}

// ---------- 路由 ----------
async function handler(req, res) {
  try {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    const method = req.method || 'GET';
    const ip = clientIp(req);

    if (method === 'GET' || method === 'HEAD') {
      if (path === '/' || path === '/index.html') return sendHtml(res, 'index.html', method === 'HEAD');
      if (path === '/admin' || path === '/admin/' || path === '/admin.html') return sendHtml(res, 'admin.html', method === 'HEAD');
      if (path === '/ui.js') return sendAsset(res, 'ui.js', 'application/javascript; charset=utf-8', method === 'HEAD', 'no-cache');
      if (path === '/qr.png') return sendAsset(res, 'qr.png', 'image/png', method === 'HEAD');
      if (path === '/qr.svg') return sendAsset(res, 'qr.svg', 'image/svg+xml; charset=utf-8', method === 'HEAD');
      if (path === '/favicon.ico') { res.writeHead(204); return res.end(); }
    }

    if (path === '/api/health' && method === 'GET') {
      return send(res, 200, { ok: true, version: VERSION });
    }

    // 可约时段
    if (path === '/api/slots' && method === 'GET') {
      const settings = getSettings(db);
      const allDays = computeAllDays(settings, activeTaken());
      const days = allDays
        .filter((d) => d.status === 'available')
        .map(({ date, weekday, times }) => ({ date, weekday, times }));
      return send(res, 200, {
        days,
        allDays,
        daysAhead: settings.daysAhead,
        today: beijingToday(),
      });
    }

    // 提交预约
    if (path === '/api/bookings' && method === 'POST') {
      if (rateLimited('booking:' + ip, BOOKING_RATE_LIMIT, BOOKING_RATE_WINDOW_MS)) {
        return send(res, 429, { error: '提交太频繁，请稍后再试' });
      }
      const body = normalizeBooking(await readBody(req));
      const settings = getSettings(db);
      const days = computeDays(settings, activeTaken());
      const date = body.slot.slice(0, 10);
      const time = body.slot.slice(11, 16);
      const day = days.find((d) => d.date === date);
      if (!day || !day.times.includes(time)) {
        return send(res, 409, { error: '这个时段已经约走或不可用，请换一个时间' });
      }
      const id = randomBytes(8).toString('hex');
      const now = nowIso();
      const slotEnd = addMinutes(time, 60);
      try {
        db.prepare(
          `INSERT INTO bookings (id, name, title, company, contact, identity, scale, industry, role, wechat, email, problem, note, consent, slot, slot_end, status, created_at, updated_at, ip)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).run(
          id, body.name, body.title, body.company, body.contact, body.identity,
          body.scale, body.industry, body.role, body.wechat, body.email,
          body.problem, body.note, body.consent, body.slot, slotEnd, 'pending', now, now, ip
        );
      } catch (err) {
        if (String(err && err.message).includes('UNIQUE')) {
          return send(res, 409, { error: '这个时段刚被约走，请换一个时间' });
        }
        throw err;
      }
      notifyBooking('created', {
        id, name: body.name, title: body.title, company: body.company, identity: body.identity,
        scale: body.scale, industry: body.industry, role: body.role,
        wechat: body.wechat, email: body.email, problem: body.problem, note: body.note,
        consent: body.consent, slot: body.slot, slot_end: slotEnd,
      });
      return send(res, 201, { ok: true, id, slot: body.slot, slotEnd });
    }

    // 管理接口：由前置 nginx（Authelia）保护，应用内不再做认证
    if (path.startsWith('/api/admin/')) {
      if (path === '/api/admin/settings' && method === 'GET') {
        return send(res, 200, { settings: getSettings(db), today: beijingToday() });
      }

      if (path === '/api/admin/settings' && method === 'PUT') {
        const body = await readBody(req);
        const settings = normalizeSettings(body);
        saveSettings(db, settings);
        return send(res, 200, { settings });
      }

      if (path === '/api/admin/bookings/upcoming' && method === 'GET') {
        const raw = Number(url.searchParams.get('limit') || 20);
        const limit = Math.min(50, Math.max(1, Number.isFinite(raw) ? Math.floor(raw) : 20));
        const from = beijingToday() + ' 00:00';
        const rows = db.prepare(
          "SELECT * FROM bookings WHERE slot >= ? AND status <> 'cancelled' ORDER BY slot ASC, created_at ASC LIMIT ?"
        ).all(from, limit);
        return send(res, 200, { bookings: rows.map(bookingPayload) });
      }

      if (path === '/api/admin/bookings' && method === 'GET') {
        const month = url.searchParams.get('month') || '';
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) throw badRequest('月份格式不对');
        const [y, m] = month.split('-').map(Number);
        const next = new Date(Date.UTC(y, m, 1));
        const from = month + '-01 00:00';
        const to = next.getUTCFullYear() + '-' + pad2(next.getUTCMonth() + 1) + '-01 00:00';
        const rows = db.prepare('SELECT * FROM bookings WHERE slot >= ? AND slot < ? ORDER BY slot ASC, created_at ASC').all(from, to);
        const bookings = rows.map(bookingPayload);
        const counts = { pending: 0, confirmed: 0, cancelled: 0 };
        for (const b of rows) counts[b.status] = (counts[b.status] || 0) + 1;
        return send(res, 200, { month, bookings, counts });
      }

      const m = path.match(/^\/api\/admin\/bookings\/([A-Za-z0-9_-]+)$/);
      if (m && method === 'PATCH') {
        const id = m[1];
        const body = await readBody(req);
        const status = typeof body.status === 'string' ? body.status : '';
        if (!STATUSES.has(status)) throw badRequest('状态不对');
        const before = db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
        if (!before) return send(res, 404, { error: '这条预约不存在' });
        try {
          db.prepare('UPDATE bookings SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso(), id);
        } catch (err) {
          if (String(err && err.message).includes('UNIQUE')) {
            return send(res, 409, { error: '这个时段已有其他预约，先处理那一条' });
          }
          throw err;
        }
        const row = db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
        if (before.status !== status) {
          const action = status === 'confirmed' ? 'confirmed' : status === 'cancelled' ? 'cancelled' : 'restored';
          notifyBooking(action, row);
        }
        return send(res, 200, { ok: true, booking: bookingPayload(row) });
      }

      if (m && method === 'DELETE') {
        const id = m[1];
        const row = db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
        if (!row) return send(res, 404, { error: '这条预约不存在' });
        db.prepare('DELETE FROM bookings WHERE id = ?').run(id);
        notifyBooking('deleted', row);
        return send(res, 200, { ok: true });
      }
    }

    return send(res, 404, { error: 'not found' });
  } catch (err) {
    if (err && err.status) return send(res, err.status, { error: err.message });
    console.error(err);
    return send(res, 500, { error: '服务器出错了，请稍后再试' });
  }
}

// ---------- 启动 ----------
let server;
const TLS_CERT = process.env.TLS_CERT;
const TLS_KEY = process.env.TLS_KEY;

if (TLS_CERT && TLS_KEY) {
  const { createServer: createHttpsServer } = await import('node:https');
  server = createHttpsServer({ cert: readFileSync(TLS_CERT), key: readFileSync(TLS_KEY) }, handler);
} else {
  server = createServer(handler);
}

server.listen(PORT, HOST, () => {
  const scheme = TLS_CERT && TLS_KEY ? 'https' : 'http';
  console.log(`预约服务已启动：${scheme}://localhost:${PORT}`);
  console.log(`管理后台：${scheme}://localhost:${PORT}/admin（需由 nginx 做访问控制）`);
  console.warn('注意：/admin 与 /api/admin/* 在应用内没有登录校验，务必放在 nginx 的 Authelia 保护之后。');
});
