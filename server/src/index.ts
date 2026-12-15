import fs from 'node:fs';
import path from 'node:path';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { eq, sql } from 'drizzle-orm';
import { config } from './config';
import { api, handleGoogleOAuthCallback } from './api/routes';
import { syncManager } from './sync/engine';
import { briefingScheduler } from './briefing/service';
import { closeDb, db } from './db';
import { accounts } from './db/schema';
import { guessSmtp } from './mail/smtp';
import { completeFromAddr } from './mail/compose';
import { maintainSendState, restoreInterruptedSends } from './mail/send-state';

/**
 * M6 迁移：老账号补 SMTP 默认值。
 * 只对内置域名表里有的域名自动填（qq/163/gmail…），自建域名不动——
 * 猜错主机名会让"测试发信"报一个看不懂的错，还不如空着让用户自己填。
 */
function backfillSmtpDefaults(): void {
  const rows = db.select().from(accounts).where(sql`${accounts.smtpHost} IS NULL`).all();
  let filled = 0;
  for (const acc of rows) {
    const guess = guessSmtp(acc.username, acc.host);
    if (!guess.known || !guess.host) continue;
    db.update(accounts)
      .set({ smtpHost: guess.host, smtpPort: guess.port, smtpSecure: guess.secure })
      .where(eq(accounts.id, acc.id))
      .run();
    filled += 1;
  }
  if (filled > 0) console.log(`[migrate] 已为 ${filled} 个账号填入 SMTP 默认参数（可在设置里修改）`);
}

/**
 * 老账号补发件地址：企业邮箱的登录名常是短名，直接当 From 会被服务器拒收
 * （`MAIL FROM:<alice>` → 501 5.1.7 Invalid address）。
 * 空值和「只填了短名」两种都修一遍，老库升级后就能直接发信。
 */
function backfillFromAddr(): void {
  const rows = db.select().from(accounts).all();
  let filled = 0;
  let repaired = 0;
  for (const acc of rows) {
    const current = (acc.fromAddr || '').trim();
    const addr = completeFromAddr(current || acc.username, acc.username, acc.host);
    if (!addr || addr === current) continue;
    db.update(accounts).set({ fromAddr: addr }).where(eq(accounts.id, acc.id)).run();
    if (current) repaired += 1;
    else filled += 1;
  }
  if (filled > 0) console.log(`[migrate] 已为 ${filled} 个账号补上发件地址（可在设置里修改）`);
  if (repaired > 0) console.log(`[migrate] 已把 ${repaired} 个账号的发件地址补成完整地址（原来只填了短名）`);
}

backfillSmtpDefaults();
backfillFromAddr();
restoreInterruptedSends();
function runSendMaintenance(): void {
  try {
    maintainSendState();
  } catch (err) {
    console.warn('[send] 暂存维护失败', err);
  }
}
runSendMaintenance();
const sendMaintenance = setInterval(runSendMaintenance, 60 * 60_000).unref();

const app = new Hono();

// Expo Web 开发时浏览器跨端口访问 API 需要 CORS；生产同源部署无影响
app.use('*', cors());

// 公开端点（无需鉴权；Google OAuth 回调依赖随机 state 绑定有效会话）
app.get('/api/health', (c) => c.json({ ok: true, service: 'mail-assistant', time: Date.now() }));
app.get('/api/oauth/google/callback', handleGoogleOAuthCallback);

app.route('/api', api);

// Web 静态资源（Expo web export 产物，默认 server/web）；目录存在才挂载
if (fs.existsSync(config.webDir)) {
  const rel = './' + path.relative(process.cwd(), config.webDir).replace(/\\/g, '/');
  app.use('*', serveStatic({ root: rel, index: 'index.html' }));
  console.log(`[server] 已挂载 Web 静态资源: ${config.webDir}`);
}

app.notFound((c) => c.json({ error: 'not found' }, 404));
app.onError((err, c) => {
  console.error('[api]', err);
  return c.json({ error: err.message || 'internal error' }, 500);
});

const server = serve({ fetch: app.fetch, port: config.port, hostname: config.host }, (info) => {
  console.log(`[server] 邮件聚合服务已启动: http://${info.address}:${info.port}`);
  console.log(`[server] 数据目录: ${config.dataDir}`);
  if (config.tokenGenerated) {
    console.log(`[server] 已自动生成 API Token，文件: data/token.txt`);
    console.log(`[server] Token: ${config.appToken}`);
  } else {
    console.log('[server] API Token 来自 APP_TOKEN 环境变量');
  }
});

syncManager.start();
briefingScheduler.start();

function shutdown(): void {
  console.log('[server] 正在关闭...');
  clearInterval(sendMaintenance);
  briefingScheduler.stop();
  syncManager.stopAll();
  server.close();
  closeDb();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
