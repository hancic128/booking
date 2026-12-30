// 免费咨询预约：公开预约页 + 管理后台，零外部依赖。
// 管理后台与 /api/admin/* 不在应用内做认证，必须由前置 nginx（Authelia）保护。
import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFileSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, getSettings, saveSettings, nowIso } from './db.js';
import { sendMail, sendSesTemplateMail } from './mailer.js';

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
const STATUSES = new Set(['pending', 'confirmed', 'completed', 'cancelled']);
const STATUS_TRANSITIONS = {
  pending: new Set(['confirmed', 'cancelled']),
  confirmed: new Set(['completed', 'cancelled']),
  completed: new Set(['confirmed']),
  cancelled: new Set(['pending']),
};
const MIN_DAYS_AHEAD = 3;
const SLOT_MINUTES = 60;
const MIN_PROBLEM_LEN = 40;
const BOOKING_RATE_LIMIT = Number(process.env.BOOKING_RATE_LIMIT || 8);
const BOOKING_RATE_WINDOW_MS = Number(process.env.BOOKING_RATE_WINDOW_MS || 10 * 60 * 1000);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const NOTIFY_WEBHOOK_URL = process.env.NOTIFY_WEBHOOK_URL || '';
const NOTIFY_WEBHOOK_TOKEN = process.env.NOTIFY_WEBHOOK_TOKEN || '';
const PUBLIC_BASE_URL = (process.env.PUBLIC_BASE_URL || 'https://consult.hancic.site').replace(/\/$/, '');
seedNotifySettings();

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

function httpError(message, status) {
  const err = new Error(message);
  err.status = status;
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
function normalizeSettings(input, current = {}) {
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
    if (!Number.isInteger(daysAhead) || daysAhead < MIN_DAYS_AHEAD || daysAhead > 90) {
      throw badRequest(`提前开放天数需在 ${MIN_DAYS_AHEAD}–90 之间`);
    }
  }
  const rawUrl = input.notifyWebhookUrl === undefined ? (current.notifyWebhookUrl || '') : input.notifyWebhookUrl;
  const rawToken = input.notifyWebhookToken === undefined ? (current.notifyWebhookToken || '') : input.notifyWebhookToken;
  const notifyWebhookUrl = typeof rawUrl === 'string' ? rawUrl.trim() : '';
  const notifyWebhookToken = typeof rawToken === 'string' ? rawToken.trim() : '';
  if (notifyWebhookUrl && !/^https?:\/\//.test(notifyWebhookUrl)) throw badRequest('Bluebird webhook 地址需要以 http:// 或 https:// 开头');
  if (notifyWebhookUrl.length > 500) throw badRequest('Bluebird webhook 地址过长');
  if (notifyWebhookToken.length > 200) throw badRequest('Bluebird token 过长');
  return { weekly, blockedDates, daysAhead, notifyWebhookUrl, notifyWebhookToken, notifySeeded: true };
}

// ---------- 可约时段（按 60 分钟区间检测重叠，而不是只比 slot 字符串） ----------
function activeBookingRows() {
  return db.prepare("SELECT id, slot FROM bookings WHERE status <> 'cancelled'").all();
}

function slotStartMinutes(slot) {
  const [y, m, d] = slot.slice(0, 10).split('-').map(Number);
  const [hh, mm] = slot.slice(11, 16).split(':').map(Number);
  return Math.floor(Date.UTC(y, m - 1, d) / 60000) + hh * 60 + mm;
}

function hasSlotOverlap(startMinutes, active, excludeId) {
  return active.some((b) => b.id !== excludeId && Math.abs(slotStartMinutes(b.slot) - startMinutes) < SLOT_MINUTES);
}

function computeAllDays(settings, active = []) {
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
      times = configured.filter((t) => !hasSlotOverlap(slotStartMinutes(date + ' ' + t), active));
      if (!times.length) {
        status = 'full';
        reason = '已约满';
      }
    }
    out.push({ date, weekday: dow, times, status, reason });
  }
  return out;
}

function computeDays(settings, active = []) {
  return computeAllDays(settings, active)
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
  if (!email) throw badRequest('请填写邮箱');
  if (wechat.length > 120) throw badRequest('微信号不能超过 120 字');
  if (email.length > 120) throw badRequest('邮箱不能超过 120 字');
  if (!EMAIL_RE.test(email)) throw badRequest('邮箱格式不对');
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

function bookingPublicPayload(row) {
  return {
    code: row.code,
    slot: row.slot,
    slot_end: row.slot_end,
    status: row.status,
    cancel_reason: row.cancel_reason || '',
    name: row.name,
    title: row.title,
    identity: row.identity,
    scale: row.scale,
    industry: row.industry,
    role: row.role,
    wechat: row.wechat,
    email: row.email,
    problem: row.problem,
    note: row.note,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

// ---------- 通知（Bluebird webhook → Bark / 飞书等） ----------
function seedNotifySettings() {
  const settings = getSettings(db);
  if (settings.notifySeeded) return;
  if (!settings.notifyWebhookUrl && NOTIFY_WEBHOOK_URL) settings.notifyWebhookUrl = NOTIFY_WEBHOOK_URL;
  if (!settings.notifyWebhookToken && NOTIFY_WEBHOOK_TOKEN) settings.notifyWebhookToken = NOTIFY_WEBHOOK_TOKEN;
  settings.notifySeeded = true;
  saveSettings(db, settings);
}

function notifyConfig() {
  const settings = getSettings(db);
  return {
    url: (settings.notifyWebhookUrl || '').trim(),
    token: (settings.notifyWebhookToken || '').trim(),
  };
}

async function notifyWebhook(title, body, event) {
  const { url, token } = notifyConfig();
  if (!url || !token) return;
  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'authorization': 'Bearer ' + token,
      },
      body: JSON.stringify({ title, body, event }),
      signal: AbortSignal.timeout(5000),
    });
    if (!res.ok) console.warn('通知发送失败：HTTP ' + res.status);
  } catch (err) {
    console.warn('通知发送失败：' + (err && err.message ? err.message : err));
  }
}

function statusLabel(status) {
  return status === 'pending' ? '待确认'
    : status === 'confirmed' ? '已确认'
      : status === 'completed' ? '已完成'
        : status === 'cancelled' ? '已取消' : status;
}

function allowedTransition(from, to) {
  if (from === to) return true;
  return !!(STATUS_TRANSITIONS[from] && STATUS_TRANSITIONS[from].has(to));
}

function transitionAction(from, to) {
  if (from === to) return null;
  if (to === 'confirmed') return from === 'completed' ? 'reopened' : 'confirmed';
  if (to === 'cancelled') return 'cancelled';
  if (to === 'completed') return 'completed';
  if (to === 'pending') return 'restored';
  return 'updated';
}

function bookingNotifyText(row) {
  const fullName = (row.name || '') + (row.title || '');
  const identity = row.identity === 'company' ? '公司' : row.identity === 'individual' ? '个人' : (row.company || '');
  const lines = [
    '预约码：' + (row.code || ''),
    '时间：' + row.slot + '–' + (row.slot_end || '') + '（北京时间）',
    '状态：' + statusLabel(row.status),
    '称呼：' + fullName + (identity ? ' · ' + identity : ''),
  ];
  if (row.scale) lines.push('规模：' + row.scale);
  if (row.industry) lines.push('行业：' + row.industry);
  if (row.role) lines.push('角色：' + row.role);
  if (row.wechat) lines.push('微信：' + row.wechat);
  if (row.email) lines.push('邮箱：' + row.email);
  if (row.problem) lines.push('问题：' + row.problem);
  if (row.note) lines.push('备注：' + row.note);
  if (row.cancel_reason) lines.push('取消理由：' + row.cancel_reason);
  if (row.consent) lines.push('案例展示：同意（脱敏）');
  lines.push('管理后台：https://consult.hancic.site/admin');
  return lines.join('\n');
}

function notifyBooking(action, row) {
  const labels = {
    created: '新预约',
    confirmed: '预约已确认',
    completed: '预约已完成',
    cancelled: '预约已取消',
    restored: '预约已恢复为待确认',
    reopened: '预约已重新确认',
    deleted: '预约已删除',
  };
  const fullName = (row.name || '') + (row.title || '');
  const title = (labels[action] || '预约变动') + ' · ' + row.slot + ' · ' + fullName;
  void notifyWebhook(title, bookingNotifyText(row), 'booking.' + action);
}

// ---------- 访客邮件 ----------
function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}

function bookingPublicUrl(row) {
  return PUBLIC_BASE_URL + '/booking/' + row.code;
}

function bookingEmailContent(row, action) {
  const fullName = (row.name || '') + (row.title || '');
  const identity = row.identity === 'company' ? '公司' : '个人';
  const link = bookingPublicUrl(row);
  const titles = {
    created: '预约已提交',
    confirmed: '预约已确认',
    completed: '预约已完成',
    cancelled: '预约已取消',
    restored: '预约已恢复为待确认',
    reopened: '预约已重新确认',
  };
  const subject = (titles[action] || '预约状态更新') + ' · ' + row.slot + ' · ' + fullName;
  const lines = [
    '预约码：' + row.code,
    '预约时间：' + row.slot + '–' + (row.slot_end || '') + '（北京时间）',
    '当前状态：' + statusLabel(row.status),
    '预约信息页面：' + link,
    '',
    '称呼：' + fullName,
    '身份：' + identity,
  ];
  if (identity === '公司') {
    if (row.scale) lines.push('规模：' + row.scale);
    if (row.industry) lines.push('行业：' + row.industry);
    if (row.role) lines.push('角色：' + row.role);
  }
  if (row.wechat) lines.push('微信：' + row.wechat);
  if (row.email) lines.push('邮箱：' + row.email);
  if (row.problem) lines.push('想解决的问题：' + row.problem);
  if (row.note) lines.push('备注：' + row.note);
  if (row.cancel_reason) lines.push('取消理由：' + row.cancel_reason);
  lines.push('');
  lines.push('可以打开预约信息页面查看最新状态；如需取消，请在页面里填写理由。');
  lines.push('本邮件由系统自动发送，无需回复。');
  const text = lines.join('\n');

  const detailRows = [];
  const add = (label, value) => {
    if (value) detailRows.push('<tr><th style="text-align:left;color:#74796f;font-weight:500;padding:4px 12px 4px 0;white-space:nowrap;vertical-align:top;">' + escapeHtml(label) + '</th><td style="padding:4px 0;color:#1b211d;white-space:pre-wrap;word-break:break-word;">' + escapeHtml(value) + '</td></tr>');
  };
  add('称呼', fullName);
  add('身份', identity);
  if (identity === '公司') {
    add('规模', row.scale);
    add('行业', row.industry);
    add('角色', row.role);
  }
  add('微信', row.wechat);
  add('邮箱', row.email);
  add('问题', row.problem);
  add('备注', row.note);
  add('取消理由', row.cancel_reason);
  const statusColor = row.status === 'confirmed' ? '#155645' : row.status === 'cancelled' ? '#b42318' : row.status === 'completed' ? '#0b7285' : '#8a5b14';
  const html = '<div style="font-family:-apple-system,BlinkMacSystemFont,\'Segoe UI\',Roboto,\'Helvetica Neue\',Arial,sans-serif;font-size:15px;line-height:1.7;color:#1b211d;">'
    + '<h2 style="font-size:20px;margin:0 0 6px;">' + escapeHtml(titles[action] || '预约状态更新') + '</h2>'
    + '<p style="margin:0 0 16px;color:#74796f;">预约码 <b style="color:#1b211d;">' + escapeHtml(row.code) + '</b> · 状态 <b style="color:' + statusColor + ';">' + escapeHtml(statusLabel(row.status)) + '</b></p>'
    + '<p style="margin:0 0 4px;"><b>预约时间：</b>' + escapeHtml(row.slot) + '–' + escapeHtml(row.slot_end || '') + '（北京时间）</p>'
    + '<table style="border-collapse:collapse;margin:16px 0;font-size:14px;">' + detailRows.join('') + '</table>'
    + '<p style="margin:16px 0;"><a href="' + escapeHtml(link) + '" style="display:inline-block;background:#155645;color:#fff;text-decoration:none;padding:11px 18px;border-radius:999px;font-weight:600;">查看预约信息</a></p>'
    + '<p style="color:#74796f;font-size:13px;">也可以复制链接到浏览器打开：<br><a href="' + escapeHtml(link) + '" style="color:#155645;word-break:break-all;">' + escapeHtml(link) + '</a></p>'
    + '<p style="color:#74796f;font-size:13px;">可以打开预约信息页面查看最新状态；如需取消，请在页面里填写理由。此邮件由系统自动发送，无需回复。</p>'
    + '</div>';
  return { subject, text, html };
}

async function sendUserEmail(row, action) {
  if (!row || !row.email) return;
  const { subject, text, html } = bookingEmailContent(row, action);
  const templateId = process.env.MAIL_SES_TEMPLATE_ID || '';
  if (process.env.MAIL_SES_SECRET_ID && process.env.MAIL_SES_SECRET_KEY && process.env.MAIL_SES_FROM && templateId) {
    try {
      const fullName = (row.name || '') + (row.title || '');
      await sendSesTemplateMail({
        to: row.email,
        subject,
        templateId,
        templateData: {
          code: row.code || '',
          time: row.slot + '–' + (row.slot_end || ''),
          status: statusLabel(row.status),
          name: fullName,
        },
      });
      return;
    } catch (err) {
      console.warn('SES 邮件发送失败，回退 SMTP：' + (err && err.message ? err.message : err));
    }
  }
  try {
    await sendMail({ to: row.email, subject, text, html });
  } catch (err) {
    console.warn('邮件发送失败：' + (err && err.message ? err.message : err));
  }
}

// ---------- 状态流转（后台与访客共用） ----------
function changeBookingStatus(id, status, reason) {
  const before = db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
  if (!before) throw httpError('这条预约不存在', 404);
  if (!allowedTransition(before.status, status)) {
    throw httpError('当前状态（' + statusLabel(before.status) + '）不能变更为「' + statusLabel(status) + '」', 409);
  }
  let cancelReason = '';
  if (status === 'cancelled') {
    cancelReason = typeof reason === 'string' ? reason.trim() : '';
    if (!cancelReason) throw httpError('取消预约需要填写理由', 400);
    if (cancelReason.length > 300) throw httpError('取消理由不能超过 300 字', 400);
  }
  if (status !== 'cancelled') {
    const active = activeBookingRows().filter((b) => b.id !== id);
    if (hasSlotOverlap(slotStartMinutes(before.slot), active)) {
      throw httpError('这个时段与另一条有效预约冲突，请先处理那一条', 409);
    }
  }
  db.prepare('UPDATE bookings SET status = ?, cancel_reason = ?, updated_at = ? WHERE id = ?')
    .run(status, cancelReason, nowIso(), id);
  const after = db.prepare('SELECT * FROM bookings WHERE id = ?').get(id);
  if (before.status !== status) {
    const action = transitionAction(before.status, status);
    notifyBooking(action, after);
    void sendUserEmail(after, action);
  }
  return after;
}

function newBookingCode() {
  for (let i = 0; i < 20; i++) {
    const code = randomBytes(4).toString('hex').toUpperCase();
    if (!db.prepare('SELECT 1 FROM bookings WHERE code = ?').get(code)) return code;
  }
  throw new Error('无法生成预约码');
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
      if (path === '/booking' || path === '/booking/') return sendHtml(res, 'booking.html', method === 'HEAD');
      if (path.startsWith('/booking/')) return sendHtml(res, 'booking.html', method === 'HEAD');
      if (path === '/ui.js') return sendAsset(res, 'ui.js', 'application/javascript; charset=utf-8', method === 'HEAD', 'no-cache');
      if (path === '/qr.png') return sendAsset(res, 'qr.png', 'image/png', method === 'HEAD');
      if (path === '/qr.svg') return sendAsset(res, 'qr.svg', 'image/svg+xml; charset=utf-8', method === 'HEAD');
      if (path === '/favicon.ico') return sendAsset(res, 'favicon.ico', 'image/x-icon', method === 'HEAD', 'no-cache');
      if (path === '/favicon.png') return sendAsset(res, 'favicon.png', 'image/png', method === 'HEAD', 'no-cache');
      if (path === '/favicon.svg') return sendAsset(res, 'favicon.svg', 'image/svg+xml; charset=utf-8', method === 'HEAD', 'no-cache');
      if (path === '/hancic-mark.svg') return sendAsset(res, 'hancic-mark.svg', 'image/svg+xml; charset=utf-8', method === 'HEAD', 'no-cache');
      if (path === '/hancic-mark-light.svg') return sendAsset(res, 'hancic-mark-light.svg', 'image/svg+xml; charset=utf-8', method === 'HEAD', 'no-cache');
    }

    if (path === '/api/health' && method === 'GET') {
      return send(res, 200, { ok: true, version: VERSION });
    }

    // 可约时段
    if (path === '/api/slots' && method === 'GET') {
      const settings = getSettings(db);
      const allDays = computeAllDays(settings, activeBookingRows());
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
      const days = computeDays(settings, activeBookingRows());
      const date = body.slot.slice(0, 10);
      const time = body.slot.slice(11, 16);
      const day = days.find((d) => d.date === date);
      if (!day || !day.times.includes(time)) {
        return send(res, 409, { error: '这个时段已经约走或不可用，请换一个时间' });
      }
      const id = randomBytes(8).toString('hex');
      const code = newBookingCode();
      const now = nowIso();
      const slotEnd = addMinutes(time, 60);
      try {
        db.prepare(
          `INSERT INTO bookings (id, code, name, title, company, contact, identity, scale, industry, role, wechat, email, problem, note, cancel_reason, consent, slot, slot_end, status, created_at, updated_at, ip)
           VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`
        ).run(
          id, code, body.name, body.title, body.company, body.contact, body.identity,
          body.scale, body.industry, body.role, body.wechat, body.email,
          body.problem, body.note, '', body.consent, body.slot, slotEnd, 'pending', now, now, ip
        );
      } catch (err) {
        if (String(err && err.message).includes('UNIQUE')) {
          return send(res, 409, { error: '这个时段刚被约走，请换一个时间' });
        }
        throw err;
      }
      const createdRow = {
        id, code, name: body.name, title: body.title, company: body.company, identity: body.identity,
        scale: body.scale, industry: body.industry, role: body.role,
        wechat: body.wechat, email: body.email, problem: body.problem, note: body.note,
        cancel_reason: '', consent: body.consent, slot: body.slot, slot_end: slotEnd, status: 'pending',
      };
      notifyBooking('created', createdRow);
      void sendUserEmail(createdRow, 'created');
      return send(res, 201, {
        ok: true, id, code, slot: body.slot, slotEnd,
        url: PUBLIC_BASE_URL + '/booking/' + code,
      });
    }

    // 访客侧预约信息页（预约码即凭据，不暴露内部 id / IP）
    const publicBooking = path.match(/^\/api\/bookings\/([A-Za-z0-9]{6,16})$/);
    if (publicBooking && method === 'GET') {
      const code = publicBooking[1].toUpperCase();
      const row = db.prepare('SELECT * FROM bookings WHERE code = ?').get(code);
      if (!row) return send(res, 404, { error: '预约不存在或预约码不对' });
      return send(res, 200, { booking: bookingPublicPayload(row) });
    }

    const publicCancel = path.match(/^\/api\/bookings\/([A-Za-z0-9]{6,16})\/cancel$/);
    if (publicCancel && method === 'POST') {
      if (rateLimited('cancel:' + ip, 20, 10 * 60 * 1000)) {
        return send(res, 429, { error: '操作太频繁，请稍后再试' });
      }
      const code = publicCancel[1].toUpperCase();
      const row = db.prepare('SELECT * FROM bookings WHERE code = ?').get(code);
      if (!row) return send(res, 404, { error: '预约不存在或预约码不对' });
      if (row.status === 'cancelled') return send(res, 409, { error: '这条预约已经取消' });
      if (row.status === 'completed') return send(res, 409, { error: '已完成的预约不能取消' });
      const body = await readBody(req);
      const reason = typeof body.reason === 'string' ? body.reason : '';
      const after = changeBookingStatus(row.id, 'cancelled', reason);
      return send(res, 200, { ok: true, booking: bookingPublicPayload(after) });
    }

    // 管理接口：由前置 nginx（Authelia）保护，应用内不再做认证
    if (path.startsWith('/api/admin/')) {
      if (path === '/api/admin/settings' && method === 'GET') {
        return send(res, 200, { settings: getSettings(db), today: beijingToday() });
      }

      if (path === '/api/admin/settings' && method === 'PUT') {
        const body = await readBody(req);
        const settings = normalizeSettings(body, getSettings(db));
        saveSettings(db, settings);
        return send(res, 200, { settings });
      }


      if (path === '/api/admin/bookings/upcoming' && method === 'GET') {
        const raw = Number(url.searchParams.get('limit') || 20);
        const limit = Math.min(50, Math.max(1, Number.isFinite(raw) ? Math.floor(raw) : 20));
        const from = beijingToday() + ' 00:00';
        const rows = db.prepare(
          "SELECT * FROM bookings WHERE slot >= ? AND status IN ('pending', 'confirmed') ORDER BY slot ASC, created_at ASC LIMIT ?"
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
        const counts = { pending: 0, confirmed: 0, completed: 0, cancelled: 0 };
        for (const b of rows) counts[b.status] = (counts[b.status] || 0) + 1;
        return send(res, 200, { month, bookings, counts });
      }

      const m = path.match(/^\/api\/admin\/bookings\/([A-Za-z0-9_-]+)$/);
      if (m && method === 'PATCH') {
        const id = m[1];
        const body = await readBody(req);
        const status = typeof body.status === 'string' ? body.status : '';
        if (!STATUSES.has(status)) throw badRequest('状态不对');
        const row = changeBookingStatus(id, status, body.reason);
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
