/**
 * 发信链路回归检查（临时库 + 本地假 SMTP 服务器，不连外网）。
 *
 * 覆盖：
 *  1. 收件人解析（张三 <a@b.com> / 逗号分号换行 / 去重 / 非法地址）
 *  2. 组信：Message-ID 格式、Bcc 只进信封不进头部、Cc 进头部、CRLF 注入被抹平
 *  3. 正文与附件的编码（原文能被 mailparser 原样解析回来）
 *  4. SMTP 交互：认证、信封收件人、DATA 内容、认证失败的提示
 *  5. 发信接口：幂等（同一 clientKey 只投一次）、已发送副本入库、视图隔离、草稿清理
 *  6. 附件上传 → 发送 → 暂存目录被清理
 *
 * 用法：npm run smtp-check（tsx 执行）
 */
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert');
const { spawnSync } = require('node:child_process');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-smtp-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');
// 假服务器不支持 STARTTLS，测试里允许明文（真实配置默认强制 STARTTLS）
process.env.SMTP_REQUIRE_TLS = '0';

const { simpleParser } = require('mailparser');
const { db, sqlite, closeDb } = require('../src/db/index');
const { config } = require('../src/config');
const { accounts, folders, messages, sends } = require('../src/db/schema');
const { encryptSecret } = require('../src/crypto');
const { composeMail, parseRecipients, normalizeFromAddr, cleanAddress, completeFromAddr } = require('../src/mail/compose');
const { sendRawMail, describeSmtpError, guessSmtp, smtpConfigOf } = require('../src/mail/smtp');
const { api } = require('../src/api/routes');
const { collectOutbox } = require('../src/mail/send-state');
const { eq } = require('drizzle-orm');

let passed = 0;
let failed = 0;
async function check(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    failed += 1;
    process.exitCode = 1;
    console.error(`FAIL  ${name}\n      ${err.message}`);
  }
}

/** 最小可用的 ESMTP 服务器：只做 AUTH PLAIN + MAIL/RCPT/DATA */
function startFakeSmtp({ user = 'me@test.local', pass = 'secret', rejectAuth = false, dataReply = '250 2.0.0 Ok: queued as FAKE1' } = {}) {
  return new Promise((resolve) => {
    const received = [];
    const server = net.createServer((socket) => {
      let buffer = '';
      let inData = false;
      const session = { from: null, rcpt: [], raw: '', authUser: null };
      socket.write('220 fake ESMTP ready\r\n');

      const handle = (line) => {
        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO') || upper.startsWith('HELO')) {
          socket.write('250-fake\r\n250-AUTH PLAIN\r\n250-SIZE 33554432\r\n250 8BITMIME\r\n');
          return;
        }
        if (upper.startsWith('AUTH PLAIN')) {
          const b64 = line.slice(10).trim();
          const decoded = Buffer.from(b64, 'base64').toString('utf8');
          const parts = decoded.split('\u0000');
          session.authUser = parts[1] || null;
          const okAuth = !rejectAuth && session.authUser === user && parts[2] === pass;
          socket.write(okAuth ? '235 2.7.0 Authentication successful\r\n' : '535 5.7.8 Authentication failed\r\n');
          return;
        }
        if (upper.startsWith('MAIL FROM')) {
          session.from = line.replace(/^[^<]*<([^>]*)>.*$/, '$1');
          socket.write('250 2.1.0 Ok\r\n');
          return;
        }
        if (upper.startsWith('RCPT TO')) {
          session.rcpt.push(line.replace(/^[^<]*<([^>]*)>.*$/, '$1'));
          socket.write('250 2.1.5 Ok\r\n');
          return;
        }
        if (upper === 'DATA') {
          inData = true;
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
          return;
        }
        if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
          return;
        }
        if (upper === 'RSET' || upper === 'NOOP') {
          socket.write('250 2.0.0 Ok\r\n');
          return;
        }
        socket.write('250 2.0.0 Ok\r\n');
      };

      socket.on('data', (chunk) => {
        buffer += chunk.toString('utf8');
        let idx;
        while ((idx = buffer.indexOf('\r\n')) >= 0) {
          const line = buffer.slice(0, idx);
          buffer = buffer.slice(idx + 2);
          if (inData) {
            if (line === '.') {
              inData = false;
              if (dataReply === null || dataReply.startsWith('250')) received.push({ ...session, rcpt: [...session.rcpt] });
              if (dataReply === null) socket.destroy();
              else socket.write(dataReply + '\r\n');
            } else {
              // SMTP dot-stuffing
              session.raw += (line.startsWith('..') ? line.slice(1) : line) + '\r\n';
            }
            continue;
          }
          handle(line);
        }
      });
      socket.on('error', () => {});
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, port: server.address().port, received }));
  });
}

const ACC = 'acc-send';
const FROM = 'me@test.local';

async function main() {
  await check('发信主机推断：已知域名走内置表，imap./pop./pop3. 前缀换回 smtp.', () => {
    // QQ 这类常见邮箱直接命中表
    assert.deepStrictEqual(
      { host: guessSmtp('me@qq.com', 'imap.qq.com').host, port: guessSmtp('me@qq.com', 'imap.qq.com').port },
      { host: 'smtp.qq.com', port: 465 },
    );
    // POP3 账号的收信主机是 pop.* / pop3.*，不能原样当发信主机用
    assert.strictEqual(guessSmtp('me@corp.example', 'pop.corp.example').host, 'smtp.corp.example');
    assert.strictEqual(guessSmtp('me@corp.example', 'pop3.corp.example').host, 'smtp.corp.example');
    assert.strictEqual(guessSmtp('me@corp.example', 'imap.corp.example').host, 'smtp.corp.example');
    // 认不出来的主机（企业邮箱常把收发都放在 mail.*）保持原样，交给用户在设置里确认
    assert.strictEqual(guessSmtp('me@corp.example', 'mail.corp.example').host, 'mail.corp.example');
    // 完全没有收信主机时按邮箱域名兜底
    assert.strictEqual(guessSmtp('me@corp.example').host, 'smtp.corp.example');
  });

  await check('中转：TLS 服务器名会带进 SMTP 配置（host 指向中转机，SNI 仍是真实域名）', () => {
    const cfg = smtpConfigOf({
      smtpHost: 'relay.example.com',
      smtpPort: 1465,
      smtpSecure: true,
      smtpUsername: null,
      smtpServername: 'smtp.gmail.com',
      username: 'me@gmail.com',
      passwordEnc: encryptSecret('pw'),
      acceptInvalidTls: false,
    });
    assert.strictEqual(cfg?.host, 'relay.example.com');
    assert.strictEqual(cfg?.servername, 'smtp.gmail.com');
  });

  await check('Gmail 发信超时要提示「端口被封，需要中转」，而不是让用户反复猜端口', () => {
    const msg = describeSmtpError(new Error('Connection timeout'), 'smtp.gmail.com');
    assert.ok(/中转/.test(msg), msg);
  });

  const fake = await startFakeSmtp();
  db.insert(accounts)
    .values({
      id: ACC,
      name: '测试账号',
      protocol: 'pop3',
      host: '127.0.0.1',
      port: 110,
      secure: false,
      acceptInvalidTls: true,
      username: FROM,
      passwordEnc: encryptSecret('secret'),
      status: 'ok',
      createdAt: Date.now(),
      smtpHost: '127.0.0.1',
      smtpPort: fake.port,
      smtpSecure: false,
      fromName: '测试发件人',
    })
    .run();

  const auth = { 'Content-Type': 'application/json', Authorization: `Bearer ${config.appToken}` };
  const post = async (p, body) => {
    const res = await api.request(p, { method: 'POST', headers: auth, body: JSON.stringify(body) });
    return { status: res.status, json: await res.json() };
  };
  const get = async (p) => {
    const res = await api.request(p, { headers: auth });
    return { status: res.status, json: await res.json() };
  };
  const uploadText = async (name) => {
    const form = new FormData();
    form.append('file', new Blob(['attachment'], { type: 'text/plain' }), name);
    const response = await api.request('/uploads', { method: 'POST', headers: { Authorization: auth.Authorization }, body: form });
    assert.equal(response.status, 200);
    return response.json();
  };

  async function withSmtpReply(dataReply, test) {
    const alternate = await startFakeSmtp({ dataReply });
    db.update(accounts).set({ smtpPort: alternate.port }).where(eq(accounts.id, ACC)).run();
    try {
      await test(alternate);
    } finally {
      db.update(accounts).set({ smtpPort: fake.port }).where(eq(accounts.id, ACC)).run();
      alternate.server.close();
    }
  }

  // ---------- 收件人解析 ----------
  await check('收件人：支持 "张三 <a@b.com>" 这种写法', () => {
    const list = parseRecipients(['张三 <a@b.com>'], '收件人');
    assert.equal(list.length, 1);
    assert.equal(list[0].address, 'a@b.com');
    assert.equal(list[0].name, '张三');
  });

  await check('收件人：逗号/分号/换行混用且自动去重', () => {
    const list = parseRecipients('a@b.com; c@d.com\nA@B.com', '收件人');
    assert.equal(list.length, 2, '大小写不同的同一地址应被去掉');
    assert.deepEqual(list.map((x) => x.address), ['a@b.com', 'c@d.com']);
  });

  await check('收件人：非法地址直接报错（不静默丢弃）', () => {
    assert.throws(() => parseRecipients('not-an-address', '收件人'), /格式不对/);
  });

  // ---------- 发件地址清洗（501 5.1.7 的常见来源） ----------
  await check('发件地址：零宽字符 / 不换行空格 / 全角＠ 都要洗掉', () => {
    assert.equal(cleanAddress('a@b.com\u200b'), 'a@b.com');
    assert.equal(cleanAddress('a@b.com\u00a0'), 'a@b.com');
    assert.equal(cleanAddress('a＠b.com'), 'a@b.com');
    assert.equal(cleanAddress('  A@B.COM.  '), 'A@b.com');
  });

  await check('发件地址："名字 <地址>" 这种写法只取地址', () => {
    assert.equal(normalizeFromAddr('测试用户 <a@b.com>'), 'a@b.com');
    assert.equal(normalizeFromAddr('"测试用户" <A@B.com>'), 'A@b.com');
  });

  await check('发件地址：救不回来就返回 null（不带着脏字节去撞服务器）', () => {
    assert.equal(normalizeFromAddr(''), null);
    assert.equal(normalizeFromAddr('测试用户'), null);
    assert.equal(normalizeFromAddr('a@b'), null);
  });

  await check('发件地址：只填短名时按收信域名补齐（否则 MAIL FROM:<alice> 必被 501）', () => {
    assert.equal(completeFromAddr('alice', 'alice', 'mail.corp.example'), 'alice@corp.example');
    assert.equal(completeFromAddr('alice', 'alice', 'imap.corp.example'), 'alice@corp.example');
    // 已经是完整地址就原样（含别名/其他域）
    assert.equal(completeFromAddr('a@other.com', 'alice', 'mail.corp.example'), 'a@other.com');
    // 补不出来就返回 null，交给调用方报错
    assert.equal(completeFromAddr('测试用户', 'alice', ''), null);
  });

  await check('组信：发件地址不合法时在本地拦下，报错指出是哪一格', async () => {
    await assert.rejects(
      () =>
        composeMail({
          fromName: '测试',
          fromAddr: '测试用户',
          to: [{ name: null, address: 'a@b.com' }],
          cc: [],
          bcc: [],
          subject: 'x',
          text: 'x',
        }),
      /发件地址/,
    );
  });

  await check('501 5.1.7 要说清是「发件地址」被拒，并带上具体地址', () => {
    const err = new Error('Mail command failed: 501 5.1.7 Invalid address');
    const msg = describeSmtpError(err, 'smtp.qq.com', 'someone@qq.com');
    assert.match(msg, /发件地址/);
    assert.match(msg, /someone@qq\.com/);
    assert.match(msg, /不是收件人/);
  });

  // ---------- 组信 ----------
  const base = {
    fromName: '测试发件人',
    fromAddr: FROM,
    to: [{ name: '收件人', address: 'a@b.com' }],
    cc: [{ name: null, address: 'cc@b.com' }],
    bcc: [{ name: null, address: 'secret@b.com' }],
    subject: '测试主题',
    text: '你好，这是一封测试邮件。',
  };

  await check('组信：Message-ID 是 <uuid@域名> 形式', async () => {
    const mail = await composeMail(base);
    assert.match(mail.messageId, /^<[0-9a-f-]{36}@test\.local>$/);
  });

  await check('组信：Bcc 只进信封，不写进头部', async () => {
    const mail = await composeMail(base);
    const raw = mail.raw.toString('utf8');
    assert.ok(mail.envelope.to.includes('secret@b.com'), '信封里必须有密送地址');
    assert.ok(!/^\s*Bcc:/im.test(raw), '原始头部不能出现 Bcc');
    assert.ok(!raw.includes('secret@b.com'), '密送地址不能出现在任何头部');
  });

  await check('组信：Cc 正常写进头部，主题与正文编码正确', async () => {
    const mail = await composeMail({ ...base, subject: '中文主题 · 测试' });
    const parsed = await simpleParser(mail.raw);
    assert.equal(parsed.subject, '中文主题 · 测试');
    assert.ok(String(parsed.cc?.value?.[0]?.address || '').includes('cc@b.com'));
    assert.ok((parsed.text || '').includes('这是一封测试邮件'));
  });

  await check('组信：主题里的 CRLF 被抹平（header injection）', async () => {
    const mail = await composeMail({ ...base, subject: '正常主题\r\nBcc: evil@x.com' });
    const raw = mail.raw.toString('utf8');
    assert.ok(!/^Bcc:/im.test(raw), '注入的 Bcc 头不能出现');
    const parsed = await simpleParser(mail.raw);
    assert.ok(!parsed.subject.includes('\n'), '主题不能换行');
  });

  await check('组信：没有收件人 / 正文为空 / 附件超限都要报错', async () => {
    await assert.rejects(() => composeMail({ ...base, to: [] }), /至少需要一个收件人/);
    await assert.rejects(() => composeMail({ ...base, text: '   ', html: null }), /正文是空的/);
  });

  await check('组信：附件内容能原样解回来', async () => {
    const content = Buffer.from('附件内容 ABC 123', 'utf8');
    const mail = await composeMail({
      ...base,
      attachments: [{ filename: 'note.txt', contentType: 'text/plain', content }],
    });
    const parsed = await simpleParser(mail.raw);
    assert.equal(parsed.attachments.length, 1);
    assert.equal(parsed.attachments[0].filename, 'note.txt');
    assert.equal(parsed.attachments[0].content.toString('utf8'), '附件内容 ABC 123');
  });

  await check('组信：HTML 里的 script / onerror 被清掉', async () => {
    const mail = await composeMail({
      ...base,
      html: '<div onclick="x()">正文</div><script>alert(1)</script><img src="a.png" onerror="alert(2)">',
    });
    const parsed = await simpleParser(mail.raw);
    const html = String(parsed.html || '');
    assert.ok(!/<script/i.test(html), 'script 标签应被移除');
    assert.ok(!/onerror|onclick/i.test(html), '事件属性应被移除');
    assert.ok(html.includes('正文'), '正文内容要保留');
  });

  // ---------- SMTP 交互 ----------
  await check('SMTP：认证成功并投递，信封收件人包含密送', async () => {
    const before = fake.received.length;
    const mail = await composeMail(base);
    await sendRawMail(
      { host: '127.0.0.1', port: fake.port, secure: false, username: FROM, password: 'secret', acceptInvalidTls: true, requireTls: false },
      mail.envelope,
      mail.raw,
    );
    assert.equal(fake.received.length, before + 1);
    const last = fake.received[fake.received.length - 1];
    assert.deepEqual(last.rcpt.sort(), ['a@b.com', 'cc@b.com', 'secret@b.com']);
    assert.ok(last.raw.includes('To: '), 'DATA 里应有 To 头');
    assert.ok(!last.raw.includes('secret@b.com'), 'DATA 里不能出现密送地址');
  });

  await check('SMTP：认证失败给出「授权码 / 开启 SMTP」的提示', async () => {
    const bad = await startFakeSmtp({ rejectAuth: true });
    try {
      const mail = await composeMail(base);
      let message = '';
      try {
        await sendRawMail(
          { host: '127.0.0.1', port: bad.port, secure: false, username: FROM, password: 'wrong', acceptInvalidTls: true, requireTls: false },
          mail.envelope,
          mail.raw,
        );
      } catch (err) {
        message = describeSmtpError(err);
      }
      assert.match(message, /535|认证|Auth/i);
    } finally {
      bad.server.close();
    }
  });

  // ---------- 发信接口 ----------
  const draft = await post('/drafts', {
    accountId: ACC,
    to: 'a@b.com',
    subject: '草稿主题',
    text: '草稿内容',
  });

  await check('草稿：创建后能在列表里看到', async () => {
    assert.equal(draft.status, 201);
    const list = await get('/drafts');
    assert.ok(list.json.some((d) => d.id === draft.json.id));
  });

  const clientKey = 'ck-0001';
  const sendBody = {
    accountId: ACC,
    clientKey,
    draftId: draft.json.id,
    to: 'a@b.com',
    cc: 'cc@b.com',
    bcc: 'secret@b.com',
    subject: '发信接口测试',
    text: '正文',
  };

  await check('发信接口：投递成功并留下列表可见的副本', async () => {
    const before = fake.received.length;
    const res = await post('/messages/send', sendBody);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(res.json.ok, true);
    assert.equal(fake.received.length, before + 1);
    assert.equal(res.json.copy.stored, true, 'POP3 账号应写入本地「已发送」');

    const folder = db.select().from(folders).where(eq(folders.path, '__sent__')).get();
    assert.ok(folder, '应建立本地已发送文件夹');
    const row = db.select().from(messages).where(eq(messages.folderId, folder.id)).get();
    assert.ok(row, '已发送副本应入库');
    assert.equal(row.subject, '发信接口测试');
    assert.equal(row.seen, true);
  });

  await check('发信接口：同一 clientKey 重试不会重复投递', async () => {
    const before = fake.received.length;
    const res = await post('/messages/send', sendBody);
    assert.equal(res.status, 200);
    assert.equal(res.json.duplicate, true);
    assert.equal(fake.received.length, before, '不应该再发一次');
  });

  await check('发信接口：并发使用同一 clientKey 只投递一次', async () => {
    const body = {
      accountId: ACC,
      clientKey: 'ck-concurrent',
      to: 'a@b.com',
      subject: '并发发信测试',
      text: '正文',
    };
    const before = fake.received.length;
    const requests = await Promise.allSettled([
      post('/messages/send', body),
      post('/messages/send', body),
    ]);
    const responses = requests.map((request) => {
      if (request.status === 'rejected') throw request.reason;
      return request.value;
    });
    assert.deepStrictEqual(responses.map((res) => res.status).sort(), [200, 409]);
    const sent = responses.find((res) => res.status === 200);
    const pending = responses.find((res) => res.status === 409);
    assert.ok(sent.json.messageId);
    assert.match(pending.json.error, /正在发送中/);
    assert.equal(fake.received.length, before + 1);

    const retry = await post('/messages/send', body);
    assert.equal(retry.status, 200);
    assert.equal(retry.json.duplicate, true);
    assert.equal(retry.json.messageId, sent.json.messageId);
    assert.equal(fake.received.length, before + 1);
  });

  await check('发信接口：发出后草稿被删除', async () => {
    const res = await get(`/drafts/${draft.json.id}`);
    assert.equal(res.status, 404);
  });

  await check('列表视图：已发送只在 sent 视图出现，不混进收件箱', async () => {
    const sent = await get('/messages?view=sent');
    assert.ok(sent.json.items.some((m) => m.subject === '发信接口测试'));
    const inbox = await get('/messages?view=inbox');
    assert.ok(!inbox.json.items.some((m) => m.subject === '发信接口测试'));
    const allView = await get('/messages?view=all');
    assert.ok(allView.json.items.some((m) => m.subject === '发信接口测试'));
  });

  await check('发信接口：收件人格式错误返回 400 且不投递', async () => {
    const before = fake.received.length;
    const res = await post('/messages/send', { ...sendBody, clientKey: 'ck-bad', to: 'bad@@x' });
    assert.equal(res.status, 400);
    assert.match(String(res.json.error), /格式不对/);
    assert.equal(fake.received.length, before);
  });

  await check('发信接口：旧草稿版本不会覆盖另一窗口的修改或触发投递', async () => {
    const content = { accountId: ACC, to: 'a@b.com', subject: '另一窗口的草稿', text: '正文' };
    const saved = await post('/drafts', content);
    const before = fake.received.length;
    const res = await post('/messages/send', {
      ...content, draftId: saved.json.id, draftUpdatedAt: saved.json.updatedAt - 1, clientKey: 'ck-stale',
    });
    assert.equal(res.status, 409);
    assert.match(res.json.error, /草稿已在其他窗口更改或删除/);
    assert.equal((await get(`/drafts/${saved.json.id}`)).json.text, content.text);
    assert.equal((await get('/messages/send/ck-stale')).json.attempt, null);
    assert.equal(fake.received.length, before);
  });

  await check('发信接口：DATA 后断连保留待确认草稿，并阻止换标识重发', async () => {
    await withSmtpReply(null, async (alternate) => {
      const attachments = [await uploadText('待确认.txt')];
      const content = { accountId: ACC, to: 'a@b.com', subject: '响应丢失', text: '这封可能已被接收', attachments };
      const saved = await post('/drafts', content);
      const body = { ...content, draftId: saved.json.id, clientKey: 'ck-unknown' };
      const res = await post('/messages/send', body);
      assert.equal(res.status, 409);
      assert.equal(res.json.status, 'unknown');
      assert.equal(alternate.received.length, 1);

      const lookup = await get('/messages/send/ck-unknown');
      assert.equal(lookup.json.attempt.status, 'unknown');
      assert.ok(lookup.json.attempt.messageId);
      const reopened = await get(`/drafts/${body.draftId}`);
      assert.equal(reopened.json.sendAttempt.clientKey, body.clientKey);
      assert.equal(reopened.json.text, content.text);
      assert.deepStrictEqual(reopened.json.attachments, attachments);
      const blocked = await post('/messages/send', { ...body, clientKey: 'ck-unknown-new-key' });
      assert.equal(blocked.status, 409);
      assert.equal(blocked.json.clientKey, body.clientKey);
      assert.equal(alternate.received.length, 1);
    });
  });

  await check('发信接口：明确拒绝后保留草稿与附件，可用新标识手动重试', async () => {
    const attachments = [await uploadText('拒绝后重试.txt')];
    const content = { accountId: ACC, to: 'a@b.com', subject: '明确拒绝后重试', text: '正文', attachments };
    const saved = await post('/drafts', content);
    const body = { ...content, draftId: saved.json.id, clientKey: 'ck-rejected' };
    await withSmtpReply('550 5.7.1 Message refused', async (alternate) => {
      const res = await post('/messages/send', body);
      assert.equal(res.status, 400);
      assert.equal(res.json.status, 'failed');
      assert.equal(alternate.received.length, 0);
      const reopened = await get(`/drafts/${body.draftId}`);
      assert.equal(reopened.json.sendAttempt.status, 'failed');
      assert.deepStrictEqual(reopened.json.attachments, attachments);
    });
    const before = fake.received.length;
    const retry = await post('/messages/send', { ...body, clientKey: 'ck-rejected-retry' });
    assert.equal(retry.status, 200);
    assert.equal(fake.received.length, before + 1);
    assert.equal((await get(`/drafts/${body.draftId}`)).status, 404);
  });

  await check('发信接口：保存副本失败不改变已接收状态', async () => {
    sqlite.exec(`
      CREATE TEMP TRIGGER fail_copy BEFORE INSERT ON messages
      WHEN new.subject = '模拟副本失败' BEGIN SELECT RAISE(ABORT, 'test copy failure'); END
    `);
    try {
      const body = { accountId: ACC, to: 'a@b.com', subject: '模拟副本失败', text: '正文', clientKey: 'ck-copy-failure' };
      const before = fake.received.length;
      const res = await post('/messages/send', body);
      assert.equal(res.status, 200);
      assert.equal(res.json.status, 'sent');
      assert.match(res.json.copy.warning, /保存.*副本失败/);
      const retry = await post('/messages/send', body);
      assert.equal(retry.json.copy.warning, res.json.copy.warning);
      assert.equal(retry.json.messageId, res.json.messageId);
      const history = await get('/send-attempts');
      const record = history.json.items.find((item) => item.clientKey === body.clientKey);
      assert.equal(record.subject, body.subject);
      assert.equal(record.status, 'sent');
      assert.equal(record.copy.warning, res.json.copy.warning);
      assert.equal(fake.received.length, before + 1);
    } finally {
      sqlite.exec('DROP TRIGGER fail_copy');
    }
  });

  await check('发信接口：草稿清理失败可单独重试，不再次投递', async () => {
    const attachments = [await uploadText('等待清理.txt')];
    const content = { accountId: ACC, to: 'a@b.com', subject: '模拟清理失败', text: '正文', attachments };
    const saved = await post('/drafts', content);
    const body = { ...content, draftId: saved.json.id, clientKey: 'ck-cleanup' };
    const before = fake.received.length;
    sqlite.exec(`
      CREATE TEMP TRIGGER fail_cleanup BEFORE DELETE ON drafts
      WHEN old.subject = '模拟清理失败' BEGIN SELECT RAISE(ABORT, 'test cleanup failure'); END
    `);
    try {
      const res = await post('/messages/send', body);
      assert.equal(res.status, 200);
      assert.equal(res.json.status, 'sent');
      assert.match(res.json.warning, /清理稍后重试/);
    } finally {
      sqlite.exec('DROP TRIGGER fail_cleanup');
    }
    const status = await get('/messages/send/ck-cleanup');
    assert.equal(status.json.attempt.status, 'sent');
    assert.equal(status.json.attempt.warning, undefined);
    assert.equal((await get(`/drafts/${body.draftId}`)).status, 404);
    assert.ok(!fs.existsSync(path.join(config.dataDir, 'outbox', attachments[0].uploadId)));
    assert.equal(fake.received.length, before + 1);
  });

  await check('服务启动：中断的发送进入待确认，草稿和附件可以找回', async () => {
    const attachments = [await uploadText('重启恢复.txt')];
    const content = { accountId: ACC, to: 'a@b.com', subject: '重启恢复', text: '正文', attachments };
    const saved = await post('/drafts', content);
    db.insert(sends).values({
      id: 'ck-restarted', accountId: ACC, draftId: saved.json.id, messageId: '<restarted@test.local>',
      uploadIds: JSON.stringify(attachments.map((ref) => ref.uploadId)), createdAt: Date.now(),
    }).run();
    const restarted = spawnSync(process.execPath,
      ['--import', 'tsx', '-e', "require('./src/index'); setImmediate(() => process.emit('SIGTERM'));"],
      { env: { ...process.env, PORT: '0', HOST: '127.0.0.1', APP_TOKEN: 'test-token' }, encoding: 'utf8', timeout: 10000 },
    );
    assert.equal(restarted.status, 0, restarted.error?.message || restarted.stderr);
    const reopened = await get(`/drafts/${saved.json.id}`);
    assert.equal(reopened.json.sendAttempt.status, 'unknown');
    assert.equal(reopened.json.sendAttempt.messageId, '<restarted@test.local>');
    assert.deepStrictEqual(reopened.json.attachments, attachments);
    assert.ok(fs.existsSync(path.join(config.dataDir, 'outbox', attachments[0].uploadId)));
  });

  await check('暂存维护：仅删除过期且未被草稿或未决发送引用的附件', async () => {
    const orphan = await uploadText('孤立.txt');
    const fresh = await uploadText('新上传.txt');
    const draftAttachment = await uploadText('草稿引用.txt');
    const sendAttachment = await uploadText('发送引用.txt');
    await post('/drafts', { accountId: ACC, subject: '保留附件', attachments: [draftAttachment] });
    db.insert(sends).values({
      id: 'ck-collect', accountId: ACC, status: 'unknown',
      uploadIds: JSON.stringify([sendAttachment.uploadId]), createdAt: Date.now(),
    }).run();
    const directory = (ref) => path.join(config.dataDir, 'outbox', ref.uploadId);
    const stale = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000);
    for (const att of [orphan, draftAttachment, sendAttachment]) fs.utimesSync(directory(att), stale, stale);
    collectOutbox();
    assert.ok(!fs.existsSync(directory(orphan)));
    for (const att of [fresh, draftAttachment, sendAttachment]) assert.ok(fs.existsSync(directory(att)));
  });

  await check('数据库升级：保留旧发送记录，并恢复重启前未确认的发送', () => {
    const oldDir = fs.mkdtempSync(path.join(tmp, 'legacy-'));
    const Database = require('better-sqlite3');
    const oldDb = new Database(path.join(oldDir, 'mail.db'));
    oldDb.exec(`
      CREATE TABLE sends (id TEXT PRIMARY KEY, account_id TEXT NOT NULL, message_id TEXT,
        status TEXT NOT NULL DEFAULT 'sending', error TEXT, created_at INTEGER NOT NULL, finished_at INTEGER);
      INSERT INTO sends VALUES ('old-sent', 'old-account', '<old@test.local>', 'sent', NULL, 1, 2);
      INSERT INTO sends (id, account_id, created_at) VALUES ('old-pending', 'old-account', 1);
    `);
    oldDb.close();
    const migrated = spawnSync(process.execPath,
      ['--import', 'tsx', '-e', "require('./src/index'); setImmediate(() => process.emit('SIGTERM'));"],
      { env: { ...process.env, DATA_DIR: oldDir, PORT: '0', HOST: '127.0.0.1', APP_TOKEN: 'test-token' }, encoding: 'utf8', timeout: 10000 },
    );
    assert.equal(migrated.status, 0, migrated.error?.message || migrated.stderr);
    const reopened = new Database(path.join(oldDir, 'mail.db'), { readonly: true });
    try {
      const rows = reopened.prepare('SELECT id, status, message_id, cleanup_pending FROM sends ORDER BY id').all();
      assert.deepStrictEqual(rows, [
        { id: 'old-pending', status: 'unknown', message_id: null, cleanup_pending: 0 },
        { id: 'old-sent', status: 'sent', message_id: '<old@test.local>', cleanup_pending: 0 },
      ]);
    } finally {
      reopened.close();
    }
  });

  // ---------- 附件上传 ----------
  await check('附件：上传 → 发送 → 暂存文件被清理', async () => {
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('hello attachment')], { type: 'text/plain' }), 'hello.txt');
    const upRes = await api.request('/uploads', { method: 'POST', headers: { Authorization: `Bearer ${config.appToken}` }, body: form });
    const up = await upRes.json();
    assert.equal(upRes.status, 200, JSON.stringify(up));
    assert.ok(up.uploadId);

    const before = fake.received.length;
    const body = {
      accountId: ACC,
      clientKey: 'ck-att',
      to: 'a@b.com',
      subject: '带附件',
      text: '见附件',
      attachments: [{ uploadId: up.uploadId, storedName: up.storedName, filename: 'hello.txt', contentType: 'text/plain' }],
    };
    const res = await post('/messages/send', body);
    assert.equal(res.status, 200, JSON.stringify(res.json));
    assert.equal(fake.received.length, before + 1);

    const last = fake.received[fake.received.length - 1];
    assert.ok(last.raw.includes('hello.txt'), '原文里应有附件名');
    const staged = path.join(config.dataDir, 'outbox', up.uploadId);
    assert.ok(!fs.existsSync(staged), '发送成功后暂存目录应被删除');

    const retry = await post('/messages/send', body);
    assert.equal(retry.status, 200);
    assert.equal(retry.json.duplicate, true);
    assert.equal(retry.json.messageId, res.json.messageId);
    assert.equal(fake.received.length, before + 1);
  });

  await check('附件：超过 20MB 总量被拒绝', async () => {
    const big = Buffer.alloc(21 * 1024 * 1024, 1);
    const form = new FormData();
    form.append('file', new Blob([big], { type: 'application/octet-stream' }), 'big.bin');
    const upRes = await api.request('/uploads', { method: 'POST', headers: { Authorization: `Bearer ${config.appToken}` }, body: form });
    // 单文件上限 25MB，21MB 能上传成功，但发送时总量校验会拦下
    assert.equal(upRes.status, 200);
    const up = await upRes.json();
    const res = await post('/messages/send', {
      accountId: ACC,
      clientKey: 'ck-big',
      to: 'a@b.com',
      subject: '大附件',
      text: 'x',
      attachments: [{ uploadId: up.uploadId, storedName: up.storedName, filename: 'big.bin' }],
    });
    assert.equal(res.status, 400);
    assert.match(String(res.json.error), /20MB/);
  });

  console.log(`\n${passed} passed, ${failed} failed`);
  fake.server.close();
  closeDb();
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
