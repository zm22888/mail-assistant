/**
 * 诊断工具：列出指定账号的 IMAP 文件夹及 flags。
 * 用法：REAL_ACCOUNT_JSON='{"host":"imap.qq.com",...}' node scripts/diag-folders.mjs
 * 未传凭据时自动读取 data/mail.db 里第一个账号（解密密码）。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { ImapFlow } from 'imapflow';

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));

const cfg = process.env.REAL_ACCOUNT_JSON
  ? JSON.parse(process.env.REAL_ACCOUNT_JSON)
  : (() => {
      const Database = require('better-sqlite3');
      const db = new Database(path.join(here, '..', 'data', 'mail.db'), { readonly: true });
      const acc = db.prepare('SELECT * FROM accounts LIMIT 1').get();
      const key = crypto.scryptSync(fs.readFileSync(path.join(here, '..', 'data', 'secret.key'), 'utf8').trim(), 'mail-assistant-v1', 32);
      const buf = Buffer.from(acc.password_enc, 'base64');
      const d = crypto.createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
      d.setAuthTag(buf.subarray(12, 28));
      const pass = Buffer.concat([d.update(buf.subarray(28)), d.final()]).toString('utf8');
      return { host: acc.host, port: acc.port, secure: !!acc.secure, acceptInvalidTls: !!acc.accept_invalid_tls, username: acc.username, password: pass };
    })();

const client = new ImapFlow({
  host: cfg.host,
  port: cfg.port,
  secure: cfg.secure,
  auth: { user: cfg.username, pass: cfg.password },
  logger: false,
  tls: { rejectUnauthorized: !cfg.acceptInvalidTls },
});
await client.connect();
const boxes = await client.list();
for (const b of boxes) {
  console.log(`${b.path}`);
  console.log(`   flags: [${[...(b.flags ?? [])].join(', ')}]  specialUse: ${b.specialUse ?? '-'}`);
}
await client.logout();
