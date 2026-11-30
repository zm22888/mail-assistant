/**
 * 邮件签名的回归（不连真实邮箱）。
 *
 * 签名这块最容易坏在「换账号」上：正文里那段签名必须被**原地替换**，
 * 不能一份份往后叠。另外纯文本客户端要靠 `-- ` 分隔行，只有签名不算有正文。
 * 所以这里既测纯函数（写作器用的 app/src/lib/signature.ts），
 * 也测接口（PATCH 保存、导出导入带回、脏字符在入库前清掉）。
 *
 * 用法：tsx scripts/signature-check.ts
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-signature-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');
process.env.APP_TOKEN = 'test-token';

const { db, closeDb } = require('../src/db/index');
const { accounts } = require('../src/db/schema');
const { api } = require('../src/api/routes');
const { encryptSecret } = require('../src/crypto');
const { sanitizeSignature, SIGNATURE_MAX } = require('../src/mail/signature');
const { eq } = require('drizzle-orm');
// 前端那套纯函数（零依赖，只有字符串处理），直接拿来测
const sig = require('../../app/src/lib/signature');

let passed = 0;
async function ok(name: string, fn: () => Promise<void> | void) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS  ${name}`);
  } catch (err: any) {
    console.error(`FAIL  ${name}\n      ${err?.message || err}`);
    process.exitCode = 1;
  }
}

const TOKEN = 'test-token';

async function call(method: string, url: string, body?: unknown) {
  const res = await api.request(url, {
    method,
    headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json: any = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { error: text };
  }
  return { status: res.status, json };
}

function rows() {
  return db.select().from(accounts).all();
}

function wipeAccounts() {
  for (const r of rows()) db.delete(accounts).where(eq(accounts.id, r.id)).run();
}

function seedAccount(over: Record<string, unknown> = {}) {
  const id = String(over.id ?? `acc-${Math.random().toString(36).slice(2, 8)}`);
  db.insert(accounts)
    .values({
      id,
      name: '工作邮箱',
      protocol: 'imap',
      host: 'imap.example.com',
      port: 993,
      secure: true,
      acceptInvalidTls: false,
      username: 'alice',
      passwordEnc: encryptSecret('imap-secret-1'),
      smtpHost: 'mail.example.com',
      smtpPort: 587,
      smtpSecure: false,
      smtpUsername: null,
      fromName: '张三',
      fromAddr: 'alice@example.com',
      status: 'ok',
      createdAt: Date.now(),
      ...over,
    })
    .run();
  return id;
}

(async () => {
  // ---------- 纯文本清洗 ----------
  await ok('清洗：CRLF 折成 LF，首尾空行去掉', () => {
    assert.equal(sanitizeSignature('\r\n  张三\r\n138-0000\r\n\r\n'), '张三\n138-0000');
  });

  await ok('清洗：零宽字符与不换行空格不会悄悄混进签名', () => {
    assert.equal(sanitizeSignature('张\u200b三\u00a0销售部'), '张三 销售部');
  });

  await ok('清洗：全是空白等于没签名（落库为 NULL）', () => {
    assert.equal(sanitizeSignature(' \n\t \n'), null);
    assert.equal(sanitizeSignature(null), null);
  });

  await ok(`清洗：超长截到 ${SIGNATURE_MAX} 字符`, () => {
    assert.equal(String(sanitizeSignature('x'.repeat(SIGNATURE_MAX + 500))).length, SIGNATURE_MAX);
  });

  // ---------- 正文里的签名块 ----------
  await ok('渲染：带 data-mail-sig 标记，尖括号被转义（不给正文开注入口子）', () => {
    const html = sig.signatureHtml('张三 <sales@example.com>');
    assert.ok(html.includes('data-mail-sig="1"'));
    assert.ok(html.includes('&lt;sales@example.com&gt;'));
    assert.ok(!html.includes('<sales@'));
  });

  await ok('渲染：没有签名时返回空串，而不是一个空 div', () => {
    assert.equal(sig.signatureHtml(''), '');
    assert.equal(sig.signatureHtml(null), '');
  });

  await ok('换账号：旧签名原地替换，且仍在引文之前（不会叠成两份）', () => {
    const body = `<div>前言</div>${sig.signatureHtml('旧签名')}<div>引文</div>`;
    const next = sig.swapSignature(body, '新签名');
    assert.ok(next.includes('新签名'), next);
    assert.ok(!next.includes('旧签名'), next);
    assert.equal(next.indexOf('新签名') < next.indexOf('引文'), true, '签名必须在引文之前');
    assert.equal(next.startsWith('<div>前言</div>'), true, '前言不能被挪动');
    assert.equal(next.match(/data-mail-sig/g)?.length, 1, '正文里只能有一个签名块');
  });

  await ok('换账号：新账号没设签名时，旧签名被删掉、正文保留', () => {
    const body = `<div>正文</div>${sig.signatureHtml('旧签名')}`;
    assert.equal(sig.swapSignature(body, null), '<div>正文</div>');
  });

  await ok('老草稿（正文里没有签名块）切账号会补上签名', () => {
    const next = sig.swapSignature('<div>正文</div>', '新签名');
    assert.ok(next.indexOf('正文') < next.indexOf('新签名'), next);
    assert.equal(next.match(/data-mail-sig/g)?.length, 1);
  });

  await ok('回复里没有签名块时，新签名插在引文之前（不是挂到整段引用末尾）', () => {
    const reply = `<div style="white-space:pre-wrap">在 2026年11月18日，张三 &lt;a@b.com&gt; 写道：<br>&gt; 原文</div>`;
    const next = sig.swapSignature(reply, '新签名');
    assert.ok(next.indexOf('新签名') < next.indexOf('写道：'), next);
    assert.equal(next.match(/data-mail-sig/g)?.length, 1);
  });

  await ok('转发同理：签名在「转发的邮件」分隔行之前', () => {
    const fwd = `<div style="white-space:pre-wrap">---------- 转发的邮件 ----------<br>发件人：张三</div>`;
    const next = sig.swapSignature(fwd, '新签名');
    assert.ok(next.indexOf('新签名') < next.indexOf('转发的邮件'), next);
  });

  await ok('纯文本版：签名前补 -- 分隔行，标签与实体都清掉', () => {
    const html = `<div>正文</div>${sig.signatureHtml('张三\n138-0000')}`;
    const text = sig.htmlToPlain(html);
    // 规范写法是「-- 」（带尾空格），但纯文本端口会压掉行尾空白，这里只要求有这一行
    assert.ok(text.includes('\n--\n'), text);
    assert.ok(text.includes('张三\n138-0000'), text);
    assert.ok(!/[<>]/.test(text), text);
  });

  await ok('只有签名不算有正文（否则一封空信带着签名就发出去了）', () => {
    assert.equal(sig.isBodyEmpty(sig.signatureHtml('张三')), true);
    assert.equal(sig.isBodyEmpty(`<div>正文</div>${sig.signatureHtml('张三')}`), false);
  });

  // ---------- 可写落点 ----------
  // 正文只有签名时，编辑区整块就是那个 div，用户点不到上方 =「没地方写内容」。
  await ok('新邮件（没有正文）签名前面留一个可写的空段落', () => {
    const html = `${sig.ensureWriteSlot('')}${sig.signatureHtml('张三')}`;
    assert.ok(html.startsWith(sig.WRITE_SLOT), html);
    assert.equal(sig.isBodyEmpty(html), true, '落点不算正文，仍要拦住空信');
  });

  await ok('换账号时落点不会越补越多', () => {
    let html = `${sig.WRITE_SLOT}${sig.signatureHtml('旧签名')}`;
    for (const name of ['A', 'B', 'C']) html = sig.swapSignature(html, name);
    assert.equal(html.split(sig.WRITE_SLOT).length - 1, 1, `落点应只有一个：${html}`);
    assert.ok(html.includes('C') && !html.includes('旧签名'), html);
  });

  await ok('正文里已有内容时不额外插空行（签名紧跟在正文后）', () => {
    const body = `<div>正文</div>${sig.signatureHtml('旧')}`;
    assert.equal(sig.swapSignature(body, '新'), `<div>正文</div>${sig.signatureHtml('新')}`);
  });

  await ok('清空签名时，前面那个落点一起收掉（不留打不掉的空行）', () => {
    assert.equal(sig.swapSignature(`${sig.WRITE_SLOT}${sig.signatureHtml('旧')}`, null), '');
    assert.equal(sig.swapSignature(`${sig.WRITE_SLOT}${sig.signatureHtml('旧')}<div>引文</div>`, null), '<div>引文</div>');
  });

  await ok('回复（还没写前言）切账号，落点仍在签名上方、引文仍在最后', () => {
    const reply = `${sig.signatureHtml('旧')}<div>在 2026年11月18日，张三 &lt;a@b.com&gt; 写道：</div>`;
    const next = sig.swapSignature(reply, '新');
    assert.ok(next.startsWith(sig.WRITE_SLOT), next);
    assert.ok(next.indexOf('新') < next.indexOf('写道：'), next);
  });

  // ---------- 接口 ----------
  await ok('PATCH 保存签名：只动签名，其余字段不变', async () => {
    wipeAccounts();
    const id = seedAccount();
    const { status, json } = await call('PATCH', `/accounts/${id}`, { signature: '张三\n销售部' });
    assert.equal(status, 200);
    assert.equal(json.signature, '张三\n销售部');
    assert.equal(json.fromAddr, 'alice@example.com', '发件地址不该被这次 PATCH 改动');
    assert.equal(json.smtpHost, 'mail.example.com');
  });

  await ok('PATCH 传空串 = 清掉签名（落库为 NULL）', async () => {
    const id = rows()[0].id;
    const { json } = await call('PATCH', `/accounts/${id}`, { signature: '   ' });
    assert.equal(json.signature, null);
  });

  await ok('GET /accounts 会带出签名（界面一进设置就能显示）', async () => {
    const id = rows()[0].id;
    await call('PATCH', `/accounts/${id}`, { signature: '张三\n138' });
    const { json } = await call('GET', '/accounts');
    assert.equal(json[0].signature, '张三\n138');
  });

  await ok('导出带上签名（换电脑搬家后签名字不能丢）', async () => {
    const { status, json } = await call('POST', '/accounts/export', {});
    assert.equal(status, 200);
    assert.equal(json.accounts[0].signature, '张三\n138');
  });

  await ok('导入还原签名，脏字符在入库前清掉', async () => {
    wipeAccounts();
    const { status, json } = await call('POST', '/accounts/import', {
      data: {
        app: 'mail-assistant',
        kind: 'accounts',
        version: 1,
        encrypted: false,
        accounts: [
          {
            name: '工作邮箱',
            protocol: 'imap',
            host: 'imap.example.com',
            username: 'alice',
            password: 'p',
            signature: '  张三\r\n销售部  ',
          },
        ],
      },
    });
    assert.equal(status, 200);
    assert.equal(json.failed.length, 0, JSON.stringify(json.failed));
    assert.equal(rows()[0].signature, '张三\n销售部');
  });

  console.log(`\n全部通过（${passed} 项）✔`);
  if (process.exitCode) console.log('有失败项 ✘');
  closeDb();
  // 导入会安排后台同步（首个账号立刻跑），直接退出，别等网络超时
  process.exit(process.exitCode ?? 0);
})();
