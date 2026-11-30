/**
 * 发信地址自检（连真实 SMTP，只走信封，不投递任何邮件）。
 *
 * 为什么需要它：发信失败时服务器常只回一行 `501 5.1.7 Invalid address`，
 * 看不出到底是「发件地址」还是「收件人」的问题。这个脚本把投递前的过程摊开打印：
 * 握手 → 认证 → MAIL FROM → RCPT TO，每一步的服务器原话都列出来，
 * 「哪一格被拒」一目了然。全程不发 DATA，收件人不会收到任何东西。
 *
 * 用编译产物（dist）而不是源码，这样免编译部署的机器上也能直接跑，不需要 tsx。
 *
 * 用法：
 *   npm run smtp:diag                    # 第一个账号，收件人默认与发件地址相同
 *   npm run smtp:diag -- QQ邮箱           # 按账号名 / 用户名 / 发件地址模糊匹配
 *   npm run smtp:diag -- gmail someone@example.com
 */
const net = require('node:net');
const tls = require('node:tls');
const fs = require('node:fs');
const path = require('node:path');

const DIST = path.join(__dirname, '..', 'dist');
if (!fs.existsSync(path.join(DIST, 'mail', 'compose.js'))) {
  console.log('还没编译：先跑 npm run build，再执行 npm run smtp:diag');
  process.exit(1);
}

const { db } = require(path.join(DIST, 'db', 'index.js'));
const { accounts } = require(path.join(DIST, 'db', 'schema.js'));
const { decryptSecret } = require(path.join(DIST, 'crypto.js'));
const { normalizeAuthSecret } = require(path.join(DIST, 'mail', 'hostfix.js'));
const { normalizeFromAddr, guessFromAddr } = require(path.join(DIST, 'mail', 'compose.js'));
const { normalizeSmtpPort } = require(path.join(DIST, 'mail', 'smtp.js'));

/** 从 socket 读「一行一条」，供 readReply 拼多行响应 */
function makeReader(sock) {
  let buf = '';
  const lines = [];
  let wake = null;
  sock.setEncoding('utf8');
  sock.on('data', (d) => {
    buf += d;
    let i;
    while ((i = buf.indexOf('\r\n')) >= 0) {
      lines.push(buf.slice(0, i));
      buf = buf.slice(i + 2);
    }
    if (wake) {
      const w = wake;
      wake = null;
      w();
    }
  });
  return {
    async next() {
      while (lines.length === 0) await new Promise((r) => (wake = r));
      return lines.shift();
    },
  };
}

/** 读完整回复：连续的 `250-xxx` 之后跟一行 `250 xxx` 才算结束 */
async function readReply(reader) {
  const got = [];
  for (;;) {
    const line = await reader.next();
    got.push(line);
    if (!/^\d{3}-/.test(line)) return { code: line.slice(0, 3), lines: got };
  }
}

function mask(s) {
  return s.length <= 4 ? '****' : `${s.slice(0, 2)}****${s.slice(-2)}`;
}

async function main() {
  const key = (process.argv[2] || '').trim();

  const rows = db.select().from(accounts).all();
  const acc =
    rows.find((a) => key && (a.name === key || a.username === key || a.fromAddr === key)) ||
    rows.find((a) => key && `${a.name}${a.username}${a.fromAddr || ''}`.toLowerCase().includes(key.toLowerCase())) ||
    rows[0];
  if (!acc) {
    console.log('库里还没有账号，先在设置里添加一个。');
    process.exit(0);
  }

  const rawFrom = process.env.SMTP_DIAG_FROM || acc.fromAddr || guessFromAddr(acc.username, acc.host);
  const from = normalizeFromAddr(rawFrom);
  const rcpt = normalizeFromAddr((process.argv[3] || '').trim() || from || '');
  if (!rcpt) throw new Error('请提供有效的测试收件地址');
  const { port, secure } = normalizeSmtpPort(acc.smtpPort, acc.smtpSecure);
  const host = acc.smtpHost || '';
  const servername = acc.smtpServername || host;
  const user = acc.smtpUsername || acc.username;
  const pass = normalizeAuthSecret(decryptSecret(acc.passwordEnc), servername);

  console.log(`账号      ${acc.name}（${acc.username}）`);
  console.log(`发信服务器 ${host}:${port} ${secure ? 'SSL 直连' : 'STARTTLS'}${acc.smtpServername ? `  TLS名=${acc.smtpServername}` : ''}`);
  console.log(`认证用户  ${user}  口令 ${mask(pass)}`);
  console.log(`发件地址  ${from || `(空 / 不合法：${JSON.stringify(rawFrom)})`}`);
  console.log(`测试收件人 ${rcpt}（只做 RCPT，不发正文）\n`);

  if (!host) {
    console.log('这个账号没配 SMTP 主机，无法发信。');
    process.exit(0);
  }

  let sock = secure
    ? tls.connect({ host, port, servername, rejectUnauthorized: !acc.acceptInvalidTls, timeout: 20000 })
    : net.connect({ host, port, timeout: 20000 });
  sock.on('error', (e) => {
    console.log(`连接失败：${e.message}`);
    process.exit(1);
  });
  sock.on('timeout', () => {
    console.log('连接超时（端口可能被阻断）。');
    process.exit(1);
  });

  let reader = makeReader(sock);
  const send = (cmd, shown) => {
    console.log(`>>> ${shown || cmd}`);
    sock.write(`${cmd}\r\n`);
  };
  const fail = (msg) => {
    console.log(`\n结论：${msg}`);
    try {
      sock.destroy();
    } catch {
      /* ignore */
    }
    process.exit(0);
  };

  let r = await readReply(reader);
  console.log(`S: ${r.lines.join('\nS: ')}`);
  if (r.code !== '220') fail(`服务器连 220 欢迎语都没给（${r.code}），先查服务器地址 / 端口 / 加密方式。`);

  send('EHLO mail-assistant.local');
  r = await readReply(reader);
  console.log(`S: ${r.lines.join('\nS: ')}`);
  let caps = r.lines.join(' ').toUpperCase();

  // 587 / 25 需要升级到 TLS
  if (!secure) {
    if (!/STARTTLS/.test(caps)) fail('这个端口没提供 STARTTLS，不能明文发信。多数邮箱的 587 支持；465 请改用 SSL 直连。');
    send('STARTTLS');
    r = await readReply(reader);
    console.log(`S: ${r.lines.join('\nS: ')}`);
    if (r.code !== '220') fail(`STARTTLS 被拒（${r.code}）。`);
    // 升级前把底层 socket 的 listener 摘干净，否则明文数据会被旧的 reader 抢走
    sock.removeAllListeners('data');
    sock = tls.connect({ socket: sock, servername, rejectUnauthorized: !acc.acceptInvalidTls });
    sock.on('error', (e) => {
      console.log(`TLS 握手失败：${e.message}`);
      process.exit(1);
    });
    reader = makeReader(sock);
    send('EHLO mail-assistant.local');
    r = await readReply(reader);
    console.log(`S: ${r.lines.join('\nS: ')}`);
    caps = r.lines.join(' ').toUpperCase();
  }

  if (/AUTH[ =].*LOGIN/.test(caps)) {
    send('AUTH LOGIN');
    await readReply(reader);
    send(Buffer.from(user).toString('base64'), `AUTH LOGIN <用户名 ${user}>`);
    await readReply(reader);
    send(Buffer.from(pass).toString('base64'), 'AUTH LOGIN <口令 ******>');
    r = await readReply(reader);
    console.log(`S: ${r.lines.join('\nS: ')}`);
  } else if (/AUTH[ =].*PLAIN/.test(caps)) {
    const token = Buffer.from(`\u0000${user}\u0000${pass}`).toString('base64');
    send(`AUTH PLAIN ${token}`, 'AUTH PLAIN <用户名 + 口令>');
    r = await readReply(reader);
    console.log(`S: ${r.lines.join('\nS: ')}`);
  } else {
    fail(`服务器没提供可用的 AUTH 方式（支持的是：${caps.match(/AUTH[^ ]*/g)?.join(' ') || '无'}）。`);
  }
  if (r.code !== '235') fail(`认证没过（${r.code}）。这一步失败说明账号 / 授权码不对，跟发件地址无关。`);

  // 关键一步：信封里的发件人
  if (!from) fail('发件地址这一格是空的或不是合法地址，服务器一定会在 MAIL FROM 阶段拒收。请到账号设置里改成 name@example.com。');
  send(`MAIL FROM:<${from}>`);
  r = await readReply(reader);
  console.log(`S: ${r.lines.join('\nS: ')}`);
  if (r.code !== '250') {
    fail(
      `发件地址被拒（${r.code}）。这就是界面上的报错——问题在「发件地址」这一格，不是收件人。` +
        `多数邮箱要求它等于登录账号 ${user}；别名需先在网页端添加并验证。`,
    );
  }
  console.log('        ✓ MAIL FROM 被接受（说明 501 不是发件地址这一格的问题）');

  send(`RCPT TO:<${rcpt}>`);
  r = await readReply(reader);
  console.log(`S: ${r.lines.join('\nS: ')}`);
  if (r.code !== '250' && r.code !== '251') {
    fail(`收件人被拒（${r.code}）。换一个收件地址再试，或确认对方是否拒收。`);
  }
  console.log('        ✓ RCPT TO 被接受');

  console.log('\n结论：信封能走通。如果界面仍报错，把界面上的完整报错发我——那多半是正文 / 附件阶段（DATA）的问题。');
  // 收尾不等 221：有些服务器直接断连，等下去脚本会静默结束、结论打印不出来
  try {
    sock.write('QUIT\r\n');
  } catch {
    /* ignore */
  }
  setTimeout(() => {
    try {
      sock.destroy();
    } catch {
      /* ignore */
    }
    process.exit(0);
  }, 300);
}

main().catch((e) => {
  console.log('自检异常：', e instanceof Error ? e.message : e);
  process.exit(1);
});
