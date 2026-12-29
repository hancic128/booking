// 极简 SMTP over TLS 发信（零依赖，node:tls）。
// 环境变量：MAIL_SMTP_HOST / MAIL_SMTP_PORT / MAIL_SMTP_USER / MAIL_SMTP_PASS
//           MAIL_FROM / MAIL_FROM_NAME
import tls from 'node:tls';
import { randomBytes, createHash, createHmac } from 'node:crypto';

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


// ---------- 腾讯云 SES（模板发送；用 blog 的 SES 凭据，发件人 noreply@mail.hancic.site） ----------
function sha256Hex(s) {
  return createHash('sha256').update(s).digest('hex');
}

function hmacSha256(key, msg) {
  return createHmac('sha256', key).update(msg).digest();
}

export async function sendSesTemplateMail({ to, subject, templateId, templateData }) {
  const sid = process.env.MAIL_SES_SECRET_ID || '';
  const skey = process.env.MAIL_SES_SECRET_KEY || '';
  const region = process.env.MAIL_SES_REGION || 'ap-hongkong';
  const from = process.env.MAIL_SES_FROM || '';
  const fromName = process.env.MAIL_SES_FROM_NAME || '';
  const endpoint = process.env.MAIL_SES_ENDPOINT || 'https://ses.tencentcloudapi.com/';
  const host = 'ses.tencentcloudapi.com';
  const version = '2020-10-02';
  if (!sid || !skey || !from || !templateId || !to) return false;

  const body = {
    FromEmailAddress: fromName ? fromName + ' <' + from + '>' : from,
    Destination: [to],
    Subject: subject,
    Template: {
      TemplateID: Number(templateId),
      TemplateData: JSON.stringify(templateData || {}),
    },
  };
  const payload = JSON.stringify(body);
  const timestamp = Math.floor(Date.now() / 1000);
  const date = new Date(timestamp * 1000).toISOString().slice(0, 10);
  const contentType = 'application/json; charset=utf-8';
  const canonicalHeaders = 'content-type:' + contentType + '\nhost:' + host + '\n';
  const signedHeaders = 'content-type;host';
  const canonicalRequest = 'POST\n/\n\n' + canonicalHeaders + '\n' + signedHeaders + '\n' + sha256Hex(payload);
  const scope = date + '/ses/tc3_request';
  const stringToSign = 'TC3-HMAC-SHA256\n' + timestamp + '\n' + scope + '\n' + sha256Hex(canonicalRequest);
  const secretDate = hmacSha256('TC3' + skey, date);
  const secretService = hmacSha256(secretDate, 'ses');
  const secretSigning = hmacSha256(secretService, 'tc3_request');
  const signature = createHmac('sha256', secretSigning).update(stringToSign).digest('hex');
  const authorization = 'TC3-HMAC-SHA256 Credential=' + sid + '/' + scope + ', SignedHeaders=' + signedHeaders + ', Signature=' + signature;

  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: authorization,
      'Content-Type': contentType,
      Host: host,
      'X-TC-Action': 'SendEmail',
      'X-TC-Version': version,
      'X-TC-Timestamp': String(timestamp),
      'X-TC-Region': region,
    },
    body: payload,
    signal: AbortSignal.timeout(10000),
  });
  let data = null;
  try { data = await res.json(); } catch { /* ignore */ }
  const err = data && data.Response && data.Response.Error;
  if (err) throw new Error('腾讯云 SES 返回 ' + err.Code + ': ' + err.Message);
  if (!res.ok) throw new Error('腾讯云 SES HTTP ' + res.status);
  return true;
}
