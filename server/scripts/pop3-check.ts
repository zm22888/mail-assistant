/**
 * POP3 端到端回归检查（临时库 + 本地伪服务器，不连外网）。
 *
 * 用 node:net 起一个假 POP3 服务器，验证真实协议交互：
 *  1. 登录与 STAT / UIDL / LIST / TOP / RETR 解析
 *  2. 按 UIDL 去重（重复同步不重复入库）
 *  3. 服务器删信后序号整体前移，本地仍能正确识别并清理（不误删、不重复）
 *  4. TOP 只取信头 → 正文保持懒加载；RETR 时点转义（dot-stuffing）正确还原
 *  5. 服务器不支持 TOP 时自动回退 RETR，并顺手把正文存下来
 *  6. 单轮批量上限（POP_FETCH_BATCH）
 *  7. 登录失败给出可操作的错误信息
 *
 * 用法：npm run regression（内部用 tsx 执行）
 */
const fs = require('node:fs');
const os = require('node:os');
const net = require('node:net');
const path = require('node:path');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-pop3-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');
// 每轮只拉 2 封：顺便验证批量上限与「分轮补齐」
process.env.POP_FETCH_BATCH = '2';
// 默认关闭正文预取，先验证纯懒加载；预取单独开一个用例
process.env.BODY_PREFETCH_PER_SYNC = '0';

const { db, sqlite, closeDb } = require('../src/db/index');
const { config } = require('../src/config');
const { accounts, folders, messages, attachments } = require('../src/db/schema');
const { encryptSecret } = require('../src/crypto');
const { testPop3Connection, connectPop3 } = require('../src/pop3/client');
const { loadMessageBody } = require('../src/mail/body');
const { syncManager } = require('../src/sync/engine');
const { eq } = require('drizzle-orm');

let passed = 0;
async function ok(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err) {
    console.error(`FAIL  ${name}\n      ${err.message}`);
    process.exitCode = 1;
  }
}

// ---------- 伪 POP3 服务器 ----------

const BOUNDARY = 'BOUNDARY-xyz';

function buildRaw({ subject, from, date, body, attachment }) {
  const head = [
    `From: ${from}`,
    'To: me@example.com',
    `Subject: ${subject}`,
    `Date: ${date}`,
    `Message-ID: <${Buffer.from(subject).toString('hex').slice(0, 12)}@example.com>`,
    'MIME-Version: 1.0',
  ];
  if (!attachment) {
    return `${[...head, 'Content-Type: text/plain; charset=utf-8', '', body].join('\r\n')}\r\n`;
  }
  const b64 = Buffer.from(attachment.content, 'utf8').toString('base64');
  return [
    ...head,
    `Content-Type: multipart/mixed; boundary="${BOUNDARY}"`,
    '',
    `--${BOUNDARY}`,
    'Content-Type: text/plain; charset=utf-8',
    '',
    body,
    `--${BOUNDARY}`,
    `Content-Type: ${attachment.contentType}; name="${attachment.filename}"`,
    'Content-Transfer-Encoding: base64',
    `Content-Disposition: attachment; filename="${attachment.filename}"`,
    '',
    b64,
    `--${BOUNDARY}--`,
    '',
  ].join('\r\n');
}

/** 起一个假 POP3 服务器；messages 数组可增删，模拟服务器端变化 */
function startFakePop3(opts) {
  const options = { user: 'u@example.com', pass: 'secret', supportTop: true, ...opts };
  const store = options.messages.map((m) => ({ uidl: m.uidl, raw: m.raw }));
  const stats = { retr: 0, top: 0, uidl: 0 };

  const server = net.createServer((sock) => {
    let buf = '';
    let authed = false;
    sock.write('+OK fake POP3 ready\r\n');

    const sendBlock = (text) => {
      for (const line of text.split('\r\n')) {
        sock.write((line.startsWith('.') ? `.${line}` : line) + '\r\n');
      }
      sock.write('.\r\n');
    };
    const headersOf = (raw) => {
      const idx = raw.indexOf('\r\n\r\n');
      return idx >= 0 ? `${raw.slice(0, idx)}\r\n\r\n` : raw;
    };

    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx = buf.indexOf('\r\n');
      while (idx >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const [cmdRaw, ...args] = line.split(' ');
        const cmd = (cmdRaw || '').toUpperCase();

        if (cmd === 'USER') {
          sock.write('+OK user accepted\r\n');
        } else if (cmd === 'PASS') {
          if (args.join(' ') === options.pass) {
            authed = true;
            sock.write('+OK mailbox locked and ready\r\n');
          } else {
            sock.write('-ERR [AUTH] invalid credentials\r\n');
          }
        } else if (cmd === 'STAT') {
          const size = store.reduce((n, m) => n + Buffer.byteLength(m.raw), 0);
          sock.write(`+OK ${store.length} ${size}\r\n`);
        } else if (cmd === 'UIDL') {
          stats.uidl += 1;
          sock.write('+OK uidl follows\r\n');
          sendBlock(store.map((m, i) => `${i + 1} ${m.uidl}`).join('\r\n'));
        } else if (cmd === 'LIST') {
          sock.write('+OK list follows\r\n');
          sendBlock(store.map((m, i) => `${i + 1} ${Buffer.byteLength(m.raw)}`).join('\r\n'));
        } else if (cmd === 'TOP') {
          if (!options.supportTop) {
            sock.write('-ERR TOP not supported\r\n');
          } else {
            stats.top += 1;
            const m = store[Number(args[0]) - 1];
            sock.write('+OK top follows\r\n');
            sendBlock(m ? headersOf(m.raw) : '');
          }
        } else if (cmd === 'RETR') {
          stats.retr += 1;
          const m = store[Number(args[0]) - 1];
          if (!m) sock.write('-ERR no such message\r\n');
          else {
            sock.write('+OK message follows\r\n');
            sendBlock(m.raw);
          }
        } else if (cmd === 'QUIT') {
          sock.write('+OK bye\r\n');
          sock.end();
        } else {
          sock.write(`-ERR unknown command ${cmd}\r\n`);
        }
        idx = buf.indexOf('\r\n');
      }
    });
    sock.on('error', () => {});
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({
        port: server.address().port,
        store,
        stats,
        close: () => new Promise((r) => server.close(r)),
      });
    });
  });
}

// ---------- 用例 ----------

async function main() {
  const msg1 = {
    uidl: 'UIDL-A',
    raw: buildRaw({
      subject: '=?UTF-8?B?5L2g5aW977yM6L+Z5piv5rWL6K+V6YKu5Lu2?=',
      from: 'Alice <alice@example.com>',
      date: 'Mon, 16 Nov 2026 09:00:00 +0800',
      body: '第一封：带附件的邮件\r\n.这一行以点开头\r\n结尾',
      attachment: { filename: 'note.txt', contentType: 'text/plain', content: 'hello attachment' },
    }),
  };
  const msg2 = {
    uidl: 'UIDL-B',
    raw: buildRaw({
      subject: '第二封 普通邮件',
      from: 'Bob <bob@example.com>',
      date: 'Mon, 16 Nov 2026 10:00:00 +0800',
      body: '第二封正文 POP3 测试',
    }),
  };
  const msg3 = {
    uidl: 'UIDL-C',
    raw: buildRaw({
      subject: '第三封 最新邮件',
      from: 'Carol <carol@example.com>',
      date: 'Mon, 16 Nov 2026 11:00:00 +0800',
      body: '第三封正文',
    }),
  };

  const server = await startFakePop3({ messages: [msg1, msg2, msg3] });
  const cfg = {
    host: '127.0.0.1',
    port: server.port,
    secure: false,
    acceptInvalidTls: false,
    username: 'u@example.com',
    password: 'secret',
  };

  // 1) 协议层
  await ok('登录 + STAT 返回邮件数与总字节数', async () => {
    const stat = await testPop3Connection(cfg);
    assert.strictEqual(stat.count, 3);
    assert.ok(stat.size > 0);
  });

  await ok('UIDL / LIST / TOP / RETR 解析正确', async () => {
    const client = await connectPop3(cfg);
    try {
      const refs = await client.uidl();
      assert.deepStrictEqual(refs.map((r) => r.uidl), ['UIDL-A', 'UIDL-B', 'UIDL-C']);
      const sizes = await client.list();
      assert.strictEqual(sizes.size, 3);
      const top = await client.top(2, 0);
      assert.ok(top && top.toString('utf8').includes('Subject: 第二封'), 'TOP 应返回信头');
      assert.ok(!top.toString('utf8').includes('第二封正文'), 'TOP 0 不应带正文');
      const full = await client.retr(2);
      assert.ok(full.toString('utf8').includes('第二封正文'), 'RETR 应返回正文');
    } finally {
      await client.quit();
    }
  });

  await ok('登录失败时错误信息可指导操作', async () => {
    await assert.rejects(
      () => testPop3Connection({ ...cfg, password: 'wrong' }),
      (err) => {
        assert.match(err.message, /POP3 登录失败/);
        assert.match(err.message, /invalid credentials/);
        return true;
      },
    );
  });

  await ok('连接失败时错误信息标明 POP3 与目标地址', async () => {
    await assert.rejects(
      () => testPop3Connection({ ...cfg, port: 1 }),
      (err) => {
        assert.match(err.message, /无法连接 POP3 服务器 127\.0\.0\.1:1/);
        return true;
      },
    );
  });

  // 2) 账号与首次同步
  const ACC = 'acc-pop3';
  db.insert(accounts)
    .values({
      id: ACC,
      name: 'POP3 测试',
      protocol: 'pop3',
      host: cfg.host,
      port: cfg.port,
      secure: false,
      acceptInvalidTls: false,
      username: cfg.username,
      passwordEnc: encryptSecret(cfg.password),
      status: 'pending',
      createdAt: Date.now(),
    })
    .run();

  const localMessages = () => db.select().from(messages).where(eq(messages.accountId, ACC)).orderBy(messages.uid).all();

  await ok('首次同步按批量上限只取最新 2 封', async () => {
    const r = await syncManager.syncAccount(ACC);
    assert.ok(r.ok, `同步失败: ${r.error}`);
    const rows = localMessages();
    assert.strictEqual(rows.length, 2, `期望 2 封，实际 ${rows.length}`);
    // 序号大的是新邮件，优先拉取
    assert.deepStrictEqual(rows.map((r2) => r2.remoteId), ['UIDL-B', 'UIDL-C']);
  });

  await ok('POP3 账号自动建立单一收件箱', () => {
    const fs2 = db.select().from(folders).where(eq(folders.accountId, ACC)).all();
    assert.strictEqual(fs2.length, 1);
    assert.strictEqual(fs2[0].path, 'INBOX');
  });

  await ok('增量同步补齐剩余 1 封，且不重复入库', async () => {
    const r = await syncManager.syncAccount(ACC);
    assert.ok(r.ok, `同步失败: ${r.error}`);
    assert.strictEqual(localMessages().length, 3);
    const r2 = await syncManager.syncAccount(ACC);
    assert.ok(r2.ok);
    assert.strictEqual(localMessages().length, 3, '重复同步不应产生重复邮件');
  });

  await ok('TOP 模式下正文保持未加载（懒加载生效）', () => {
    for (const m of localMessages()) {
      assert.strictEqual(m.fetchedAt, null, `${m.subject} 不应预取正文`);
      assert.ok(m.snippet === null);
    }
  });

  await ok('信头解析：编码词主题被解码、发件人/日期/大小齐全', () => {
    const first = localMessages().find((m) => m.remoteId === 'UIDL-A');
    assert.strictEqual(first.subject, '你好，这是测试邮件');
    assert.strictEqual(first.fromAddr, 'alice@example.com');
    assert.strictEqual(first.fromName, 'Alice');
    assert.ok(first.date > 0);
    assert.ok(first.size > 0);
    assert.strictEqual(first.seen, false);
  });

  // 3) 正文懒加载 + 点转义 + 附件
  await ok('打开邮件时 RETR 取正文，点转义被正确还原', async () => {
    const first = localMessages().find((m) => m.remoteId === 'UIDL-A');
    await loadMessageBody(first);
    const fresh = db.select().from(messages).where(eq(messages.id, first.id)).get();
    assert.ok(fresh.bodyText.includes('第一封'), `正文: ${fresh.bodyText}`);
    assert.ok(fresh.bodyText.includes('.这一行以点开头'), '以点开头的行应原样保留');
    assert.ok(!fresh.bodyText.includes('..这一行'), '不应残留点转义');
    assert.ok(fresh.fetchedAt > 0);
  });

  await ok('附件落盘并记录', () => {
    const first = localMessages().find((m) => m.remoteId === 'UIDL-A');
    const atts = db.select().from(attachments).where(eq(attachments.messageId, first.id)).all();
    assert.strictEqual(atts.length, 1);
    assert.strictEqual(atts[0].filename, 'note.txt');
    const abs = path.join(config.attachmentDir, ...atts[0].path.split('/'));
    assert.ok(fs.existsSync(abs), '附件文件应存在');
    assert.strictEqual(fs.readFileSync(abs, 'utf8'), 'hello attachment');
  });

  await ok('重复加载正文不会重复写附件', async () => {
    const first = localMessages().find((m) => m.remoteId === 'UIDL-A');
    await loadMessageBody(first);
    const atts = db.select().from(attachments).where(eq(attachments.messageId, first.id)).all();
    assert.strictEqual(atts.length, 1);
  });

  // 4) 服务器端删信：序号整体前移，去重与清理都要正确
  await ok('服务器删信后清理本地、且不重复下载仍存在的邮件', async () => {
    const before = localMessages();
    const removed = before.find((m) => m.remoteId === 'UIDL-B');
    const keptUids = new Set(before.filter((m) => m.remoteId !== 'UIDL-B').map((m) => m.uid));
    server.store.splice(1, 1); // 删掉中间那封，剩下两封的序号前移

    const r = await syncManager.syncAccount(ACC);
    assert.ok(r.ok, `同步失败: ${r.error}`);
    const after = localMessages();
    assert.strictEqual(after.length, 2, `期望 2 封，实际 ${after.length}`);
    assert.ok(!after.some((m) => m.id === removed.id), '被删邮件应已清理');
    assert.deepStrictEqual(after.map((m) => m.uid).sort(), [...keptUids].sort(), '仍存在的邮件不应重新入库');
  });

  // 5) 正文预取（搜索覆盖率）
  await ok('开启预取后，下一轮同步自动补齐正文', async () => {
    config.bodyPrefetchPerSync = 5;
    try {
      const r = await syncManager.syncAccount(ACC);
      assert.ok(r.ok, `同步失败: ${r.error}`);
      const rows = localMessages();
      assert.ok(rows.every((m) => m.fetchedAt !== null), '所有邮件正文都应已加载');
    } finally {
      config.bodyPrefetchPerSync = 0;
    }
  });

  // 6) 服务器不支持 TOP → 回退 RETR
  await ok('服务器不支持 TOP 时回退 RETR，并把正文一起存下来', async () => {
    const noTopServer = await startFakePop3({ messages: [msg2], supportTop: false });
    const accId = 'acc-pop3-notop';
    db.insert(accounts)
      .values({
        id: accId,
        name: '不支持 TOP',
        protocol: 'pop3',
        host: '127.0.0.1',
        port: noTopServer.port,
        secure: false,
        acceptInvalidTls: false,
        username: 'u@example.com',
        passwordEnc: encryptSecret('secret'),
        status: 'pending',
        createdAt: Date.now(),
      })
      .run();
    try {
      const r = await syncManager.syncAccount(accId);
      assert.ok(r.ok, `同步失败: ${r.error}`);
      const rows = db.select().from(messages).where(eq(messages.accountId, accId)).all();
      assert.strictEqual(rows.length, 1);
      assert.ok(rows[0].fetchedAt !== null, '回退路径应直接存下正文');
      assert.ok(rows[0].bodyText.includes('第二封正文'));
      assert.ok(noTopServer.stats.retr >= 1, '应至少调用一次 RETR');
    } finally {
      await noTopServer.close();
    }
  });

  // 7) 清理
  if (process.env.PAGINATION_BENCHMARK === '1') {
    const batch = Array.from({ length: 20 }, (_, i) => ({ ...msg2, uidl: `BENCH-${i}` }));
    server.store.push(...batch);
    const previousBatchSize = config.popFetchBatch;
    config.popFetchBatch = batch.length;
    try {
      assert.ok((await syncManager.syncAccount(ACC)).ok, '先同步模拟邮件信头');
      assert.equal(localMessages().filter((m) => m.fetchedAt === null).length, batch.length);
      config.bodyPrefetchPerSync = batch.length;
      const start = performance.now();
      assert.ok((await syncManager.syncAccount(ACC)).ok, '预取模拟邮件正文');
      const elapsed = performance.now() - start;
      assert.ok(localMessages().every((m) => m.fetchedAt !== null));
      console.log(`BENCH  本地 POP3 预取并索引 ${batch.length} 封邮件的同步轮次 ${elapsed.toFixed(1)} ms`);
    } finally {
      config.popFetchBatch = previousBatchSize;
      config.bodyPrefetchPerSync = 0;
    }
  }

  await ok('删除账号后邮件与账号一并消失', () => {
    const { purgeAccountMessages } = require('../src/db/purge');
    purgeAccountMessages(ACC);
    db.delete(folders).where(eq(folders.accountId, ACC)).run();
    db.delete(accounts).where(eq(accounts.id, ACC)).run();
    assert.strictEqual(db.select().from(messages).where(eq(messages.accountId, ACC)).all().length, 0);
    assert.strictEqual(db.select().from(accounts).where(eq(accounts.id, ACC)).all().length, 0);
  });

  await server.close();
}

main()
  .then(() => {
    syncManager.stopAll();
    closeDb();
    fs.rmSync(tmp, { recursive: true, force: true });
    console.log(process.exitCode === 1 ? '\n存在失败项 ✘' : `\n全部通过（${passed} 项）✔`);
  })
  .catch((err) => {
    console.error('检查脚本异常:', err);
    process.exit(1);
  });
