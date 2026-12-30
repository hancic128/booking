// 端到端测试：起一个临时服务 + 临时数据库，跑公开预约与管理接口。
// 管理接口的访问控制由 nginx（Authelia）负责，应用内不鉴权。
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const tmp = mkdtempSync(join(tmpdir(), 'booking-test-'));
const PORT = 19000 + Math.floor(Math.random() * 800);
const base = 'http://127.0.0.1:' + PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const child = spawn(process.execPath, ['server.js'], {
  cwd: HERE,
  env: { ...process.env, PORT: String(PORT), HOST: '127.0.0.1', DB_PATH: join(tmp, 'test.db'), BOOKING_RATE_LIMIT: '100' },
  stdio: ['ignore', 'pipe', 'pipe'],
});
let stderr = '';
child.stderr.on('data', (d) => { stderr += d; });

async function req(path, opts = {}) {
  const headers = {
    ...(opts.body ? { 'content-type': 'application/json' } : {}),
    ...(opts.headers || {}),
  };
  const res = await fetch(base + path, {
    method: opts.method || 'GET',
    headers,
    body: opts.body ? JSON.stringify(opts.body) : undefined,
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch { /* html */ }
  return { status: res.status, data, text };
}

function add30(t) {
  const [h, m] = t.split(':').map(Number);
  const total = h * 60 + m + 30;
  if (total >= 24 * 60) return null;
  return String(Math.floor(total / 60)).padStart(2, '0') + ':' + String(total % 60).padStart(2, '0');
}

let exitCode = 0;
try {
  // 等服务起来
  let up = false;
  for (let i = 0; i < 80; i++) {
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) { up = true; break; }
    } catch { /* 还没起来 */ }
    await sleep(100);
  }
  assert.ok(up, '服务没起来：' + stderr);

  // 页面
  const page = await req('/');
  assert.equal(page.status, 200);
  assert.match(page.text, /免费咨询/);
  assert.match(page.text, /寒蝉/);
  assert.doesNotMatch(page.text, /老K/);
  assert.match(page.text, /架构/);
  assert.match(page.text, /至少 40 字/);
  assert.match(page.text, /微信/);
  assert.match(page.text, /公司 \/ 个人/);
  assert.match(page.text, /规模/);
  assert.match(page.text, /角色/);
  assert.match(page.text, /备注/);
  assert.match(page.text, /邮箱（必填）/);
  assert.match(page.text, /class="hero-qr"/);
  assert.match(page.text, /favicon\.ico/);
  assert.match(page.text, /favicon\.svg/);
  assert.match(page.text, /hancic-mark\.svg/);
  assert.match(page.text, /hancic-mark-light\.svg/);
  assert.doesNotMatch(page.text, /扫码打开预约页/);
  const adminPage = await req('/admin');
  assert.equal(adminPage.status, 200);
  assert.match(adminPage.text, /管理后台|预约管理/);
  assert.doesNotMatch(adminPage.text, /管理密码/);
  assert.match(adminPage.text, /通知/);
  assert.match(adminPage.text, /notifyWebhookUrl/);
  assert.match(adminPage.text, /toggleNotifyToken/);
  assert.match(adminPage.text, /type="password"/);
  assert.match(adminPage.text, /favicon\.ico/);
  assert.doesNotMatch(adminPage.text, /分享/);
  assert.doesNotMatch(adminPage.text, /二维码/);

  // 二维码静态资源（公开可扫码跳转）
  const qr = await fetch(base + '/qr.png');
  assert.equal(qr.status, 200);
  assert.match(qr.headers.get('content-type') || '', /image\/png/);
  const qrSvg = await fetch(base + '/qr.svg');
  assert.equal(qrSvg.status, 200);
  assert.match(qrSvg.headers.get('content-type') || '', /image\/svg\+xml/);
  const uiJs = await fetch(base + '/ui.js');
  assert.equal(uiJs.status, 200);
  assert.match(uiJs.headers.get('content-type') || '', /javascript/);
  const favicon = await fetch(base + '/favicon.ico');
  assert.equal(favicon.status, 200);
  assert.match(favicon.headers.get('content-type') || '', /icon|image/);
  const faviconPng = await fetch(base + '/favicon.png');
  assert.equal(faviconPng.status, 200);
  assert.match(faviconPng.headers.get('content-type') || '', /image\/png/);
  const faviconSvg = await fetch(base + '/favicon.svg');
  assert.equal(faviconSvg.status, 200);
  assert.match(faviconSvg.headers.get('content-type') || '', /image\/svg\+xml/);
  for (const asset of ['hancic-mark.svg', 'hancic-mark-light.svg']) {
    const mark = await fetch(base + '/' + asset);
    assert.equal(mark.status, 200);
    assert.match(mark.headers.get('content-type') || '', /image\/svg\+xml/);
  }

  // 可约时段
  const slots = await req('/api/slots');
  assert.equal(slots.status, 200);
  assert.ok(slots.data.days.length > 0, '应该至少有一个可约日');
  const day = slots.data.days[0];
  const slot = day.date + ' ' + day.times[0];
  // allDays 展示完整窗口：可约/不可约都返回，且与 days 的可用集合一致
  assert.ok(Array.isArray(slots.data.allDays), '应返回 allDays');
  assert.equal(slots.data.allDays.length, slots.data.daysAhead);
  assert.ok(slots.data.allDays.every((d) => typeof d.status === 'string'));
  assert.ok(slots.data.allDays.some((d) => d.status === 'unavailable'), '应包含不可约日期');
  assert.equal(
    slots.data.allDays.filter((d) => d.status === 'available').length,
    slots.data.days.length
  );

  // 缺字段
  let r = await req('/api/bookings', {
    method: 'POST',
    body: { name: '', title: '', identity: '', wechat: '', email: '', problem: '', slot },
  });
  assert.equal(r.status, 400);

  const longProblem = '我们做跨境电商，客服每天要处理 300 多条咨询；试过关键词自动回复，但准确率低。想知道用 AI 分类加人工复核怎么落地，大概投入多少。';
  const booking = {
    name: '张三', title: '先生', identity: 'company',
    scale: '11–50 人', industry: '电商 / 零售', role: '创始人 / 老板',
    wechat: 'wx123', email: 'zhangsan@example.com',
    problem: longProblem, note: '希望晚上联系', slot, consent: true,
  };

  // 信息收集校验：称谓 / 微信邮箱至少一个 / 问题足够具体 / 公司字段完整 / 邮箱格式
  r = await req('/api/bookings', { method: 'POST', body: { ...booking, title: '' } });
  assert.equal(r.status, 400);
  r = await req('/api/bookings', { method: 'POST', body: { ...booking, wechat: '', email: '' } });
  assert.equal(r.status, 400);
  r = await req('/api/bookings', { method: 'POST', body: { ...booking, wechat: 'wx_only', email: '' } });
  assert.equal(r.status, 400, '邮箱必选');
  r = await req('/api/bookings', { method: 'POST', body: { ...booking, problem: '太短了' } });
  assert.equal(r.status, 400);
  r = await req('/api/bookings', { method: 'POST', body: { ...booking, scale: '', industry: '', role: '' } });
  assert.equal(r.status, 400);
  r = await req('/api/bookings', { method: 'POST', body: { ...booking, wechat: '', email: 'not-an-email' } });
  assert.equal(r.status, 400);
  r = await req('/api/bookings', { method: 'POST', body: { ...booking, note: 'x'.repeat(501) } });
  assert.equal(r.status, 400);

  // 正常预约（公司，微信 + 邮箱都填）
  r = await req('/api/bookings', { method: 'POST', body: booking });
  assert.equal(r.status, 201, r.text);
  const id1 = r.data.id;
  const code1 = r.data.code;
  assert.ok(id1);
  assert.ok(code1, '应返回预约码');
  assert.equal(r.data.url, 'https://consult.hancic.site/booking/' + code1);

  // 访客侧按预约码读取
  r = await req('/api/bookings/' + code1);
  assert.equal(r.status, 200);
  assert.equal(r.data.booking.code, code1);
  assert.equal(r.data.booking.status, 'pending');
  r = await req('/booking/' + code1);
  assert.equal(r.status, 200);
  assert.match(r.text, /预约码/);
  assert.match(r.text, /class="stamp"/);
  assert.match(r.text, /hancic-mark\.svg/);

  // 时间冲突检测：与已约时段重叠的 30 分钟档位也不可约
  const overlapNext = add30(day.times[0]);
  if (overlapNext) {
    const settingsNow = (await req('/api/admin/settings')).data.settings;
    const weekday = String(day.weekday);
    const weekly = { ...settingsNow.weekly, [weekday]: [day.times[0], overlapNext].sort() };
    r = await req('/api/admin/settings', { method: 'PUT', body: { ...settingsNow, weekly } });
    assert.equal(r.status, 200);
    r = await req('/api/slots');
    const conflictDay = r.data.allDays.find((x) => x.date === day.date);
    assert.ok(conflictDay);
    assert.equal(conflictDay.status, 'full', '重叠的 30 分钟时段也应不可约');
    assert.equal(conflictDay.times.length, 0);
    r = await req('/api/admin/settings', { method: 'PUT', body: settingsNow });
    assert.equal(r.status, 200);
  }

  // 该时段不再可选
  const slots2 = await req('/api/slots');
  const d1 = slots2.data.days.find((x) => x.date === day.date);
  assert.ok(!d1 || !d1.times.includes(day.times[0]), '已约时段不应再出现');

  // 同一时段重复预约 → 409
  r = await req('/api/bookings', { method: 'POST', body: { ...booking, name: '李四', wechat: 'wx456' } });
  assert.equal(r.status, 409);

  // 管理接口（应用内不鉴权，线上由 nginx 保护）
  r = await req('/api/admin/settings');
  assert.equal(r.status, 200);
  const originalSettings = r.data.settings;
  assert.ok(originalSettings.weekly);
  assert.ok(Array.isArray(originalSettings.blockedDates));

  // 当月预约列表
  const month = slot.slice(0, 7);
  r = await req('/api/admin/bookings?month=' + month);
  assert.equal(r.status, 200);
  assert.equal(r.data.bookings.length, 1);
  assert.equal(r.data.bookings[0].id, id1);
  assert.equal(r.data.bookings[0].problem, booking.problem);
  assert.equal(r.data.bookings[0].consent, true);
  assert.equal(r.data.bookings[0].status, 'pending');
  assert.equal(r.data.bookings[0].title, '先生');
  assert.equal(r.data.bookings[0].identity, 'company');
  assert.equal(r.data.bookings[0].scale, '11–50 人');
  assert.equal(r.data.bookings[0].industry, '电商 / 零售');
  assert.equal(r.data.bookings[0].role, '创始人 / 老板');
  assert.equal(r.data.bookings[0].wechat, 'wx123');
  assert.equal(r.data.bookings[0].email, 'zhangsan@example.com');
  assert.equal(r.data.bookings[0].note, '希望晚上联系');

  // 近期预约列表（无需翻月就能看到即将到来的预约）
  r = await req('/api/admin/bookings/upcoming');
  assert.equal(r.status, 200);
  assert.ok(r.data.bookings.some((b) => b.id === id1), '近期预约应包含刚创建的预约');

  // 确认
  r = await req('/api/admin/bookings/' + id1, { method: 'PATCH', body: { status: 'confirmed' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.booking.status, 'confirmed');

  // 取消必须有理由 → 时段释放
  r = await req('/api/admin/bookings/' + id1, { method: 'PATCH', body: { status: 'cancelled' } });
  assert.equal(r.status, 400);
  r = await req('/api/admin/bookings/' + id1, { method: 'PATCH', body: { status: 'cancelled', reason: '测试取消' } });
  assert.equal(r.status, 200);
  r = await req('/api/bookings/' + code1);
  assert.equal(r.status, 200);
  assert.equal(r.data.booking.status, 'cancelled');
  assert.equal(r.data.booking.cancel_reason, '测试取消');
  const slots3 = await req('/api/slots');
  const d2 = slots3.data.days.find((x) => x.date === day.date);
  assert.ok(d2 && d2.times.includes(day.times[0]), '取消后时段应重新可选');
  r = await req('/api/admin/bookings/upcoming');
  assert.equal(r.status, 200);
  assert.ok(!r.data.bookings.some((b) => b.id === id1), '取消的预约不应出现在近期列表');

  // 改到另一天，再抢回原时段，再恢复旧预约 → 应 409
  assert.ok(slots.data.days.length > 1, '至少需要两个可约日');
  const otherDay = slots.data.days[1];
  const slot2 = otherDay.date + ' ' + otherDay.times[0];
  r = await req('/api/admin/bookings/' + id1, { method: 'PATCH', body: { status: 'pending' } });
  assert.equal(r.status, 200);
  r = await req('/api/bookings', { method: 'POST', body: { ...booking, name: '王五', wechat: 'wx789', slot: slot2 } });
  assert.equal(r.status, 201);
  const id2 = r.data.id;
  r = await req('/api/admin/bookings/' + id1, { method: 'PATCH', body: { status: 'cancelled', reason: '再次取消' } });
  assert.equal(r.status, 200);
  r = await req('/api/bookings', { method: 'POST', body: { ...booking, name: '赵六', wechat: '', email: 'zhaoliu@example.com', note: '', identity: 'individual', scale: '', industry: '', role: '' } });
  assert.equal(r.status, 201); // 抢回原时段
  const id3 = r.data.id;
  r = await req('/api/admin/bookings/' + id1, { method: 'PATCH', body: { status: 'pending' } });
  assert.equal(r.status, 409); // 时段已被占

  // 删掉 id2、id3 后恢复 id1
  r = await req('/api/admin/bookings/' + id2, { method: 'DELETE' });
  assert.equal(r.status, 200);
  r = await req('/api/admin/bookings/' + id3, { method: 'DELETE' });
  assert.equal(r.status, 200);
  r = await req('/api/admin/bookings/' + id1, { method: 'PATCH', body: { status: 'pending' } });
  assert.equal(r.status, 200);

  // 设置校验
  r = await req('/api/admin/settings', { method: 'PUT', body: { ...originalSettings, daysAhead: 999 } });
  assert.equal(r.status, 400);
  r = await req('/api/admin/settings', { method: 'PUT', body: { ...originalSettings, daysAhead: 2 } });
  assert.equal(r.status, 400, '提前开放天数最小为 3');
  // 通知 webhook/token 保存后，更新可约时间不应把它清掉
  r = await req('/api/admin/settings', { method: 'PUT', body: { ...originalSettings, notifyWebhookUrl: 'https://example.com/hook', notifyWebhookToken: 'tok' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.settings.notifyWebhookUrl, 'https://example.com/hook');
  r = await req('/api/admin/settings', { method: 'PUT', body: { weekly: { '0': [], '1': [], '2': [], '3': [], '4': [], '5': [], '6': [] }, blockedDates: [], daysAhead: 30 } });
  assert.equal(r.status, 200);
  assert.equal(r.data.settings.notifyWebhookUrl, 'https://example.com/hook');
  assert.equal(r.data.settings.notifyWebhookToken, 'tok');

  // 开始时间只接受整点 / 半点（:00 / :30）
  r = await req('/api/admin/settings', {
    method: 'PUT',
    body: { ...originalSettings, weekly: { ...originalSettings.weekly, '1': ['20:15', '20:30', '20:00'] } },
  });
  assert.equal(r.status, 200);
  assert.deepEqual(r.data.settings.weekly['1'], ['20:00', '20:30']);
  r = await req('/api/admin/settings', { method: 'PUT', body: originalSettings });
  assert.equal(r.status, 200);

  // 清空每周时段 → 无可约时段
  const emptyWeekly = { '0': [], '1': [], '2': [], '3': [], '4': [], '5': [], '6': [] };
  r = await req('/api/admin/settings', { method: 'PUT', body: { weekly: emptyWeekly, blockedDates: [], daysAhead: 30 } });
  assert.equal(r.status, 200);
  r = await req('/api/slots');
  assert.equal(r.data.days.length, 0);
  assert.equal(r.data.allDays.length, 30);
  assert.ok(r.data.allDays.every((d) => d.status === 'unavailable'));

  // 关闭日期：days 里消失，allDays 里仍显示为不可约
  r = await req('/api/admin/settings', { method: 'PUT', body: { ...originalSettings, blockedDates: [day.date] } });
  assert.equal(r.status, 200);
  r = await req('/api/slots');
  assert.ok(!r.data.days.some((x) => x.date === day.date), '关闭的日期不应出现在可约列表');
  const blockedDay = r.data.allDays.find((x) => x.date === day.date);
  assert.ok(blockedDay, '关闭的日期应保留在 allDays 中');
  assert.equal(blockedDay.status, 'blocked');
  assert.equal(blockedDay.reason, '已关闭');
  assert.equal(blockedDay.times.length, 0);

  // 恢复
  r = await req('/api/admin/settings', { method: 'PUT', body: originalSettings });
  assert.equal(r.status, 200);

  // 状态机：不允许 pending 直接完成；确认 → 完成 → 重新打开
  r = await req('/api/admin/bookings/' + id1, { method: 'PATCH', body: { status: 'completed' } });
  assert.equal(r.status, 409);
  r = await req('/api/admin/bookings/' + id1, { method: 'PATCH', body: { status: 'confirmed' } });
  assert.equal(r.status, 200);
  r = await req('/api/admin/bookings/' + id1, { method: 'PATCH', body: { status: 'completed' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.booking.status, 'completed');
  r = await req('/api/admin/bookings/' + id1, { method: 'PATCH', body: { status: 'confirmed' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.booking.status, 'confirmed');

  // 访客侧取消：必须填理由，理由保存
  r = await req('/api/bookings/' + code1 + '/cancel', { method: 'POST', body: { reason: '' } });
  assert.equal(r.status, 400);
  r = await req('/api/bookings/' + code1 + '/cancel', { method: 'POST', body: { reason: '访客临时有事' } });
  assert.equal(r.status, 200);
  assert.equal(r.data.booking.status, 'cancelled');
  assert.equal(r.data.booking.cancel_reason, '访客临时有事');
  r = await req('/api/bookings/' + code1);
  assert.equal(r.data.booking.status, 'cancelled');

  // 删除
  r = await req('/api/admin/bookings/' + id1, { method: 'DELETE' });
  assert.equal(r.status, 200);
  r = await req('/api/admin/bookings/' + id1, { method: 'DELETE' });
  assert.equal(r.status, 404);

  console.log('全部接口测试通过 ✓');
} catch (err) {
  exitCode = 1;
  console.error('测试失败：', err);
  if (stderr) console.error('服务 stderr：\n', stderr.slice(-2000));
} finally {
  child.kill('SIGTERM');
  await sleep(200);
  rmSync(tmp, { recursive: true, force: true });
}
process.exit(exitCode);
