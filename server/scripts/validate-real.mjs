/**
 * 真实 IMAP 全链路验证：添加账号 → 等待同步 → 验证文件夹/邮件列表/正文懒加载/星标回传/附件下载。
 * 用法：服务运行中，node scripts/validate-real.mjs
 * 凭据通过环境变量 REAL_ACCOUNT_JSON 传入（JSON），避免写死在代码里。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const here = path.dirname(fileURLToPath(import.meta.url));
const tokenFile = path.join(here, '..', 'data', 'token.txt');
const TOKEN = process.env.APP_TOKEN || (fs.existsSync(tokenFile) ? fs.readFileSync(tokenFile, 'utf8').trim() : '');

if (!process.env.REAL_ACCOUNT_JSON) {
  // 未传凭据时允许验证已有账号
  console.log('未传 REAL_ACCOUNT_JSON，将只验证库中已有账号');
}

let failed = 0;
function check(name, cond, extra = '') {
  if (!cond) failed += 1;
  console.log(`${cond ? 'PASS' : 'FAIL'}  ${name}${extra ? `  -> ${extra}` : ''}`);
}

async function req(method, p, body) {
  const res = await fetch(BASE + p, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${TOKEN}` },
    body: body ? JSON.stringify(body) : undefined,
  });
  let json = null;
  try {
    json = await res.json();
  } catch {
    /* 二进制响应 */
  }
  return { status: res.status, json, res };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 1. 已有同名账号则复用，否则添加（API 会先做连接测试，失败不入库）
const listRes = await req('GET', '/api/accounts');
let account = (listRes.json || [])[0];
if (account) {
  check('复用已有账号', true, `${account.name} (${account.id})`);
} else if (process.env.REAL_ACCOUNT_JSON) {
  const ACCOUNT = JSON.parse(process.env.REAL_ACCOUNT_JSON);
  const created = await req('POST', '/api/accounts', ACCOUNT);
  check('添加账号（连接测试通过）', created.status === 201, created.status === 201 ? created.json?.id : created.json?.error || created.status);
  if (created.status !== 201) {
    console.log('\n账号添加失败，中止。');
    process.exit(1);
  }
  account = created.json;
} else {
  console.log('\n库中没有账号且未传 REAL_ACCOUNT_JSON，中止。');
  process.exit(2);
}
const accId = account.id;

// 2. 触发同步并轮询（最长 5 分钟；必须先看到 syncing 才算本次同步，避免读到上次的状态）
console.log('\n触发同步并等待完成...');
await req('POST', `/api/accounts/${accId}/sync`);
const deadline = Date.now() + 5 * 60_000;
let status = null;
let lastErr = null;
let sawSyncing = false;
let dots = 0;
while (Date.now() < deadline) {
  const r = await req('GET', `/api/accounts/${accId}`);
  status = r.json?.status;
  lastErr = r.json?.lastError;
  if (status === 'syncing') sawSyncing = true;
  if (sawSyncing && (status === 'ok' || status === 'error')) break;
  await sleep(3000);
  if (++dots % 5 === 0) process.stdout.write('\n');
  else process.stdout.write('.');
}
console.log('');
check('同步状态为 ok', status === 'ok', lastErr || status);

// 3. 文件夹
const accDetail = await req('GET', `/api/accounts/${accId}`);
const folders = accDetail.json?.folders || [];
check('文件夹已发现（>=1）', folders.length >= 1, folders.map((f) => f.path).join(', ').slice(0, 120));

// 4. 邮件列表
const msgs = await req('GET', `/api/messages?accountId=${accId}&pageSize=5`);
const total = msgs.json?.total ?? 0;
check('邮件总数 > 0', total > 0, `共 ${total} 封`);
for (const m of msgs.json?.items || []) {
  const from = m.fromName || m.fromAddr || '?';
  const d = m.date ? new Date(m.date).toLocaleString('zh-CN') : '?';
  console.log(`   - [${m.seen ? '已读' : '未读'}] ${from}: ${(m.subject || '(无主题)').slice(0, 40)} @ ${d}`);
}

// 5. 最新一封正文懒加载
const first = msgs.json?.items?.[0];
if (first) {
  const detail = await req('GET', `/api/messages/${first.id}`);
  const d = detail.json || {};
  const bodyOk = (d.bodyText && d.bodyText.length > 0) || (d.bodyHtml && d.bodyHtml.length > 0);
  check('正文懒加载成功', detail.status === 200 && !!bodyOk, `text=${d.bodyText?.length ?? 0} 字, html=${d.bodyHtml?.length ?? 0} 字`);
  check('摘要已生成', !!(d.snippet && d.snippet.length > 0), (d.snippet || '').slice(0, 50));

  // 6. 星标回传：加星 → 校验 → 撤销恢复原状
  const star1 = await req('PATCH', `/api/messages/${first.id}`, { starred: true });
  check('星标设置成功', star1.status === 200 && star1.json?.message?.starred === true && !star1.json?.warning);
  const star2 = await req('PATCH', `/api/messages/${first.id}`, { starred: false });
  check('星标撤销成功', star2.status === 200 && star2.json?.message?.starred === false && !star2.json?.warning);

  // 7. 附件链路：在前 20 封里找带附件的邮件
  const more = await req('GET', `/api/messages?accountId=${accId}&pageSize=20`);
  const withAtt = (more.json?.items || []).filter((m) => m.hasAttachments)[0];
  if (withAtt) {
    const attDetail = await req('GET', `/api/messages/${withAtt.id}`);
    const atts = attDetail.json?.attachments || [];
    if (atts.length > 0) {
      const dl = await req('GET', `/api/messages/${withAtt.id}/attachments/${atts[0].id}`);
      const bytes = dl.res ? (await dl.res.arrayBuffer()).byteLength : 0;
      check('附件下载成功', dl.status === 200 && bytes > 0, `${atts[0].filename} (${bytes} 字节)`);
    } else {
      console.log('SKIP  该邮件附件记录为空，跳过附件验证');
    }
  } else {
    console.log('SKIP  前 20 封无附件邮件，跳过附件验证（不影响 M1 结论）');
  }
}

console.log(failed === 0 ? '\n真实邮箱全链路验证全部通过 ✔' : `\n${failed} 项失败 ✘`);
process.exitCode = failed === 0 ? 0 : 1;
