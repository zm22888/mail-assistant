/**
 * 往演示库里灌一批数据，用于界面预览（不连真实邮箱）。
 * 用法：DATA_DIR=... tsx scripts/seed-demo.ts
 */
const path = require('node:path');
const { db } = require('../src/db/index');
const { accounts, folders, messages } = require('../src/db/schema');
const { encryptSecret } = require('../src/crypto');

const now = Date.now();
const D = 86400000;

const ACC1 = 'demo-acc-1';
const ACC2 = 'demo-acc-2';

db.insert(accounts)
  .values([
    {
      id: ACC1,
      name: 'alice@example.com',
      protocol: 'imap',
      host: '127.0.0.1',
      port: 1,
      secure: true,
      acceptInvalidTls: false,
      username: 'alice',
      passwordEnc: encryptSecret('demo'),
      fromAddr: 'alice@example.com',
      smtpHost: '127.0.0.1',
      smtpPort: 465,
      smtpSecure: true,
      status: 'ok',
      createdAt: now - 30 * D,
      lastSyncAt: now - 60000,
    },
    {
      id: ACC2,
      name: 'alice.demo@gmail.com',
      protocol: 'imap',
      host: '127.0.0.1',
      port: 1,
      secure: true,
      acceptInvalidTls: false,
      username: 'alice.demo@gmail.com',
      passwordEnc: encryptSecret('demo'),
      status: 'ok',
      createdAt: now - 20 * D,
      lastSyncAt: now - 120000,
    },
  ])
  .run();

const F = {
  inbox1: 'f-1-inbox',
  work: 'f-1-work',
  sub: 'f-1-sub',
  quote: 'f-1-quote',
  inbox2: 'f-2-inbox',
  travel: 'f-2-travel',
  trash: 'f-1-trash',
  sent: 'f-1-sent',
};

db.insert(folders)
  .values([
    { id: F.inbox1, accountId: ACC1, path: 'INBOX', name: '收件箱', specialUse: '\\Inbox', delimiter: '/', uidValidity: 1, lastUid: 20 },
    { id: F.work, accountId: ACC1, path: '工作', name: '工作', delimiter: '/', uidValidity: 1, lastUid: 9 },
    { id: F.sub, accountId: ACC1, path: '工作/项目A', name: '项目A', delimiter: '/', uidValidity: 1, lastUid: 3 },
    { id: F.quote, accountId: ACC1, path: '报价单', name: '报价单', delimiter: '/', uidValidity: 1, lastUid: 2 },
    { id: F.trash, accountId: ACC1, path: 'Trash', name: '已删除', specialUse: '\\Trash', delimiter: '/', uidValidity: 1, lastUid: 1 },
    { id: F.sent, accountId: ACC1, path: 'Sent', name: '已发送', specialUse: '\\Sent', delimiter: '/', uidValidity: 1, lastUid: 4 },
    { id: F.inbox2, accountId: ACC2, path: 'INBOX', name: '收件箱', specialUse: '\\Inbox', delimiter: '/', uidValidity: 1, lastUid: 12 },
    { id: F.travel, accountId: ACC2, path: '旅行', name: '旅行', delimiter: '/', uidValidity: 1, lastUid: 1 },
  ])
  .run();

const items: Array<[string, string, number, string, string, string, boolean, boolean, number]> = [
  // accountId, folderId, uid, from name, from addr, subject, seen, starred, ageDays
  [ACC1, F.inbox1, 20, '张敏', 'zhangmin@client.com', '合同附件确认：第三版报价已更新', false, true, 0.2],
  [ACC1, F.inbox1, 19, '系统通知', 'noreply@gitlab.internal', '流水线 #4821 构建成功', false, false, 0.5],
  [ACC1, F.inbox1, 18, '李伟', 'liwei@partner.cn', '下周三的评审会改到下午三点', false, false, 1],
  [ACC1, F.inbox1, 17, '财务共享中心', 'finance@example.com', '9 月报销单已审核通过', true, false, 2],
  [ACC1, F.inbox1, 16, 'Apple', 'no_reply@apple.com', '您的订阅即将续期', true, false, 3],
  [ACC1, F.work, 9, '王强', 'wangqiang@internal', '接口联调问题清单（12 条）', false, false, 0.8],
  [ACC1, F.work, 8, '陈静', 'chenjing@internal', '周报模板更新说明', true, true, 4],
  [ACC1, F.sub, 3, '刘洋', 'liuyang@internal', '项目A 里程碑调整申请', false, false, 1.5],
  [ACC1, F.quote, 2, '客户采购部', 'purchase@client.com', '询价：办公设备一批', true, false, 5],
  [ACC2, F.inbox2, 12, 'GitHub', 'noreply@github.com', '[mail-assistant] 新的 issue 被分配给你', false, false, 0.3],
  [ACC2, F.inbox2, 11, 'Google', 'no-reply@accounts.google.com', '安全提醒：新设备登录', true, false, 6],
  [ACC2, F.travel, 1, '携程', 'trip@ctrip.com', '行程单：11 月 28 日 上海-深圳', true, true, 7],
];

for (const [accountId, folderId, uid, fromName, fromAddr, subject, seen, starred, age] of items) {
  db.insert(messages)
    .values({
      id: `${accountId}__${folderId}__${uid}`,
      accountId,
      folderId,
      uid,
      subject,
      fromName,
      fromAddr,
      toAddrs: 'alice@example.com',
      date: now - Math.round(age * D),
      seen,
      starred,
      snippet: '这里是正文摘要，用于验证列表三行排版与未读加粗效果……',
      hasAttachments: uid % 3 === 0,
      size: 24000,
      fetchedAt: null,
    })
    .run();
}

console.log(`已写入 ${items.length} 封演示邮件，${Object.keys(F).length} 个文件夹`);
process.exit(0);
