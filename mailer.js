// 极简 SMTP over TLS 发信（零依赖，node:tls）。
// 环境变量：MAIL_SMTP_HOST / MAIL_SMTP_PORT / MAIL_SMTP_USER / MAIL_SMTP_PASS
//           MAIL_FROM / MAIL_FROM_NAME
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';

function wrap76(s) {
  const parts = [];
  for (let i = 0; i < s.length; i += 76) parts.push(s.slice(i, i + 76));
  return parts.join('\r\n');
}

function encodeHeader(value) {
  return '=?UTF-8?B?' + Buffer.from(String(value), 'utf8').toString('base64') + '?=';
}

function buildMessage({ from, fromName, to, subject, text, html }) {
  const boundary = '----=_Booking_' + randomBytes(8).toString('hex');
  const headers = [
    'From: ' + (fromName ? encodeHeader(fromName) + ' ' : '') + '<' + from + '>',
    'To: <' + to + '>',
    'Subject: ' + encodeHeader(subject),
    'Date: ' + new Date().toUTCString(),
    'Message-ID: <' + randomBytes(8).toString('hex') + '@consult.hancic.site>',
    'MIME-Version: 1.0',
    'Content-Type: multipart/alternative; boundary="' + boundary + '"',
    '',
  ];
  const parts = [
    '--' + boundary,
    'Content-Type: text/plain; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(Buffer.from(text || '', 'utf8').toString('base64')),
    '--' + boundary,
    'Content-Type: text/html; charset=utf-8',
    'Content-Transfer-Encoding: base64',
    '',
    wrap76(Buffer.from(html || '', 'utf8').toString('base64')),
    '--' + boundary + '--',
    '',
  ];
  return headers.concat(parts).join('\r\n');
}

function createReader(socket) {
  let buffer = '';
  let responseLines = [];
  let pending = null;
  let failure = null;

  function pump() {
    while (true) {
      const idx = buffer.indexOf('\n');
      if (idx < 0) return;
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      responseLines.push(line);
      if (/^\d{3} /.test(line)) {
        const current = pending;
        pending = null;
        const lines = responseLines;
        responseLines = [];
        if (current) current.resolve({ code: Number(line.slice(0, 3)), lines });
        return;
      }
    }
  }

  socket.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    pump();
  });
  socket.on('error', (err) => {
    failure = err;
    if (pending) {
      const current = pending;
      pending = null;
      current.reject(err);
    }
  });
  socket.on('close', () => {
    if (!failure) failure = new Error('SMTP 连接已关闭');
    if (pending) {
      const current = pending;
      pending = null;
      current.reject(failure);
    }
  });

  return {
    read() {
      if (failure) return Promise.reject(failure);
      return new Promise((resolve, reject) => {
        pending = { resolve, reject };
        pump();
      });
    },
    send(line) {
      socket.write(line + '\r\n');
    },
  };
}

async function connect(host, port) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect({ host, port, servername: host }, () => resolve(socket));
    socket.once('error', reject);
    socket.setTimeout(15000, () => socket.destroy(new Error('SMTP 超时')));
  });
}

export async function sendMail({ to, subject, text, html }) {
  const host = process.env.MAIL_SMTP_HOST || '';
  const port = Number(process.env.MAIL_SMTP_PORT || 465);
  const user = process.env.MAIL_SMTP_USER || '';
  const pass = process.env.MAIL_SMTP_PASS || '';
  const from = process.env.MAIL_FROM || user;
  const fromName = process.env.MAIL_FROM_NAME || '';
  if (!host || !user || !pass || !from || !to) return false;

  const socket = await connect(host, port);
  const reader = createReader(socket);
  const expect = async (codes, step) => {
    const resp = await reader.read();
    if (!codes.includes(resp.code)) {
      throw new Error(`SMTP ${step} 失败：${resp.lines[resp.lines.length - 1] || resp.code}`);
    }
    return resp;
  };

  try {
    await expect([220], 'greeting');
    reader.send('EHLO hancic.site');
    await expect([250], 'EHLO');
    reader.send('AUTH LOGIN');
    await expect([334], 'AUTH LOGIN');
    reader.send(Buffer.from(user, 'utf8').toString('base64'));
    await expect([334], 'AUTH 用户名');
    reader.send(Buffer.from(pass, 'utf8').toString('base64'));
    await expect([235], 'AUTH 密码');
    reader.send('MAIL FROM:<' + from + '>');
    await expect([250], 'MAIL FROM');
    reader.send('RCPT TO:<' + to + '>');
    await expect([250, 251], 'RCPT TO');
    reader.send('DATA');
    await expect([354], 'DATA');
    const message = buildMessage({ from, fromName, to, subject, text, html });
    reader.send(message.replace(/^\./gm, '..') + '\r\n.');
    await expect([250], 'DATA 提交');
    reader.send('QUIT');
    try { await reader.read(); } catch { /* 关闭时忽略 */ }
    return true;
  } finally {
    socket.end();
  }
}
