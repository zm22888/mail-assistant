/**
 * 账号导出 / 导入的接口级回归（不连真实邮箱）。
 *
 * 这条路最容易出错的地方不是「能不能导出」，而是：
 *  1. 换机器后密钥不同 —— 导出必须是明文、导入必须用本机密钥重新加密，
 *     否则文件搬过去解不开，或者库里存的是一段别的机器才能解的密文；
 *  2. 口令加密不能是假的：口令错必须解不开，密文里不能出现明文授权码；
 *  3. 企业邮箱短名（alice）必须补成完整地址，不然导入的账号一发信就 501；
 *  4. 重复导入不能把账号变成两份（skip / overwrite 两种模式都要对）。
 *
 * 用法：tsx scripts/transfer-check.ts
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const assert = require('node:assert');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-assistant-transfer-'));
process.env.DATA_DIR = tmp;
process.env.WEB_DIR = path.join(tmp, 'no-web');
process.env.APP_TOKEN = 'test-token';

const { db, closeDb } = require('../src/db/index');
const { accounts } = require('../src/db/schema');
const { api } = require('../src/api/routes');
const { encryptSecret, decryptSecret } = require('../src/crypto');
const { eq } = require('drizzle-orm');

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

/** 直接用 SQL 把账号清空，避免导入测试互相干扰 */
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
  // ---------------------------------------------------------------- 导出
  await ok('导出：明文模式下带出授权码，且不含本机密文', async () => {
    wipeAccounts();
    seedAccount({ id: 'a1' });
    const { status, json } = await call('POST', '/accounts/export', {});
    assert.equal(status, 200);
    assert.equal(json.app, 'mail-assistant');
    assert.equal(json.kind, 'accounts');
    assert.equal(json.encrypted, false);
    assert.equal(json.count, 1);
    const a = json.accounts[0];
    assert.equal(a.password, 'imap-secret-1', '导出必须是解密后的明文，否则换机器解不开');
    assert.equal(a.passwordEnc, undefined, '不能把本机密文写进文件');
    assert.equal(a.host, 'imap.example.com');
    assert.equal(a.smtpPort, 587);
    assert.match(json.exportedAt, /^\d{4}-\d{2}-\d{2}T/);
  });

  await ok('导出：指定 ids 只导出选中的账号', async () => {
    wipeAccounts();
    seedAccount({ id: 'k1' });
    seedAccount({ id: 'k2', name: 'QQ 邮箱', host: 'imap.qq.com', username: 'me@qq.com' });
    const { json } = await call('POST', '/accounts/export', { ids: ['k2'] });
    assert.equal(json.count, 1);
    assert.equal(json.accounts[0].name, 'QQ 邮箱');
  });

  await ok('导出：口令加密后文件里既没有明文授权码也没有 accounts', async () => {
    wipeAccounts();
    seedAccount({ id: 'e1' });
    const { json } = await call('POST', '/accounts/export', { passphrase: 'open-sesame' });
    assert.equal(json.encrypted, true);
    assert.equal(json.accounts, undefined, '加密后不应再带明文列表');
    assert.equal(json.cipher.kdf, 'scrypt');
    assert.equal(json.cipher.alg, 'aes-256-gcm');
    const flat = JSON.stringify(json);
    assert.ok(!flat.includes('imap-secret-1'), '密文里不允许出现明文授权码');
    assert.ok(!flat.includes('alice@example.com'), '加密应覆盖整个账号列表（含发件地址）');
  });

  // ---------------------------------------------------------------- 导入
  await ok('导入：口令不对时报错，明确说是口令问题', async () => {
    const { json: exported } = await call('POST', '/accounts/export', { passphrase: 'right-pass' });
    wipeAccounts();
    const { status, json } = await call('POST', '/accounts/import', { data: exported, passphrase: 'wrong-pass' });
    assert.equal(status, 400);
    assert.ok(String(json.error).includes('口令'), `报错要提到口令，实际：${json.error}`);
    assert.equal(rows().length, 0, '口令不对时不能落库');
  });

  await ok('导入：口令正确 → 账号恢复，且用本机密钥重新加密', async () => {
    wipeAccounts();
    seedAccount({ id: 'r1' });
    const { json: exported } = await call('POST', '/accounts/export', { passphrase: 'right-pass' });
    wipeAccounts();
    const { status, json } = await call('POST', '/accounts/import', { data: exported, passphrase: 'right-pass' });
    assert.equal(status, 200);
    assert.equal(json.encrypted, true);
    assert.deepEqual(json.added, ['工作邮箱']);
    const restored = rows()[0];
    assert.ok(restored, '账号应已落库');
    assert.notEqual(restored.passwordEnc, 'imap-secret-1', '不能把明文直接存进 password_enc');
    assert.equal(decryptSecret(restored.passwordEnc), 'imap-secret-1', '新密文必须能用本机密钥解开');
    // 导入会立刻起一次后台同步，状态可能是 pending 或 syncing，但不能是旧的 ok
    assert.ok(['pending', 'syncing'].includes(restored.status), `导入后应重新同步，实际 ${restored.status}`);
  });

  await ok('导入：黏贴的字符串（带首尾空白）也能解析', async () => {
    wipeAccounts();
    seedAccount({ id: 's1' });
    const { json: exported } = await call('POST', '/accounts/export', {});
    wipeAccounts();
    const { status, json } = await call('POST', '/accounts/import', { data: `\n  ${JSON.stringify(exported)}\n` });
    assert.equal(status, 200);
    assert.equal(json.added.length, 1);
  });

  await ok('导入：默认 skip，同一个账号不会变成两份', async () => {
    // 上一条已经导入了一个，再导一次同样的内容
    const { json: exported } = await call('POST', '/accounts/export', {});
    const before = rows().length;
    const { status, json } = await call('POST', '/accounts/import', { data: exported });
    assert.equal(status, 200);
    assert.equal(json.added.length, 0, '不该新增');
    assert.equal(json.skipped.length, 1, '应报告跳过');
    assert.ok(String(json.skipped[0].reason).includes('已有'), '跳过原因要可读');
    assert.equal(rows().length, before, '账号数量不能变');
  });

  await ok('导入：overwrite 覆盖配置但保留本地 id（已同步的邮件不丢）', async () => {
    const oldId = rows()[0].id;
    const { json: exported } = await call('POST', '/accounts/export', {});
    // 改一改文件内容：换名称与端口，再看是否落到原记录上
    exported.accounts[0].name = '工作邮箱（新）';
    exported.accounts[0].port = 143;
    exported.accounts[0].secure = false;
    exported.accounts[0].password = 'rotated-secret';
    const { status, json } = await call('POST', '/accounts/import', { data: exported, mode: 'overwrite' });
    assert.equal(status, 200);
    assert.equal(json.mode, 'overwrite');
    assert.equal(json.updated.length, 1);
    const after = rows();
    assert.equal(after.length, 1, '覆盖模式不能新增记录');
    assert.equal(after[0].id, oldId, 'id 必须保持不变');
    assert.equal(after[0].name, '工作邮箱（新）');
    assert.equal(after[0].port, 143);
    assert.equal(after[0].secure, false);
    assert.equal(decryptSecret(after[0].passwordEnc), 'rotated-secret', '授权码应被覆盖');
  });

  await ok('导入：没有口令不能解加密文件', async () => {
    const { json: exported } = await call('POST', '/accounts/export', { passphrase: 'p1' });
    const { status, json } = await call('POST', '/accounts/import', { data: exported });
    assert.equal(status, 400);
    assert.ok(String(json.error).includes('口令'));
  });

  // ---------------------------------------------------------------- 字段清洗
  await ok('导入：企业邮箱短名补成完整发件地址（否则发信 501）', async () => {
    wipeAccounts();
    const payload = {
      app: 'mail-assistant',
      kind: 'accounts',
      version: 1,
      exportedAt: new Date().toISOString(),
      encrypted: false,
      notice: '',
      accounts: [
        {
          name: '企业邮箱',
          protocol: 'imap',
          host: 'imap.example.com',
          port: 993,
          secure: true,
          username: 'alice',
          password: 'pw',
          fromAddr: 'alice',
        },
      ],
    };
    const { status } = await call('POST', '/accounts/import', { data: payload });
    assert.equal(status, 200);
    assert.equal(rows()[0].fromAddr, 'alice@example.com', '短名要按收信域名补齐');
  });

  await ok('导入：缺端口/加密标志时按协议取标准值', async () => {
    wipeAccounts();
    const payload = {
      app: 'mail-assistant',
      kind: 'accounts',
      version: 1,
      encrypted: false,
      accounts: [{ name: 'POP', protocol: 'pop3', host: 'pop.example.com', username: 'a@b.com', password: 'p' }],
    };
    const { status } = await call('POST', '/accounts/import', { data: payload });
    assert.equal(status, 200);
    const r = rows()[0];
    assert.equal(r.port, 995, 'POP3 缺端口应默认 995');
    assert.equal(r.secure, true, '995 应推成加密连接');
  });

  await ok('导入：imap.google.com 这种写法会被纠正成 imap.gmail.com', async () => {
    wipeAccounts();
    const payload = {
      app: 'mail-assistant',
      kind: 'accounts',
      version: 1,
      encrypted: false,
      accounts: [{ name: 'Gmail', protocol: 'imap', host: 'imap.google.com', username: 'me@gmail.com', password: 'p' }],
    };
    await call('POST', '/accounts/import', { data: payload });
    assert.equal(rows()[0].host, 'imap.gmail.com');
  });

  await ok('导入：不是本应用的文件 → 明确拒绝', async () => {
    const { status, json } = await call('POST', '/accounts/import', { data: '{"hello":1}' });
    assert.equal(status, 400);
    assert.ok(String(json.error).includes('kit') || String(json.error).includes('配置文件'), String(json.error));
  });

  await ok('导入：坏 JSON → 提示检查复制完整性', async () => {
    const { status, json } = await call('POST', '/accounts/import', { data: '{oops' });
    assert.equal(status, 400);
    assert.ok(String(json.error).includes('JSON'), String(json.error));
  });

  await ok('导入：单条缺字段时指出是第几个账号', async () => {
    const payload = {
      app: 'mail-assistant',
      kind: 'accounts',
      version: 1,
      encrypted: false,
      accounts: [
        { name: 'ok', protocol: 'imap', host: 'imap.a.com', username: 'a@a.com', password: 'p' },
        { name: '坏的', protocol: 'imap', host: '', username: 'b@b.com', password: 'p' },
      ],
    };
    const { status, json } = await call('POST', '/accounts/import', { data: payload });
    assert.equal(status, 400);
    assert.ok(String(json.error).includes('第 2 个'), `报错要定位到条目：${json.error}`);
  });

  await ok('导入：文件里没有授权码的账号会被报告而不是静默丢弃', async () => {
    wipeAccounts();
    const payload = {
      app: 'mail-assistant',
      kind: 'accounts',
      version: 1,
      encrypted: false,
      accounts: [{ name: '无密码', protocol: 'imap', host: 'imap.a.com', username: 'a@a.com', password: '' }],
    };
    const { status, json } = await call('POST', '/accounts/import', { data: payload });
    assert.equal(status, 200);
    assert.equal(json.added.length, 0);
    assert.equal(json.failed.length, 1);
    assert.ok(String(json.failed[0].reason).includes('授权码'));
  });

  await ok('导入：返回值带上落库后的账号列表，界面可直接刷新', async () => {
    const { json } = await call('POST', '/accounts/import', {
      data: {
        app: 'mail-assistant',
        kind: 'accounts',
        version: 1,
        encrypted: false,
        accounts: [{ name: 'X', protocol: 'imap', host: 'imap.x.com', username: 'x@x.com', password: 'p' }],
      },
    });
    assert.ok(Array.isArray(json.accounts));
    assert.ok(json.accounts.length >= 1);
    assert.equal(json.accounts[0].passwordEnc, undefined, '接口不能回传密文');
  });

  console.log(`\n全部通过（${passed} 项）✔`);
  if (process.exitCode) console.log('有失败项 ✘');
  closeDb();
  // 导入会安排后台同步（定时器已 unref，但首个账号是立刻同步的），
  // 这里直接退出，避免测试等待网络超时
  process.exit(process.exitCode ?? 0);
})();
