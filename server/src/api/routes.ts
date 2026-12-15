import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { and, desc, eq, inArray, isNotNull, sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { db, sqlite } from '../db';
import { accounts, attachments, drafts, folders, messages, sends } from '../db/schema';
import type { AccountRow, AttachmentRow, DraftRow, MessageRow, SendRow } from '../db/schema';
import { purgeAccountMessages, purgeFolderMessages, purgeMessagesWithFiles } from '../db/purge';
import { config } from '../config';
import { encryptSecret, decryptSecret } from '../crypto';
import { authMiddleware } from '../auth';
import {
  testConnection,
  withClient,
  setImapFlags,
  setImapFlagsMany,
  moveImapMessages,
  createMailbox,
  renameMailbox,
  deleteMailbox,
  folderDelimiter,
} from '../imap/client';
import { testPop3Connection } from '../pop3/client';
import { resolveAccountServerConfig } from '../mail/account';
import {
  ensureOAuthAccessToken,
  exchangeGoogleOAuthCode,
  getGoogleFlowByState,
  isOAuthAuthType,
  markGoogleFlowCompleted,
  OAuthError,
  oauthTokenColumns,
  pollGoogleOAuth,
  pollMicrosoftDeviceCode,
  startGoogleOAuth,
  startMicrosoftDeviceCode,
  type GoogleOAuthSession,
  type GoogleOAuthStartInput,
  type MicrosoftDeviceFlowStartInput,
  type OAuthTokenBundle,
} from '../mail/oauth';
import { normalizeProtocol } from '../mail/types';
import type { MailProtocol, MailServerConfig } from '../mail/types';
import { loadMessageBody } from '../mail/body';
import { buildMatchSnippet, searchCoverage, searchMessages } from '../db/fts';
import { attachmentContentType } from '../mime';
import { syncManager } from '../sync/engine';
import { guessSmtp, normalizeSmtpPort, smtpConfigOf, verifySmtp, describeSmtpError, SmtpOutcomeUnknown } from '../mail/smtp';
import { fixMailHost, normalizeAuthSecret } from '../mail/hostfix';
import { describeConnectError, diagnoseHost } from '../mail/netdiag';
import { composeMail, parseRecipients, guessFromAddr, normalizeFromAddr, completeFromAddr } from '../mail/compose';
import { sanitizeSignature } from '../mail/signature';
import { buildExport, parseExport, transferKey, insertValuesOf } from '../mail/transfer';
import type { TransferAccount } from '../mail/transfer';
import type { MailAttachment } from '../mail/compose';
import { readStagedAttachment, outboxDir, saveSentCopy, submitComposedMail, safeFilename, SendError } from '../mail/send';
import { attachmentUploadIds, draftSend, sendStatus } from '../mail/send-state';
import { beforeDateCursor, decodeDateCursor, encodeDateCursor, FIRST_PAGE } from './pagination';
import { continueSearchPages, startSearchPages } from './search-pages';
import {
  clearAccountNotifyLog,
  getLatestNotifyEvent,
  getNotificationSettings,
  saveNotificationSettings,
  sendTestNotification,
  type NotificationSettings,
} from '../notify/dispatcher';
import {
  deleteBriefing,
  generateBriefing,
  getBriefing,
  getBriefingSettings,
  listBriefings,
  saveBriefingSettings,
  type BriefingSettingsPatch,
  type GenerateBriefingInput,
} from '../briefing/service';
import fsPromises from 'node:fs/promises';

export const api = new Hono();

api.use('*', authMiddleware);

// ---------- 工具 ----------

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

interface AccountInput {
  name?: string;
  protocol?: string;
  host?: string;
  port?: number;
  secure?: boolean;
  acceptInvalidTls?: boolean;
  username?: string;
  password?: string;
  /** 发信（SMTP）。不填则按邮箱域名推断，推断不出就留空，发送时提示去补 */
  smtpHost?: string;
  smtpPort?: number;
  smtpSecure?: boolean;
  smtpUsername?: string;
  fromName?: string;
  /** 发件地址：留空则按「登录名 + 收信域名」推断（企业邮箱登录名常不是邮箱） */
  fromAddr?: string;
  /** 邮件签名（纯文本）。传空串/null 表示清掉这个账号的签名 */
  signature?: string | null;
  /** 手动指定的归档文件夹 ID；传空串/null 恢复自动识别 */
  archiveFolderId?: string | null;
  /** 连接测试时是否顺带验 SMTP（默认验；前端可传 false 只测收信） */
  testSmtp?: boolean;
  /**
   * 中转场景的 TLS 服务器名：host 填中转机地址时，用它指定真实服务商域名
   * （如 imap.gmail.com / smtp.gmail.com）。直连时留空。
   */
  imapServername?: string;
  smtpServername?: string;
}

/** 校验并规范化账号连接参数（默认端口按协议区分：IMAP 993/143，POP3 995/110） */
function resolveAccountConfig(
  body: AccountInput,
): { ok: true; protocol: MailProtocol; cfg: MailServerConfig; corrected: string[] } | { ok: false; error: string } {
  const raw = (body.protocol || 'imap').toLowerCase();
  if (!['imap', 'pop', 'pop3'].includes(raw)) {
    return { ok: false, error: 'protocol 只支持 imap 或 pop3' };
  }
  if (!body.host || !body.username || !body.password) {
    return { ok: false, error: 'host / username / password 为必填' };
  }
  const protocol = normalizeProtocol(raw);
  const secure = body.secure !== undefined ? !!body.secure : true;
  const defaultPort = protocol === 'pop3' ? (secure ? 995 : 110) : secure ? 993 : 143;
  // imap.google.com 一类的手误在落库前纠正，否则只会收到「TLS 握手被断开」这种看不懂的报错
  const fixed = fixMailHost(String(body.host), protocol === 'pop3' ? 'pop3' : 'imap');
  const corrected: string[] = [];
  if (fixed.correctedFrom) corrected.push(`${fixed.correctedFrom} → ${fixed.host}`);
  const password = normalizeAuthSecret(String(body.password), fixed.host);
  return {
    ok: true,
    protocol,
    corrected,
    cfg: {
      host: fixed.host,
      port: Number(body.port) || defaultPort,
      secure,
      acceptInvalidTls: !!body.acceptInvalidTls,
      username: String(body.username).trim(),
      password,
      servername: (body.imapServername || '').trim() || null,
    },
  };
}

/** 不落库的连接测试：IMAP 返回文件夹数，POP3 返回邮件数 */
async function probeAccount(protocol: MailProtocol, cfg: MailServerConfig): Promise<{ folderCount?: number; messageCount?: number }> {
  if (protocol === 'pop3') {
    const stat = await testPop3Connection(cfg);
    return { messageCount: stat.count };
  }
  return { folderCount: await testConnection(cfg) };
}

/** 发信参数：没填就按域名推断；host 推断不出来就留空，等设置里补 */
function resolveSmtpInput(body: AccountInput, username: string, imapHost: string) {
  const guess = guessSmtp(username, imapHost);
  const typed = (body.smtpHost || '').trim() || guess.host || '';
  // 手动填的发信服务器同样纠正 imap.google.com 一类手误
  const fixed = typed ? fixMailHost(typed, 'smtp') : { host: '', correctedFrom: null };
  const host = fixed.host || null;
  const port = Number(body.smtpPort) || guess.port;
  const secure = body.smtpSecure !== undefined ? !!body.smtpSecure : normalizeSmtpPort(port, undefined).secure;
  const smtpUsername = (body.smtpUsername || '').trim();
  return {
    smtpHost: host,
    smtpPort: port,
    smtpSecure: secure,
    smtpUsername: smtpUsername && smtpUsername !== username ? smtpUsername : null,
    fromName: (body.fromName || '').trim() || null,
    // 发件地址：企业邮箱登录名可能不是邮箱，这里按「登录名 + 收信域名」补齐。
    // 用户填的要先洗一遍（全角符号/零宽字符/「名字 <地址>」写法/只填短名都要能救），
    // 脏字节或短名一旦进了信封就是 501 5.1.7，到时候很难看出是这一格的问题。
    fromAddr:
      completeFromAddr(body.fromAddr, username, imapHost) ||
      normalizeFromAddr(guessFromAddr(username, imapHost)) ||
      guessFromAddr(username, imapHost) ||
      null,
    smtpServername: (body.smtpServername || '').trim() || null,
  };
}

function serializeAccount(r: AccountRow) {
  const {
    passwordEnc: _pw,
    oauthClientSecretEnc: _ocs,
    oauthAccessTokenEnc: _oat,
    oauthRefreshTokenEnc: _ort,
    syncFailureCount: _syncFailureCount,
    ...rest
  } = r;
  void _pw;
  void _ocs;
  void _oat;
  void _ort;
  void _syncFailureCount;
  const unread = db
    .select({ n: sql<number>`count(*)` })
    .from(messages)
    .where(and(eq(messages.accountId, r.id), eq(messages.seen, false)))
    .get();
  const fromAddrGuess = guessFromAddr(r.username, r.host);
  return {
    ...rest,
    hasRefreshToken: Boolean(r.oauthRefreshTokenEnc),
    hasOAuthClientSecret: Boolean(r.oauthClientSecretEnc),
    unread: Number(unread?.n ?? 0),
    canSend: !!r.smtpHost,
    // 没配发信时给前端一个「按域名推断」的建议值，用户点开就能直接保存
    smtpGuess: guessSmtp(r.username, r.host),
    // 实际会用作 From 的地址（推断值也算，避免前端显示空）
    fromAddr: r.fromAddr || fromAddrGuess || null,
    fromAddrGuess,
  };
}

function serializeMessage(r: MessageRow) {
  let flags: string[] = [];
  try {
    flags = r.flags ? (JSON.parse(r.flags) as string[]) : [];
  } catch {
    flags = [];
  }
  return { ...r, flags };
}

function serializeAttachment(r: AttachmentRow) {
  return r;
}

// ---------- 账号 ----------

/** 不落库的连接测试：IMAP 返回文件夹数，POP3 返回邮件数 */
api.post('/accounts/test', async (c) => {
  const body = await c.req.json<AccountInput>().catch(() => null);
  if (!body) return c.json({ error: '请求体需要是 JSON' }, 400);
  const resolved = resolveAccountConfig(body);
  if (!resolved.ok) return c.json({ ok: false, error: resolved.error }, 400);
  try {
    const info = await probeAccount(resolved.protocol, resolved.cfg);
    // 收信通了不代表能发信：SMTP 是独立服务，单独验一次并如实回报
    const smtp = resolveSmtpInput(body, resolved.cfg.username, resolved.cfg.host);
    let smtpOk: boolean | null = null;
    let smtpError: string | undefined;
    let smtpSecureUsed = !!smtp.smtpSecure;
    let smtpFellBack = false;
    if (smtp.smtpHost && body.testSmtp !== false) {
      try {
        const tried = await verifySmtp({
          host: smtp.smtpHost,
          port: smtp.smtpPort,
          secure: !!smtp.smtpSecure,
          username: smtp.smtpUsername || resolved.cfg.username,
          password: resolved.cfg.password,
          acceptInvalidTls: resolved.cfg.acceptInvalidTls,
          servername: smtp.smtpServername,
        });
        smtpOk = true;
        smtpSecureUsed = tried.secure;
        smtpFellBack = tried.fellBack;
      } catch (err) {
        smtpOk = false;
        smtpError = describeSmtpError(err, smtp.smtpServername || smtp.smtpHost);
      }
    }
    return c.json({
      ok: true,
      protocol: resolved.protocol,
      host: resolved.cfg.host,
      corrected: resolved.corrected,
      ...info,
      smtp: {
        host: smtp.smtpHost,
        port: smtp.smtpPort,
        secure: smtpSecureUsed,
        ok: smtpOk,
        fellBack: smtpFellBack,
        error: smtpError,
      },
    });
  } catch (err) {
    // 连接失败时补一次 DNS 诊断：fake-ip / 解析失败都会表现成「连不上」，但处理方式不同
    const diag = await diagnoseHost(resolved.cfg.host);
    const base = describeConnectError(err, resolved.cfg.host);
    return c.json({
      ok: false,
      protocol: resolved.protocol,
      host: resolved.cfg.host,
      corrected: resolved.corrected,
      error: diag.note ? `${base} ${diag.note}` : base,
    });
  }
});

/** 添加账号：先测试连接，成功才入库并触发首次同步 */
api.post('/accounts', async (c) => {
  const body = await c.req.json<AccountInput>().catch(() => null);
  if (!body) return c.json({ error: '请求体需要是 JSON' }, 400);
  const resolved = resolveAccountConfig(body);
  if (!resolved.ok) return c.json({ error: resolved.error }, 400);

  // 发件地址必须能补成完整地址，否则一定会卡在 MAIL FROM（501 5.1.7）。
  // 这一步放在连服务器之前，省得用户等完连接测试才看到地址有问题。
  const typedFrom = (body.fromAddr || '').trim();
  if (typedFrom && !completeFromAddr(typedFrom, resolved.cfg.username, resolved.cfg.host)) {
    return c.json(
      {
        error: `发件地址「${typedFrom}」补不成合法地址：请填 name@example.com 这样的完整地址，或只填短名（会按收信域名补齐）`,
      },
      400,
    );
  }

  try {
    await probeAccount(resolved.protocol, resolved.cfg);
  } catch (err) {
    const diag = await diagnoseHost(resolved.cfg.host);
    const base = describeConnectError(err, resolved.cfg.host);
    return c.json({ error: `连接失败: ${diag.note ? `${base} ${diag.note}` : base}` }, 400);
  }

  const id = crypto.randomUUID();
  db.insert(accounts)
    .values({
      id,
      name: (body.name?.trim() || resolved.cfg.username).slice(0, 80),
      protocol: resolved.protocol,
      host: resolved.cfg.host,
      port: resolved.cfg.port,
      secure: resolved.cfg.secure,
      acceptInvalidTls: resolved.cfg.acceptInvalidTls,
      username: resolved.cfg.username,
      passwordEnc: encryptSecret(resolved.cfg.password),
      imapServername: resolved.cfg.servername ?? null,
      signature: sanitizeSignature(body.signature),
      status: 'pending',
      createdAt: Date.now(),
      ...resolveSmtpInput(body, resolved.cfg.username, resolved.cfg.host),
    })
    .run();

  void syncManager.syncAccount(id).catch(() => {}); // 后台首次同步
  const row = db.select().from(accounts).where(eq(accounts.id, id)).get();
  return c.json(serializeAccount(row!), 201);
});

api.get('/accounts', (c) => {
  const rows = db.select().from(accounts).orderBy(desc(accounts.createdAt)).all();
  return c.json(rows.map(serializeAccount));
});

api.get('/sync-status', (c) => {
  const states = db.select({
    id: accounts.id,
    status: accounts.status,
    lastError: accounts.lastError,
    lastSyncAt: accounts.lastSyncAt,
    lastSyncAttemptAt: accounts.lastSyncAttemptAt,
    nextSyncAt: accounts.nextSyncAt,
    syncErrorKind: accounts.syncErrorKind,
  }).from(accounts).all();
  const errors = db.select({ id: folders.id, accountId: folders.accountId, name: folders.name, error: folders.lastError })
    .from(folders).where(isNotNull(folders.lastError)).orderBy(folders.path).all();
  const byAccount = new Map<string, { id: string; name: string; error: string | null }[]>();
  for (const { accountId, ...folder } of errors) {
    const list = byAccount.get(accountId);
    if (list) list.push(folder);
    else byAccount.set(accountId, [folder]);
  }
  return c.json(states.map((state) => ({ ...state, failedFolders: byAccount.get(state.id) ?? [] })));
});

api.get('/accounts/:id', (c) => {
  const row = db.select().from(accounts).where(eq(accounts.id, c.req.param('id'))).get();
  if (!row) return c.json({ error: '账号不存在' }, 404);
  const fsRows = db.select().from(folders).where(eq(folders.accountId, row.id)).orderBy(folders.path).all();
  return c.json({ ...serializeAccount(row), folders: fsRows });
});

/**
 * 导出账号配置（换电脑时搬家）。
 * 授权码是「本机密钥」加密的，密文搬到别的机器解不开，所以这里必须还原成明文；
 * 传了 passphrase 就把整份账号列表用 scrypt + AES-256-GCM 再包一层，文件本身不含口令。
 */
api.post('/accounts/export', async (c) => {
  const body = (await c.req.json().catch(() => ({}))) as { passphrase?: string; ids?: string[] };
  const all = db.select().from(accounts).orderBy(accounts.createdAt).all();
  const ids = Array.isArray(body.ids) && body.ids.length ? new Set(body.ids) : null;
  const rows = ids ? all.filter((r) => ids.has(r.id)) : all;
  if (rows.length === 0) return c.json({ error: '还没有可导出的账号' }, 400);
  try {
    return c.json(buildExport(rows, body.passphrase));
  } catch (err) {
    return c.json({ error: `导出失败：${errMsg(err)}` }, 400);
  }
});

/**
 * 导入账号配置。
 * mode=skip 只补新账号（默认），mode=overwrite 用文件里的配置覆盖同名账号
 * （保留本地 id，所以已经同步下来的邮件不会丢）。
 * 不做连接测试：批量测太慢，而且导入时常在另一台机器/另一个网段；
 * 统一先进库并触发后台同步，连不上会在账号上显示 status=error 与原因。
 */
api.post('/accounts/import', async (c) => {
  const body = (await c.req.json().catch(() => null)) as
    | { data?: unknown; passphrase?: string; mode?: string }
    | null;
  if (!body || body.data === undefined || body.data === null) {
    return c.json({ error: '请求体需要 { data: 导出的内容, passphrase?, mode? }' }, 400);
  }
  let parsed: { accounts: TransferAccount[]; encrypted: boolean };
  try {
    parsed = parseExport(body.data, body.passphrase);
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }

  const mode = body.mode === 'overwrite' ? 'overwrite' : 'skip';
  const byKey = new Map(db.select().from(accounts).all().map((r) => [transferKey(r), r]));
  const seen = new Set<string>();
  const added: string[] = [];
  const updated: string[] = [];
  const skipped: { name: string; reason: string }[] = [];
  const failed: { name: string; reason: string }[] = [];
  const toSync: string[] = [];

  for (const a of parsed.accounts) {
    const key = transferKey(a);
    const isOAuth = isOAuthAuthType(a.authType);
    if (!isOAuth && !a.password) {
      failed.push({ name: a.name, reason: '这份配置里没有授权码，请导入后到设置里补填' });
      continue;
    }
    if (seen.has(key)) {
      failed.push({ name: a.name, reason: '文件里有重复的账号' });
      continue;
    }
    seen.add(key);
    try {
      const hit = byKey.get(key);
      const credFields = isOAuth
        ? {
            passwordEnc: '',
            oauthClientSecretEnc: a.oauthClientSecret ? encryptSecret(a.oauthClientSecret) : null,
            oauthAccessTokenEnc: null,
            oauthRefreshTokenEnc: a.oauthRefreshToken ? encryptSecret(a.oauthRefreshToken) : null,
            oauthExpiresAt: null,
          }
        : { passwordEnc: encryptSecret(a.password) };
      if (hit) {
        if (mode === 'skip') {
          skipped.push({ name: a.name, reason: '本机已有同一账号，已跳过' });
          continue;
        }
        db.update(accounts)
          .set({
            ...insertValuesOf(a),
            ...credFields,
          })
          .where(eq(accounts.id, hit.id))
          .run();
        updated.push(a.name);
        toSync.push(hit.id);
      } else {
        const id = crypto.randomUUID();
        db.insert(accounts)
          .values({
            id,
            ...insertValuesOf(a),
            ...credFields,
            status: 'pending',
            createdAt: Date.now(),
          })
          .run();
        added.push(a.name);
        toSync.push(id);
        byKey.set(key, { id } as AccountRow);
      }
    } catch (err) {
      failed.push({ name: a.name, reason: errMsg(err) });
    }
  }

  // 错峰同步：几十个账号同时连邮箱会被服务商当成异常流量
  toSync.forEach((id, i) => syncManager.retryAfterConfigChange(id, 1200 * i));

  return c.json({
    ok: true,
    mode,
    encrypted: parsed.encrypted,
    total: parsed.accounts.length,
    added,
    updated,
    skipped,
    failed,
    // 和 GET /accounts 保持同一顺序，否则导入后列表会突然倒过来
    accounts: db.select().from(accounts).orderBy(desc(accounts.createdAt)).all().map(serializeAccount),
  });
});

/** 修改账号：名称 / 发件人显示名 / SMTP 参数；密码可选（不传沿用已存的授权码） */
api.patch('/accounts/:id', async (c) => {
  const id = c.req.param('id');
  const row = db.select().from(accounts).where(eq(accounts.id, id)).get();
  if (!row) return c.json({ error: '账号不存在' }, 404);
  const body = await c.req.json<AccountInput>().catch(() => null);
  if (!body) return c.json({ error: '请求体需要是 JSON' }, 400);

  const patch: Record<string, unknown> = {};
  if (body.name !== undefined) patch.name = String(body.name).trim().slice(0, 80) || row.name;
  if (body.fromName !== undefined) patch.fromName = String(body.fromName).trim().slice(0, 80) || null;
  if (body.fromAddr !== undefined) {
    const raw = String(body.fromAddr).trim();
    if (!raw) patch.fromAddr = null;
    else {
      // 先补再判：只填短名（alice）按收信域名补全，「名字 <地址>」/ 全角＠ /
      // 零宽字符都算手误，能救就救，救不回来才报错——别让 501 5.1.7 找上门
      const v = completeFromAddr(raw, row.username, row.host) || normalizeFromAddr(raw);
      if (!v) {
        return c.json(
          {
            error: `发件地址「${raw}」不是合法的邮箱地址：里面可能混了空格、全角符号或不可见字符。请填完整地址，例如 name@example.com（只填短名也可以，程序会按收信域名补齐）`,
          },
          400,
        );
      }
      patch.fromAddr = v;
    }
  }
  if (body.imapServername !== undefined) patch.imapServername = String(body.imapServername).trim() || null;
  if (body.smtpServername !== undefined) patch.smtpServername = String(body.smtpServername).trim() || null;
  // 签名：显式传了就整体替换（空串/null = 清掉），方便前端只发这一个字段
  if (body.signature !== undefined) patch.signature = sanitizeSignature(body.signature);
  if (body.archiveFolderId !== undefined) {
    const fid = body.archiveFolderId ? String(body.archiveFolderId).trim() : '';
    if (!fid) {
      patch.archiveFolderId = null;
    } else {
      const target = db.select().from(folders).where(and(eq(folders.id, fid), eq(folders.accountId, id))).get();
      if (!target) return c.json({ error: '指定的归档文件夹不存在' }, 400);
      patch.archiveFolderId = target.id;
    }
  }
  if (body.password) patch.passwordEnc = encryptSecret(normalizeAuthSecret(String(body.password), row.host));
  if (
    body.smtpHost !== undefined ||
    body.smtpPort !== undefined ||
    body.smtpSecure !== undefined ||
    body.smtpUsername !== undefined
  ) {
    const guess = guessSmtp(row.username, row.host);
    const rawHost = body.smtpHost !== undefined ? String(body.smtpHost).trim() : (row.smtpHost || '');
    const host = rawHost ? fixMailHost(rawHost, 'smtp').host : null;
    const port = body.smtpPort !== undefined ? Number(body.smtpPort) || guess.port : row.smtpPort || guess.port;
    const secure =
      body.smtpSecure !== undefined ? !!body.smtpSecure : (row.smtpSecure ?? normalizeSmtpPort(port, undefined).secure);
    const user = body.smtpUsername !== undefined ? String(body.smtpUsername).trim() || null : row.smtpUsername;
    patch.smtpHost = host;
    patch.smtpPort = port;
    patch.smtpSecure = secure;
    patch.smtpUsername = user;
  }
  if (Object.keys(patch).length > 0) db.update(accounts).set(patch).where(eq(accounts.id, id)).run();
  if (patch.passwordEnc !== undefined || (patch.imapServername !== undefined && patch.imapServername !== row.imapServername)) {
    syncManager.retryAfterConfigChange(id);
  }
  const fresh = db.select().from(accounts).where(eq(accounts.id, id)).get()!;
  return c.json(serializeAccount(fresh));
});

/** 发信连通性测试：可以用未保存的参数试，避免「改坏了参数连累收信」 */
api.post('/accounts/:id/smtp-test', async (c) => {
  const id = c.req.param('id');
  const row = db.select().from(accounts).where(eq(accounts.id, id)).get();
  if (!row) return c.json({ ok: false, error: '账号不存在' }, 404);
  const body = (await c.req.json<AccountInput>().catch(() => ({}))) as AccountInput;
  const guess = guessSmtp(row.username, row.host);
  const typedHost = (body.smtpHost || row.smtpHost || guess.host || '').trim();
  const host = typedHost ? fixMailHost(typedHost, 'smtp').host : '';
  if (!host) return c.json({ ok: false, error: '没有可用的 SMTP 服务器地址' }, 400);
  const port = Number(body.smtpPort) || row.smtpPort || guess.port;
  const secure =
    body.smtpSecure !== undefined ? !!body.smtpSecure : (row.smtpSecure ?? normalizeSmtpPort(port, undefined).secure);
  const username = (body.smtpUsername || row.smtpUsername || row.username).trim();
  const servername = (body.smtpServername !== undefined ? String(body.smtpServername).trim() : row.smtpServername) || null;
  let password = '';
  let accessToken: string | undefined;
  try {
    if (isOAuthAuthType(row.authType)) {
      accessToken = await ensureOAuthAccessToken(row);
    } else {
      password = normalizeAuthSecret(
        body.password ? String(body.password) : decryptSecret(row.passwordEnc),
        servername || host,
      );
    }
  } catch (err) {
    return c.json({ ok: false, host, port, secure, username, error: errMsg(err) });
  }
  try {
    const tried = await verifySmtp({
      host,
      port,
      secure,
      username,
      password,
      accessToken,
      acceptInvalidTls: row.acceptInvalidTls,
      servername,
      requireTls: process.env.SMTP_REQUIRE_TLS === '0' ? false : undefined,
    });
    return c.json({ ok: true, host: tried.host, port: tried.port, secure: tried.secure, fellBack: tried.fellBack, username });
  } catch (err) {
    return c.json({ ok: false, host, port, secure, username, error: describeSmtpError(err, servername || host) });
  }
});

/** 手动触发同步（后台执行，轮询 GET /api/accounts/:id 看 status） */
api.post('/accounts/:id/sync', (c) => {
  const row = db.select().from(accounts).where(eq(accounts.id, c.req.param('id'))).get();
  if (!row) return c.json({ error: '账号不存在' }, 404);
  const started = !syncManager.isSyncing(row.id);
  void syncManager.syncAccount(row.id).catch((err) => console.warn('[sync] 手动触发失败', err));
  return c.json({ ok: true, started });
});

api.delete('/accounts/:id', (c) => {
  const id = c.req.param('id');
  const row = db.select().from(accounts).where(eq(accounts.id, id)).get();
  if (!row) return c.json({ error: '账号不存在' }, 404);
  syncManager.stopOne(id);
  // 邮件 + 附件（记录与磁盘文件）一并清理，再删文件夹与账号
  purgeAccountMessages(id);
  clearAccountNotifyLog(id);
  db.delete(folders).where(eq(folders.accountId, id)).run();
  db.delete(accounts).where(eq(accounts.id, id)).run();
  return c.json({ ok: true });
});

// ---------- 文件夹 ----------

/** 文件夹列表：带上邮件数与未读数，侧边栏画树时直接用，不必再逐个数 */
api.get('/folders', (c) => {
  const accountId = c.req.query('accountId');
  const rows = accountId
    ? db.select().from(folders).where(eq(folders.accountId, accountId)).orderBy(folders.path).all()
    : db.select().from(folders).orderBy(folders.accountId, folders.path).all();
  const counts = db
    .select({
      folderId: messages.folderId,
      total: sql<number>`count(*)`,
      unread: sql<number>`sum(case when ${messages.seen} = 0 then 1 else 0 end)`,
    })
    .from(messages)
    .groupBy(messages.folderId)
    .all();
  const byId = new Map(counts.map((x) => [x.folderId, x]));
  return c.json(
    rows.map((r) => ({
      ...r,
      total: Number(byId.get(r.id)?.total ?? 0),
      unread: Number(byId.get(r.id)?.unread ?? 0),
    })),
  );
});

/** 系统文件夹（INBOX / 已发送 / 垃圾箱…）不允许重命名或删除，否则会把同步逻辑搞乱 */
function systemFolderReason(f: { path: string; specialUse?: string | null }): string | null {
  if (f.path.toUpperCase() === 'INBOX') return '收件箱是系统文件夹，不能重命名或删除';
  if (f.specialUse) return '这是系统文件夹（已发送/草稿/垃圾箱等），不能重命名或删除';
  return null;
}

/** 新建文件夹：可以指定父文件夹，形成子文件夹 */
api.post('/folders', async (c) => {
  const body = await c.req
    .json<{ accountId?: string; name?: string; parentId?: string | null }>()
    .catch(() => null);
  if (!body?.accountId || !String(body.name || '').trim()) {
    return c.json({ error: 'accountId 与 name 为必填' }, 400);
  }
  const acc = db.select().from(accounts).where(eq(accounts.id, body.accountId)).get();
  if (!acc) return c.json({ error: '账号不存在' }, 404);
  if (normalizeProtocol(acc.protocol) !== 'imap') {
    return c.json({ error: 'POP3 协议没有文件夹概念，只有 IMAP 账号支持新建文件夹' }, 400);
  }
  const parent = body.parentId ? db.select().from(folders).where(eq(folders.id, body.parentId)).get() : null;
  if (parent && parent.accountId !== acc.id) return c.json({ error: '父文件夹不属于该账号' }, 400);

  // 名字里不能出现层级分隔符，否则会被服务器当成多级路径
  const name = String(body.name).trim().replace(/[\\/]+/g, ' ').replace(/\s{2,}/g, ' ').slice(0, 80);
  if (!name) return c.json({ error: '文件夹名不能为空' }, 400);

  let fullPath = name;
  try {
    await withClient(await resolveAccountServerConfig(acc), async (client) => {
      const delim = parent?.delimiter || (await folderDelimiter(client));
      fullPath = parent ? `${parent.path}${delim}${name}` : name;
      const dup = db
        .select()
        .from(folders)
        .where(and(eq(folders.accountId, acc.id), eq(folders.path, fullPath)))
        .get();
      if (dup) throw new Error(`文件夹「${name}」已存在`);
      await createMailbox(client, fullPath);
    });
  } catch (err) {
    return c.json({ error: `新建文件夹失败：${describeConnectError(err, acc.host)}` }, 502);
  }

  const existing = db
    .select()
    .from(folders)
    .where(and(eq(folders.accountId, acc.id), eq(folders.path, fullPath)))
    .get();
  if (existing) return c.json(existing, 201);
  const id = crypto.randomUUID();
  db.insert(folders)
    .values({
      id,
      accountId: acc.id,
      path: fullPath,
      name,
      specialUse: null,
      delimiter: parent?.delimiter || null,
      syncedAt: Date.now(),
    })
    .run();
  return c.json(db.select().from(folders).where(eq(folders.id, id)).get()!, 201);
});

/** 重命名文件夹（连同子文件夹一起改名） */
api.patch('/folders/:id', async (c) => {
  const id = c.req.param('id');
  const folder = db.select().from(folders).where(eq(folders.id, id)).get();
  if (!folder) return c.json({ error: '文件夹不存在' }, 404);
  const body = await c.req.json<{ name?: string }>().catch(() => null);
  const name = String(body?.name || '').trim().replace(/[\\/]+/g, ' ');
  if (!name) return c.json({ error: '新名称不能为空' }, 400);
  const blocked = systemFolderReason(folder);
  if (blocked) return c.json({ error: blocked }, 400);
  const acc = db.select().from(accounts).where(eq(accounts.id, folder.accountId)).get();
  if (!acc) return c.json({ error: '账号不存在' }, 404);
  if (normalizeProtocol(acc.protocol) !== 'imap') return c.json({ error: 'POP3 账号不支持文件夹' }, 400);

  // 父级路径 = 去掉最后一段
  const delim = folder.delimiter || '/';
  const cut = folder.path.lastIndexOf(delim);
  const parentPath = cut > 0 ? folder.path.slice(0, cut) : '';
  const newPath = parentPath ? `${parentPath}${delim}${name}` : name;
  if (newPath === folder.path) return c.json({ error: '新名称与原名相同' }, 400);

  try {
    await withClient(await resolveAccountServerConfig(acc), (client) => renameMailbox(client, folder.path, newPath));
  } catch (err) {
    return c.json({ error: `重命名失败：${describeConnectError(err, acc.host)}` }, 502);
  }

  const oldPath = folder.path;
  db.update(folders).set({ path: newPath, name }).where(eq(folders.id, id)).run();
  // 子文件夹的 path 前缀跟着换，否则同步会认为它们已被远端删除
  for (const child of db.select().from(folders).where(eq(folders.accountId, acc.id)).all()) {
    if (child.id === id || !child.path.startsWith(`${oldPath}${delim}`)) continue;
    db.update(folders).set({ path: newPath + child.path.slice(oldPath.length) }).where(eq(folders.id, child.id)).run();
  }
  return c.json(db.select().from(folders).where(eq(folders.id, id)).get()!);
});

/** 删除文件夹（服务器上连带内容一起删，本地缓存与附件同步清理） */
api.delete('/folders/:id', async (c) => {
  const id = c.req.param('id');
  const folder = db.select().from(folders).where(eq(folders.id, id)).get();
  if (!folder) return c.json({ error: '文件夹不存在' }, 404);
  const blocked = systemFolderReason(folder);
  if (blocked) return c.json({ error: blocked }, 400);
  const acc = db.select().from(accounts).where(eq(accounts.id, folder.accountId)).get();
  if (!acc) return c.json({ error: '账号不存在' }, 404);
  if (normalizeProtocol(acc.protocol) !== 'imap') return c.json({ error: 'POP3 账号不支持文件夹' }, 400);

  try {
    await withClient(await resolveAccountServerConfig(acc), (client) => deleteMailbox(client, folder.path));
  } catch (err) {
    return c.json({ error: `删除文件夹失败：${describeConnectError(err, acc.host)}` }, 502);
  }

  const delim = folder.delimiter || '/';
  const doomed = db
    .select()
    .from(folders)
    .where(eq(folders.accountId, acc.id))
    .all()
    .filter((f) => f.id === id || f.path.startsWith(`${folder.path}${delim}`));
  for (const f of doomed) {
    purgeFolderMessages(f.id);
    db.delete(folders).where(eq(folders.id, f.id)).run();
  }
  if (acc.archiveFolderId && doomed.some((f) => f.id === acc.archiveFolderId)) {
    db.update(accounts).set({ archiveFolderId: null }).where(eq(accounts.id, acc.id)).run();
  }
  return c.json({ ok: true, removed: doomed.length });
});

// ---------- 邮件 ----------

/**
 * 邮件列表。
 *
 * view 决定看哪个「视图」，避免已发送/垃圾邮件混进收件箱：
 *   inbox（默认）收件箱类，排除 已发送/草稿/垃圾/已删除
 *   sent          只看已发送
 *   drafts        草稿（直接读 drafts 表，映射成列表项形状，前端复用同一套行组件）
 *   all           全部，不筛文件夹
 */
api.get('/messages', (c) => {
  const q = c.req.query();
  const view = ['inbox', 'sent', 'drafts', 'all'].includes(q.view || '') ? (q.view as string) : 'inbox';
  const pageSize = Math.min(Math.max(Math.trunc(Number(q.pageSize)) || 50, 1), 100);
  const page = Math.max(Math.trunc(Number(q.page)) || 0, 0);
  const cursor = q.cursor && q.cursor !== FIRST_PAGE ? decodeDateCursor(q.cursor) : null;
  if (q.cursor && q.cursor !== FIRST_PAGE && !cursor) return c.json({ error: '分页游标无效，请刷新列表。' }, 400);
  const offset = q.cursor ? 0 : page * pageSize;
  const take = q.cursor ? pageSize + 1 : pageSize;

  if (view === 'drafts') {
    const total = db.select({ n: sql<number>`count(*)` }).from(drafts).get()?.n ?? 0;
    const rows = db.select().from(drafts)
      .where(cursor ? beforeDateCursor(drafts.updatedAt, drafts.id, cursor) : undefined)
      .orderBy(desc(drafts.updatedAt), desc(drafts.id)).limit(take).offset(offset).all();
    const sliced = rows.slice(0, pageSize);
    const accName = new Map(db.select({ id: accounts.id, name: accounts.name }).from(accounts).all().map((a) => [a.id, a.name]));
    const items = sliced.map((d) => {
      let atts: unknown[] = [];
      try {
        atts = d.attachments ? (JSON.parse(d.attachments) as unknown[]) : [];
      } catch {
        atts = [];
      }
      const body = (d.bodyText || '').replace(/\s+/g, ' ').trim();
      return {
        id: `draft:${d.id}`,
        accountId: d.accountId,
        folderId: '',
        uid: 0,
        subject: d.subject,
        fromName: null,
        fromAddr: null,
        toAddrs: d.toAddrs,
        date: d.updatedAt,
        seen: true,
        starred: false,
        snippet: body.slice(0, 160) || null,
        hasAttachments: atts.length > 0,
        draft: true,
        listLabel: d.toAddrs ? `${accName.get(d.accountId) || ''} · 草稿`.trim() : '草稿',
      };
    });
    const last = sliced.at(-1);
    const nextCursor = rows.length > pageSize && last ? encodeDateCursor(last.updatedAt, last.id) : null;
    return c.json({ total, page, pageSize, view, items, ...(q.cursor ? { nextCursor } : {}) });
  }

  const conds = [];
  if (q.accountId) conds.push(eq(messages.accountId, q.accountId));
  if (q.folderId) conds.push(eq(messages.folderId, q.folderId));
  if (view === 'inbox') {
    conds.push(
      sql`${messages.folderId} NOT IN (SELECT id FROM folders WHERE lower(coalesce(special_use,'')) IN ('\\sent','\\drafts','\\trash','\\junk','\\spam','\\archive','\\all'))`,
    );
    conds.push(
      sql`${messages.folderId} NOT IN (SELECT archive_folder_id FROM accounts WHERE archive_folder_id IS NOT NULL)`,
    );
  } else if (view === 'sent') {
    conds.push(sql`${messages.folderId} IN (SELECT id FROM folders WHERE lower(coalesce(special_use,'')) LIKE '%sent%')`);
  }
  if (q.unreadOnly === '1' || q.unreadOnly === 'true') conds.push(eq(messages.seen, false));
  if (q.starred === '1' || q.starred === 'true') conds.push(eq(messages.starred, true));
  const where = conds.length ? and(...conds) : undefined;

  const totalRow = db.select({ n: sql<number>`count(*)` }).from(messages).where(where).get();
  const rows = db
    .select()
    .from(messages)
    .where(and(where, cursor ? beforeDateCursor(messages.date, messages.id, cursor) : undefined))
    .orderBy(desc(messages.date), desc(messages.id))
    .limit(take)
    .offset(offset)
    .all();
  const sliced = rows.slice(0, pageSize);
  const items = sliced.map((r) => ({
    ...serializeMessage(r),
    // 已发送视图里，列表上的「对方」是收件人而不是发件人
    listLabel: view === 'sent' ? (r.toAddrs ? `发给 ${r.toAddrs.split(',')[0].trim()}` : null) : null,
  }));
  const last = sliced.at(-1);
  const nextCursor = rows.length > pageSize && last ? encodeDateCursor(last.date, last.id) : null;
  return c.json({ total: Number(totalRow?.n ?? 0), page, pageSize, view, items, ...(q.cursor ? { nextCursor } : {}) });
});

/** 邮件详情；正文懒加载（首次访问时从 IMAP 拉取并缓存） */
api.get('/messages/:id', async (c) => {
  const id = c.req.param('id');
  const msg = db.select().from(messages).where(eq(messages.id, id)).get();
  if (!msg) return c.json({ error: '邮件不存在' }, 404);

  // 用 fetchedAt 判断是否已加载过：空正文（纯附件/空 body）邮件不会被反复重新拉取
  if (msg.fetchedAt === null) {
    try {
      await loadMessageBody(msg);
    } catch (err) {
      return c.json({ error: `正文拉取失败: ${errMsg(err)}`, message: serializeMessage(msg) }, 502);
    }
  }
  const fresh = db.select().from(messages).where(eq(messages.id, id)).get()!;
  const atts = db.select().from(attachments).where(eq(attachments.messageId, id)).all();
  return c.json({ ...serializeMessage(fresh), attachments: atts.map(serializeAttachment) });
});

/** 更新已读/星标：本地立即生效，IMAP 账号尽力回传服务器 */
api.patch('/messages/:id', async (c) => {
  const id = c.req.param('id');
  const msg = db.select().from(messages).where(eq(messages.id, id)).get();
  if (!msg) return c.json({ error: '邮件不存在' }, 404);
  const body = await c.req.json<{ seen?: boolean; starred?: boolean }>().catch(() => null);
  if (!body || (body.seen === undefined && body.starred === undefined)) {
    return c.json({ error: '需要提供 seen 和/或 starred 布尔值' }, 400);
  }
  const patch: { seen?: boolean; starred?: boolean } = {};
  if (typeof body.seen === 'boolean') patch.seen = body.seen;
  if (typeof body.starred === 'boolean') patch.starred = body.starred;

  db.update(messages).set(patch).where(eq(messages.id, id)).run();

  let warning: string | undefined;
  try {
    const folder = db.select().from(folders).where(eq(folders.id, msg.folderId)).get();
    const acc = db.select().from(accounts).where(eq(accounts.id, msg.accountId)).get();
    if (folder && acc && normalizeProtocol(acc.protocol) === 'imap') {
      await withClient(await resolveAccountServerConfig(acc), (client) => setImapFlags(client, folder.path, msg.uid, patch));
    }
  } catch (err) {
    warning = `本地状态已更新，但同步到服务器失败: ${errMsg(err)}`;
  }
  const fresh = db.select().from(messages).where(eq(messages.id, id)).get()!;
  return c.json({ message: serializeMessage(fresh), ...(warning ? { warning } : {}) });
});

/** 解析账号的归档目标文件夹：优先手动指定，其次 \Archive，再匹配 Archive/归档，Gmail 兜底 \All */
function resolveArchiveFolder(acc: AccountRow, all: { id: string; path: string; name: string; specialUse: string | null }[]) {
  if (acc.archiveFolderId) {
    const manual = all.find((f) => f.id === acc.archiveFolderId);
    if (manual) return manual;
  }
  const byUse = all.find((f) => /(^|\\)archive$/i.test((f.specialUse || '').trim()));
  if (byUse) return byUse;
  const byName = all.find(
    (f) => /(^|[/.])(archive|archived|归档)$/i.test(f.path.trim()) || /^(archive|archived|归档)$/i.test(f.name.trim()),
  );
  if (byName) return byName;
  if (/(^|\.)gmail\.com$/i.test((acc.imapServername || acc.host).trim())) {
    const allMail = all.find((f) => /(^|\\)all$/i.test((f.specialUse || '').trim()));
    if (allMail) return allMail;
  }
  return undefined;
}

/**
 * 批量操作：标记已读/未读、加/取消星标、归档、移到垃圾箱、移动到指定文件夹。
 *
 * 本地先改，再尽力回传服务器：几百封邮件只发一条 STORE/MOVE 命令。
 * POP3 账号只做本地标记（这个助理不动远端邮件），归档/移动/删除直接告知不支持。
 */
api.post('/messages/batch', async (c) => {
  const body = await c.req
    .json<{ ids?: string[]; action?: string; folderId?: string }>()
    .catch(() => null);
  const ids = (body?.ids ?? []).filter((x) => typeof x === 'string' && x);
  const action = String(body?.action || '');
  if (ids.length === 0) return c.json({ error: '需要提供 ids' }, 400);
  if (!['seen', 'unseen', 'star', 'unstar', 'trash', 'archive', 'move'].includes(action)) {
    return c.json({ error: 'action 只支持 seen / unseen / star / unstar / trash / archive / move' }, 400);
  }

  // 草稿不是 messages 表里的行，单独处理（只能删）
  const draftIds = ids.filter((id) => id.startsWith('draft:')).map((id) => id.slice(6));
  const msgIds = ids.filter((id) => !id.startsWith('draft:'));
  let draftsRemoved = 0;
  if (draftIds.length > 0) {
    if (action !== 'trash') return c.json({ error: '草稿只支持删除' }, 400);
    if (draftIds.some((id) => draftSend(id)?.status === 'sending')) return c.json({ error: '有草稿正在发送。' }, 409);
    deleteDraftRows(draftIds);
    draftsRemoved = draftIds.length;
  }

  const rows = msgIds.length > 0 ? db.select().from(messages).where(inArray(messages.id, msgIds)).all() : [];
  if (rows.length === 0) return c.json({ ok: true, updated: 0, moved: 0, drafts: draftsRemoved });

  const accCache = new Map<string, AccountRow | undefined>();
  const accOf = (id: string) => {
    if (!accCache.has(id)) accCache.set(id, db.select().from(accounts).where(eq(accounts.id, id)).get());
    return accCache.get(id);
  };
  const foldersOf = (accId: string) => db.select().from(folders).where(eq(folders.accountId, accId)).all();
  const folderOf = (id: string) => db.select().from(folders).where(eq(folders.id, id)).get();

  // ---------- 已读 / 星标：本地批量置位 + 一条 STORE ----------
  if (action === 'seen' || action === 'unseen' || action === 'star' || action === 'unstar') {
    const patch: { seen?: boolean; starred?: boolean } =
      action === 'seen' ? { seen: true } : action === 'unseen' ? { seen: false } : action === 'star' ? { starred: true } : { starred: false };
    db.update(messages)
      .set(patch)
      .where(inArray(messages.id, rows.map((r) => r.id)))
      .run();

    const groups = new Map<string, { accId: string; folderId: string; uids: number[] }>();
    for (const r of rows) {
      const key = `${r.accountId}|${r.folderId}`;
      const g = groups.get(key) ?? { accId: r.accountId, folderId: r.folderId, uids: [] };
      g.uids.push(r.uid);
      groups.set(key, g);
    }
    let synced = 0;
    const failed: string[] = [];
    for (const g of groups.values()) {
      const acc = accOf(g.accId);
      const folder = folderOf(g.folderId);
      if (!acc || !folder || normalizeProtocol(acc.protocol) !== 'imap') continue;
      try {
        await withClient(await resolveAccountServerConfig(acc), (client) => setImapFlagsMany(client, folder.path, g.uids, patch));
        synced += g.uids.length;
      } catch (err) {
        failed.push(`${folder.name}：${errMsg(err)}`);
      }
    }
    return c.json({
      ok: true,
      updated: rows.length,
      synced,
      moved: 0,
      drafts: draftsRemoved,
      warning: failed.length > 0 ? `本地已更新，但回传服务器失败（${failed.join('；')}）` : undefined,
    });
  }

  // ---------- 删除 / 归档 / 移动：目标是垃圾箱、归档或指定文件夹 ----------
  const byAccount = new Map<string, MessageRow[]>();
  for (const r of rows) {
    const list = byAccount.get(r.accountId) ?? [];
    list.push(r);
    byAccount.set(r.accountId, list);
  }

  let moved = 0;
  const failures: string[] = [];
  for (const [accId, list] of byAccount) {
    const acc = accOf(accId);
    if (!acc) continue;
    if (normalizeProtocol(acc.protocol) !== 'imap') {
      failures.push(`${acc.name} 是 POP3 账号，不支持归档、移动或删除服务器邮件`);
      continue;
    }
    const all = foldersOf(accId);
    const target =
      action === 'move'
        ? all.find((f) => f.id === body?.folderId)
        : action === 'archive'
          ? resolveArchiveFolder(acc, all)
          : all.find((f) => /(^|\\)trash$/i.test((f.specialUse || '').trim())) || all.find((f) => /trash|已删除|垃圾/i.test(f.path));
    if (!target) {
      failures.push(
        action === 'move'
          ? `${acc.name} 没有找到目标文件夹`
          : action === 'archive'
            ? `${acc.name} 没有找到归档文件夹，请在「设置 → 邮箱账号」指定归档目录或先新建「归档」文件夹`
            : `${acc.name} 没有垃圾箱文件夹，无法删除`,
      );
      continue;
    }
    // 已经在目标文件夹里的邮件不用动
    const pending = list.filter((r) => r.folderId !== target.id);
    const byFolder = new Map<string, number[]>();
    for (const r of pending) {
      const u = byFolder.get(r.folderId) ?? [];
      u.push(r.uid);
      byFolder.set(r.folderId, u);
    }
    try {
      await withClient(await resolveAccountServerConfig(acc), async (client) => {
        for (const [folderId, uids] of byFolder) {
          const folder = folderOf(folderId);
          if (!folder) continue;
          await moveImapMessages(client, folder.path, uids, target.path);
        }
      });
      // 移动后本地行作废（目标文件夹里是新的 UID，等同步重新落库），避免出现指向旧文件夹的幽灵行
      purgeMessagesWithFiles(pending.map((r) => r.id));
      moved += pending.length;
      void syncManager.syncAccount(accId).catch(() => {});
    } catch (err) {
      failures.push(`${acc.name}：${describeConnectError(err, acc.host)}`);
    }
  }

  return c.json({
    ok: failures.length === 0,
    updated: 0,
    synced: 0,
    moved,
    drafts: draftsRemoved,
    warning: failures.length > 0 ? failures.join('；') : undefined,
  });
});

/** 删单封（阅读页用）：等价于批量「移到垃圾箱」 */
api.delete('/messages/:id', async (c) => {
  const id = c.req.param('id');
  const msg = db.select().from(messages).where(eq(messages.id, id)).get();
  if (!msg) return c.json({ error: '邮件不存在' }, 404);
  const acc = db.select().from(accounts).where(eq(accounts.id, msg.accountId)).get();
  if (!acc) return c.json({ error: '账号不存在' }, 404);
  if (normalizeProtocol(acc.protocol) !== 'imap') {
    return c.json({ error: 'POP3 账号不支持删除服务器邮件，可在邮箱官网操作' }, 400);
  }
  const all = db.select().from(folders).where(eq(folders.accountId, acc.id)).all();
  const folder = all.find((f) => f.id === msg.folderId);
  const trash = all.find((f) => /(^|\\)trash$/i.test((f.specialUse || '').trim())) || all.find((f) => /trash|已删除|垃圾/i.test(f.path));
  if (!trash) return c.json({ error: '该账号没有垃圾箱文件夹，无法删除' }, 400);
  if (!folder) return c.json({ error: '邮件所属文件夹不存在' }, 404);
  if (folder.id === trash.id) return c.json({ ok: true, already: true });
  try {
    await withClient(await resolveAccountServerConfig(acc), (client) => moveImapMessages(client, folder.path, [msg.uid], trash.path));
  } catch (err) {
    return c.json({ error: `删除失败：${describeConnectError(err, acc.host)}` }, 502);
  }
  purgeMessagesWithFiles([msg.id]);
  void syncManager.syncAccount(acc.id).catch(() => {});
  return c.json({ ok: true, movedToTrash: trash.name });
});

/** 附件下载 */
api.get('/messages/:id/attachments/:attId', (c) => {
  const id = c.req.param('id');
  const attId = c.req.param('attId');
  const att = db
    .select()
    .from(attachments)
    .where(and(eq(attachments.id, attId), eq(attachments.messageId, id)))
    .get();
  if (!att) return c.json({ error: '附件不存在' }, 404);
  const root = path.resolve(config.attachmentDir);
  const resolved = path.resolve(root, ...att.path.split('/'));
  // 严格限制在附件目录内（root + 分隔符，避免 ../ 与同前缀目录绕过）
  if (!resolved.startsWith(root + path.sep)) {
    return c.json({ error: '非法路径' }, 400);
  }
  if (!fs.existsSync(resolved)) return c.json({ error: '附件文件丢失' }, 404);
  const data = fs.readFileSync(resolved);
  const ab = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
  c.header('Content-Type', attachmentContentType(att.filename, att.contentType));
  c.header('Content-Disposition', `attachment; filename*=UTF-8''${encodeURIComponent(att.filename || 'attachment')}`);
  // 附件内容不可信：禁止浏览器按内容嗅探类型（配合上面的类型纠正防存储型 XSS）
  c.header('X-Content-Type-Options', 'nosniff');
  return c.body(ab);
});

// ---------- 搜索 ----------

/**
 * 全文搜索（M4）。
 *
 * 走 FTS5 trigram 索引 + bm25 相关度排序；查询里少于 3 个字符的词（如中文两字词）
 * 在索引中没有对应 token，自动改用 LIKE 作为附加过滤条件。
 */
api.get('/search', (c) => {
  const q = (c.req.query('q') || '').trim();
  const page = Math.max(Math.trunc(Number(c.req.query('page'))) || 0, 0);
  const pageSize = Math.min(Math.max(Math.trunc(Number(c.req.query('pageSize'))) || 30, 1), 100);
  if (!q) return c.json({ q, total: 0, page, pageSize, mode: 'like', items: [] as unknown[] });

  const scope = {
    accountId: c.req.query('accountId') || undefined,
    folderId: c.req.query('folderId') || undefined,
    unreadOnly: ['1', 'true'].includes(c.req.query('unreadOnly') || ''),
    starred: ['1', 'true'].includes(c.req.query('starred') || ''),
    sentOnly: c.req.query('view') === 'sent',
  };
  const cursor = c.req.query('cursor');
  const signature = JSON.stringify({ q, pageSize, ...scope });
  const result = cursor && cursor !== FIRST_PAGE
    ? continueSearchPages(signature, cursor, pageSize)
    : cursor
      ? startSearchPages(signature, searchMessages(sqlite, { ...scope, q, snapshot: true }), pageSize)
      : searchMessages(sqlite, { ...scope, q, page, pageSize });
  if (!result) return c.json({ error: '搜索分页已过期，请刷新结果后继续。' }, 409);

  const rows = result.ids.length ? db.select().from(messages).where(inArray(messages.id, result.ids)).all() : [];
  const byId = new Map(rows.map((r) => [r.id, r]));
  // 数据库返回的顺序不保证与相关度一致，按 ids 顺序重排
  const items = result.ids.flatMap((id) => {
    const row = byId.get(id);
    return row ? [{ ...serializeMessage(row), match: buildMatchSnippet(row, result.terms) }] : [];
  });
  return c.json({
    q, total: result.total, page, pageSize, mode: result.mode, items,
    ...('nextCursor' in result ? { nextCursor: result.nextCursor } : {}),
    ...(cursor === FIRST_PAGE ? { coverage: searchCoverage(sqlite, scope) } : {}),
  });
});

// ---------- 发信（M6） ----------

/** 单封邮件附件总量上限：base64 膨胀 33%，20MB 原文大致对应 27MB 传输体积 */
const MAX_ATTACH_BYTES = 20 * 1024 * 1024;
const MAX_SINGLE_ATTACH = 25 * 1024 * 1024;

interface AttachmentRef {
  uploadId?: string;
  storedName?: string;
  filename?: string;
  contentType?: string;
  size?: number;
}

/** 已暂存的附件读回内存（发送时用）；顺带卡总量，避免一次把服务器打满 */
async function loadAttachments(input: unknown): Promise<MailAttachment[]> {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new SendError('attachments 需要是数组');
  const out: MailAttachment[] = [];
  let total = 0;
  for (const raw of input) {
    const ref = raw as AttachmentRef;
    const uploadId = String(ref.uploadId || '').trim();
    const storedName = String(ref.storedName || '').trim();
    if (!uploadId || !storedName) throw new SendError('附件参数不完整，请重新添加附件');
    const { buf } = readStagedAttachment(uploadId, storedName);
    total += buf.length;
    if (total > MAX_ATTACH_BYTES) throw new SendError('附件总大小超过 20MB，请改用网盘链接或分开发送');
    out.push({
      filename: safeFilename(String(ref.filename || storedName)),
      contentType: ref.contentType ? String(ref.contentType) : null,
      content: buf,
    });
  }
  return out;
}

function parseDraftAttachments(raw: string | null | undefined): AttachmentRef[] {
  if (!raw) return [];
  try {
    const v = JSON.parse(raw) as unknown;
    return Array.isArray(v) ? (v as AttachmentRef[]) : [];
  } catch {
    return [];
  }
}

api.get('/messages/send/:clientKey', (c) => {
  const row = db.select().from(sends).where(eq(sends.id, c.req.param('clientKey'))).get();
  return c.json({ attempt: row ? sendStatus(row, true) : null });
});

api.get('/send-attempts', (c) => {
  const rows = db.select().from(sends).orderBy(desc(sends.createdAt)).limit(50).all();
  return c.json({ items: rows.map((row) => sendStatus(row)) });
});

/**
 * 发信。clientKey 由客户端生成并复用：网络超时重试时同一个 key 不会重复投递。
 */
api.post('/messages/send', async (c) => {
  const body = await c.req
    .json<{
      accountId?: string;
      clientKey?: string;
      draftId?: string;
      draftUpdatedAt?: number;
      to?: unknown;
      cc?: unknown;
      bcc?: unknown;
      subject?: string;
      text?: string;
      html?: string;
      inReplyTo?: string;
      references?: string[];
      attachments?: unknown;
    }>()
    .catch(() => null);
  if (!body) return c.json({ error: '请求体需要是 JSON' }, 400);

  const acc = db.select().from(accounts).where(eq(accounts.id, String(body.accountId || ''))).get();
  if (!acc) return c.json({ error: '账号不存在' }, 404);

  const clientKey = String(body.clientKey || '').trim() || crypto.randomUUID();
  const draftId = body.draftId ? String(body.draftId) : null;
  const sendRecord = db.select().from(sends).where(eq(sends.id, clientKey));
  function replaySend(existing: SendRow) {
    const attempt = sendStatus(existing, true);
    if (existing.status === 'sent') return c.json({ ...attempt, ok: true, duplicate: true });
    const error = existing.status === 'sending' ? '这封信正在发送中，请稍候' :
      existing.status === 'unknown' ? existing.error : `上次发送失败：${existing.error || '未知原因'}。请点发送重新投递`;
    return c.json({ ...attempt, error }, 409);
  }

  // 已完成的发送可能已清理附件，重试时先读取发送记录。
  const readExisting = () => sendRecord.get() ?? (draftId ? draftSend(draftId) : undefined);
  const existing = sendRecord.get();
  if (existing) return replaySend(existing);

  let to;
  let cc;
  let bcc;
  try {
    to = parseRecipients(body.to, '收件人');
    cc = parseRecipients(body.cc, '抄送');
    bcc = parseRecipients(body.bcc, '密送');
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }

  const draftAttempt = draftId ? draftSend(draftId) : undefined;
  if (draftAttempt) return replaySend(draftAttempt);

  let atts: MailAttachment[];
  try {
    atts = await loadAttachments(body.attachments);
  } catch (err) {
    const prior = readExisting();
    if (prior) return replaySend(prior);
    return c.json({ error: errMsg(err) }, 400);
  }

  const uploadIds = attachmentUploadIds(Array.isArray(body.attachments) ? body.attachments : []);
  // 同一个草稿在其他窗口打开时可能生成另一个 clientKey。两种重复请求都在事务内处理。
  const claim = sqlite.transaction(() => {
    const previous = readExisting();
    if (previous) return { previous };
    if (draftId) {
      const draft = db.select().from(drafts).where(eq(drafts.id, draftId)).get();
      if (!draft || draft.accountId !== acc.id ||
        (body.draftUpdatedAt !== undefined && draft.updatedAt !== body.draftUpdatedAt)) {
        return { staleDraft: true };
      }
    }
    db.insert(sends).values({
      id: clientKey, accountId: acc.id, draftId, subject: body.subject || '',
      uploadIds: JSON.stringify(uploadIds), createdAt: Date.now(),
    }).run();
    return {};
  }).immediate();
  if (claim.previous) return replaySend(claim.previous);
  if (claim.staleDraft) return c.json({ error: '草稿已在其他窗口更改或删除，请重新打开草稿后再发送。' }, 409);

  let mail;
  try {
    mail = await composeMail({
      fromName: acc.fromName || acc.name,
      // 登录名不一定就是邮箱地址（企业邮箱常是短名），优先用存下来的发件地址；
      // 老数据里可能存的是短名，这里再补一次域名，别让它带着 501 出去
      fromAddr: completeFromAddr(acc.fromAddr, acc.username, acc.host) || guessFromAddr(acc.username, acc.host),
      to,
      cc,
      bcc,
      subject: body.subject || '',
      text: body.text || '',
      html: body.html || null,
      inReplyTo: body.inReplyTo || null,
      references: Array.isArray(body.references) ? body.references.filter((v) => typeof v === 'string') : [],
      attachments: atts,
    });
    db.update(sends).set({ messageId: mail.messageId }).where(eq(sends.id, clientKey)).run();
    await submitComposedMail(acc, mail);
  } catch (err) {
    const status = err instanceof SmtpOutcomeUnknown ? 'unknown' : 'failed';
    const error = errMsg(err);
    db.update(sends).set({ status, error, finishedAt: Date.now() }).where(eq(sends.id, clientKey)).run();
    return c.json({ clientKey, status, error }, status === 'unknown' ? 409 : 400);
  }

  // SMTP 已确认接收。之后的任何本地或 IMAP 错误都不能把结果改成发送失败。
  const pendingCopy = { stored: false, warning: '邮件服务器已接收，已发送副本尚未确认。' };
  db.update(sends).set({ status: 'sent', finishedAt: Date.now(), cleanupPending: true, copy: JSON.stringify(pendingCopy) })
    .where(eq(sends.id, clientKey)).run();
  let copy;
  try {
    copy = await saveSentCopy(acc, mail);
  } catch (err) {
    console.warn('[send] 邮件已投递，保存副本失败', err);
    copy = { stored: false, warning: '邮件服务器已接收，但保存「已发送」副本失败。' };
  }
  db.update(sends).set({ copy: JSON.stringify(copy) }).where(eq(sends.id, clientKey)).run();
  const attempt = sendStatus(sendRecord.get()!, true);
  return c.json({ ...attempt, ok: true, messageId: mail.messageId, size: mail.raw.length });
});

/** 附件上传：multipart 落 `data/outbox/<uploadId>/`，返回引用信息 */
api.post('/uploads', async (c) => {
  const form = await c.req.parseBody().catch(() => null);
  if (!form) return c.json({ error: '需要 multipart/form-data' }, 400);
  const file = form['file'];
  if (!(file instanceof File)) return c.json({ error: '缺少 file 字段' }, 400);
  if (file.size === 0) return c.json({ error: '文件是空的' }, 400);
  if (file.size > MAX_SINGLE_ATTACH) return c.json({ error: '单个附件不能超过 25MB' }, 413);

  const uploadId = crypto.randomUUID();
  const storedName = safeFilename(file.name || 'attachment');
  const dir = outboxDir(uploadId);
  await fsPromises.mkdir(dir, { recursive: true });
  await fsPromises.writeFile(path.join(dir, storedName), Buffer.from(await file.arrayBuffer()));
  return c.json({ uploadId, storedName, filename: file.name, contentType: file.type || 'application/octet-stream', size: file.size });
});

// ---------- 草稿 ----------

function serializeDraft(r: DraftRow) {
  return {
    id: r.id,
    accountId: r.accountId,
    to: r.toAddrs || '',
    cc: r.ccAddrs || '',
    bcc: r.bccAddrs || '',
    subject: r.subject || '',
    text: r.bodyText || '',
    html: r.bodyHtml || '',
    inReplyTo: r.inReplyTo,
    references: r.refs ? (JSON.parse(r.refs) as string[]) : [],
    attachments: parseDraftAttachments(r.attachments),
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function deleteDraftRows(ids: string[]): void {
  sqlite.transaction(() => {
    db.delete(drafts).where(inArray(drafts.id, ids)).run();
    db.update(sends).set({ uploadIds: null })
      .where(and(inArray(sends.draftId, ids), eq(sends.status, 'unknown'))).run();
  })();
}

api.get('/drafts', (c) => {
  const rows = db.select().from(drafts).orderBy(desc(drafts.updatedAt)).all();
  return c.json(rows.map(serializeDraft));
});

api.get('/drafts/:id', (c) => {
  const row = db.select().from(drafts).where(eq(drafts.id, c.req.param('id'))).get();
  if (!row) return c.json({ error: '草稿不存在' }, 404);
  const attempt = draftSend(row.id, true);
  return c.json({ ...serializeDraft(row), sendAttempt: attempt ? sendStatus(attempt) : undefined });
});

/** 新建/覆盖草稿：带 id 就更新，不带就新建（写作器自动保存走这里） */
api.post('/drafts', async (c) => {
  const body = await c.req
    .json<{
      id?: string;
      accountId?: string;
      to?: string;
      cc?: string;
      bcc?: string;
      subject?: string;
      text?: string;
      html?: string;
      inReplyTo?: string;
      references?: string[];
      attachments?: AttachmentRef[];
    }>()
    .catch(() => null);
  if (!body) return c.json({ error: '请求体需要是 JSON' }, 400);
  const accountId = String(body.accountId || '');
  if (!db.select().from(accounts).where(eq(accounts.id, accountId)).get()) {
    return c.json({ error: '账号不存在' }, 404);
  }
  const now = Date.now();
  const values = {
    accountId,
    toAddrs: body.to || '',
    ccAddrs: body.cc || '',
    bccAddrs: body.bcc || '',
    subject: body.subject || '',
    bodyText: body.text || '',
    bodyHtml: body.html || '',
    inReplyTo: body.inReplyTo || null,
    refs: JSON.stringify(body.references ?? []),
    attachments: JSON.stringify(Array.isArray(body.attachments) ? body.attachments : []),
    updatedAt: now,
  };
  const existingId = body.id ? String(body.id) : '';
  if (existingId) {
    if (draftSend(existingId)) return c.json({ error: '这封草稿已有发送记录，无法继续修改。' }, 409);
    const row = db.select().from(drafts).where(eq(drafts.id, existingId)).get();
    if (row) {
      db.update(drafts).set(values).where(eq(drafts.id, existingId)).run();
      return c.json(serializeDraft(db.select().from(drafts).where(eq(drafts.id, existingId)).get()!));
    }
  }
  const id = existingId || crypto.randomUUID();
  db.insert(drafts)
    .values({ id, createdAt: now, ...values })
    .run();
  return c.json(serializeDraft(db.select().from(drafts).where(eq(drafts.id, id)).get()!), 201);
});

api.delete('/drafts/:id', (c) => {
  const id = c.req.param('id');
  if (!db.select().from(drafts).where(eq(drafts.id, id)).get()) return c.json({ error: '草稿不存在' }, 404);
  if (draftSend(id)?.status === 'sending') return c.json({ error: '这封草稿正在发送。' }, 409);
  deleteDraftRows([id]);
  return c.json({ ok: true });
});

// ---------- 联系人（收件人补全） ----------

/** 从历史邮件里聚合常用地址；单用户规模下直接内存排序足够 */
api.get('/contacts', (c) => {
  const q = (c.req.query('q') || '').trim().toLowerCase();
  const rows = db
    .select({
      address: messages.fromAddr,
      name: messages.fromName,
      n: sql<number>`count(*)`,
    })
    .from(messages)
    .where(sql`${messages.fromAddr} IS NOT NULL AND ${messages.fromAddr} <> ''`)
    .groupBy(messages.fromAddr)
    .orderBy(sql`count(*) DESC`)
    .limit(500)
    .all();

  const items = rows
    .map((r) => ({ name: r.name || null, address: String(r.address || ''), count: Number(r.n ?? 0) }))
    .filter((r) => r.address)
    .filter((r) => !q || r.address.toLowerCase().includes(q) || (r.name || '').toLowerCase().includes(q))
    .slice(0, 30);
  return c.json({ items });
});

// ---------- Outlook OAuth2 设备码登录 ----------

api.post('/oauth/microsoft/start', async (c) => {
  const body = await c.req.json<Partial<MicrosoftDeviceFlowStartInput>>().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: '请求体需要是 JSON' }, 400);
  let input: MicrosoftDeviceFlowStartInput;
  if (body.accountId) {
    const existing = db.select().from(accounts).where(eq(accounts.id, body.accountId)).get();
    if (!existing) return c.json({ error: '账号不存在' }, 404);
    input = {
      accountId: existing.id,
      clientId: body.clientId || existing.oauthClientId || '',
      tenant: body.tenant || existing.oauthTenant || undefined,
      username: body.username || existing.username,
      name: body.name || existing.name,
      fromName: body.fromName ?? existing.fromName ?? undefined,
      imapServername: body.imapServername ?? existing.imapServername ?? undefined,
      smtpServername: body.smtpServername ?? existing.smtpServername ?? undefined,
      host: body.host || existing.host,
      port: body.port || existing.port,
      secure: body.secure !== undefined ? body.secure : existing.secure,
      acceptInvalidTls: body.acceptInvalidTls !== undefined ? body.acceptInvalidTls : existing.acceptInvalidTls,
      smtpHost: body.smtpHost || existing.smtpHost || undefined,
      smtpPort: body.smtpPort || existing.smtpPort || undefined,
      smtpSecure: body.smtpSecure !== undefined ? body.smtpSecure : existing.smtpSecure ?? undefined,
    };
  } else {
    input = {
      clientId: String(body.clientId || ''),
      tenant: body.tenant,
      username: String(body.username || ''),
      name: body.name,
      fromName: body.fromName,
      imapServername: body.imapServername,
      smtpServername: body.smtpServername,
      host: body.host,
      port: body.port,
      secure: body.secure,
      acceptInvalidTls: body.acceptInvalidTls,
      smtpHost: body.smtpHost,
      smtpPort: body.smtpPort,
      smtpSecure: body.smtpSecure,
    };
  }
  try {
    return c.json(await startMicrosoftDeviceCode(input));
  } catch (err) {
    const status = err instanceof OAuthError && err.kind === 'network' ? 502 : 400;
    return c.json({ error: errMsg(err) }, status);
  }
});

api.get('/oauth/microsoft/poll/:flowId', async (c) => {
  const flowId = c.req.param('flowId');
  try {
    const result = await pollMicrosoftDeviceCode(flowId);
    if (result.status !== 'authorized') return c.json(result);

    const { session, tokens } = result;
    const tokenCols = oauthTokenColumns(tokens);

    // 重新授权已有账号
    if (session.accountId) {
      const existing = db.select().from(accounts).where(eq(accounts.id, session.accountId)).get();
      if (!existing) return c.json({ status: 'failed', error: '目标账号已被删除' }, 404);
      db.update(accounts)
        .set({
          authType: 'oauth_microsoft',
          oauthClientId: session.clientId,
          oauthTenant: session.tenant,
          ...oauthTokenColumns(tokens, existing.oauthRefreshTokenEnc),
          lastError: null,
          syncErrorKind: null,
          syncFailureCount: 0,
        })
        .where(eq(accounts.id, existing.id))
        .run();
      syncManager.retryAfterConfigChange(existing.id);
      const fresh = db.select().from(accounts).where(eq(accounts.id, existing.id)).get()!;
      return c.json({ status: 'authorized', account: serializeAccount(fresh) });
    }

    // 新增账号：先用拿到的 accessToken 测一次 IMAP 连接，避免填错邮箱地址
    try {
      await testConnection({
        host: session.host,
        port: session.port,
        secure: session.secure,
        acceptInvalidTls: session.acceptInvalidTls,
        username: session.username,
        password: '',
        authType: 'oauth2',
        accessToken: tokens.accessToken,
        servername: session.imapServername,
      });
    } catch (err) {
      return c.json(
        { status: 'failed', error: `授权已通过，但 IMAP 连接测试失败（请核对邮箱地址是否与登录的微软账号一致）：${describeConnectError(err, session.host)}` },
        400,
      );
    }

    const id = crypto.randomUUID();
    db.insert(accounts)
      .values({
        id,
        name: session.name,
        protocol: 'imap',
        host: session.host,
        port: session.port,
        secure: session.secure,
        acceptInvalidTls: session.acceptInvalidTls,
        username: session.username,
        passwordEnc: '',
        authType: 'oauth_microsoft',
        oauthClientId: session.clientId,
        oauthTenant: session.tenant,
        ...tokenCols,
        smtpHost: session.smtpHost,
        smtpPort: session.smtpPort,
        smtpSecure: session.smtpSecure,
        smtpUsername: null,
        fromName: session.fromName,
        fromAddr: session.username,
        imapServername: session.imapServername,
        smtpServername: session.smtpServername,
        status: 'pending',
        createdAt: Date.now(),
      })
      .run();

    void syncManager.syncAccount(id).catch((err) => console.warn('[sync] OAuth 首次同步失败', err));
    const created = db.select().from(accounts).where(eq(accounts.id, id)).get()!;
    return c.json({ status: 'authorized', account: serializeAccount(created) }, 201);
  } catch (err) {
    return c.json({ status: 'failed', error: errMsg(err) }, 502);
  }
});

// ---------- Gmail / Google OAuth2（Authorization Code + PKCE） ----------

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderOAuthCallbackHtml(ok: boolean, title: string, detail: string): string {
  const color = ok ? '#2E7D5B' : '#C0392B';
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;background:#F4F3EF;color:#191A1D;font-family:-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC",sans-serif;padding:20px}.card{max-width:440px;width:100%;background:#fff;border:1px solid #E7E4DE;border-radius:14px;padding:24px;box-shadow:0 6px 20px rgba(0,0,0,.06)}h1{margin:0 0 10px;font-size:18px;color:${color}}p{margin:0;font-size:14px;line-height:1.6;color:#3F444C}</style></head><body><div class="card"><h1>${escapeHtml(title)}</h1><p>${escapeHtml(detail)}</p></div></body></html>`;
}

async function persistGoogleOAuthAccount(
  session: GoogleOAuthSession,
  tokens: OAuthTokenBundle,
): Promise<{ status: number; account: ReturnType<typeof serializeAccount> }> {
  const secretEnc = session.clientSecret ? encryptSecret(session.clientSecret) : null;

  if (session.accountId) {
    const existing = db.select().from(accounts).where(eq(accounts.id, session.accountId)).get();
    if (!existing) throw new OAuthError('目标账号已被删除', 'other');
    db.update(accounts)
      .set({
        authType: 'oauth_google',
        oauthClientId: session.clientId,
        oauthClientSecretEnc: secretEnc ?? existing.oauthClientSecretEnc,
        ...oauthTokenColumns(tokens, existing.oauthRefreshTokenEnc),
        lastError: null,
        syncErrorKind: null,
        syncFailureCount: 0,
      })
      .where(eq(accounts.id, existing.id))
      .run();
    syncManager.retryAfterConfigChange(existing.id);
    const fresh = db.select().from(accounts).where(eq(accounts.id, existing.id)).get()!;
    return { status: 200, account: serializeAccount(fresh) };
  }

  try {
    await testConnection({
      host: session.host,
      port: session.port,
      secure: session.secure,
      acceptInvalidTls: session.acceptInvalidTls,
      username: session.username,
      password: '',
      authType: 'oauth2',
      accessToken: tokens.accessToken,
      servername: session.imapServername,
    });
  } catch (err) {
    throw new OAuthError(
      `授权已通过，但 Gmail IMAP 连接测试失败（请核对邮箱地址是否与登录的 Google 账号一致，以及是否开启了 Gmail IMAP）：${describeConnectError(err, session.host)}`,
      'other',
    );
  }

  const id = crypto.randomUUID();
  db.insert(accounts)
    .values({
      id,
      name: session.name,
      protocol: 'imap',
      host: session.host,
      port: session.port,
      secure: session.secure,
      acceptInvalidTls: session.acceptInvalidTls,
      username: session.username,
      passwordEnc: '',
      authType: 'oauth_google',
      oauthClientId: session.clientId,
      oauthClientSecretEnc: secretEnc,
      oauthTenant: null,
      ...oauthTokenColumns(tokens),
      smtpHost: session.smtpHost,
      smtpPort: session.smtpPort,
      smtpSecure: session.smtpSecure,
      smtpUsername: null,
      fromName: session.fromName,
      fromAddr: session.username,
      imapServername: session.imapServername,
      smtpServername: session.smtpServername,
      status: 'pending',
      createdAt: Date.now(),
    })
    .run();

  void syncManager.syncAccount(id).catch((err) => console.warn('[sync] Gmail OAuth 首次同步失败', err));
  const created = db.select().from(accounts).where(eq(accounts.id, id)).get()!;
  return { status: 201, account: serializeAccount(created) };
}

/** 公开回调处理器（由 index.ts 挂载在鉴权之前，依赖随机 state 绑定有效会话） */
export async function handleGoogleOAuthCallback(c: import('hono').Context) {
  const state = (c.req.query('state') || '').trim();
  const code = (c.req.query('code') || '').trim();
  const error = (c.req.query('error') || '').trim();

  if (!state) {
    return c.html(renderOAuthCallbackHtml(false, '授权回调缺少 state', '请返回邮件助理重新发起 Gmail OAuth2 授权。'), 400);
  }
  const session = getGoogleFlowByState(state);
  if (!session) {
    return c.html(renderOAuthCallbackHtml(false, '授权会话已过期', '本次授权链接已失效，请返回邮件助理重新生成链接。'), 400);
  }
  if (error) {
    const msg = error === 'access_denied' ? '你已取消本次 Gmail 授权，或该账号不在测试用户列表中。' : `Google 返回错误：${error}`;
    markGoogleFlowCompleted(session.flowId, { status: 'failed', error: msg });
    return c.html(renderOAuthCallbackHtml(false, 'Gmail 授权未完成', msg), 400);
  }
  if (!code) {
    const msg = '回调参数缺少授权码（code）。';
    markGoogleFlowCompleted(session.flowId, { status: 'failed', error: msg });
    return c.html(renderOAuthCallbackHtml(false, 'Gmail 授权失败', msg), 400);
  }

  try {
    const { tokens } = await exchangeGoogleOAuthCode({ flowId: session.flowId, state, codeOrUrl: code });
    const saved = await persistGoogleOAuthAccount(session, tokens);
    markGoogleFlowCompleted(session.flowId, { status: 'authorized', account: saved.account });
    return c.html(
      renderOAuthCallbackHtml(true, 'Gmail 授权成功', `账号「${saved.account.name}」已通过 OAuth2 验证并开始同步，现在可以关闭此页面返回邮件助理。`),
      200,
    );
  } catch (err) {
    const msg = errMsg(err);
    markGoogleFlowCompleted(session.flowId, { status: 'failed', error: msg });
    return c.html(renderOAuthCallbackHtml(false, 'Gmail 授权失败', msg), 400);
  }
}

api.post('/oauth/google/start', async (c) => {
  const body = await c.req.json<Partial<GoogleOAuthStartInput>>().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: '请求体需要是 JSON' }, 400);
  let input: GoogleOAuthStartInput;
  if (body.accountId) {
    const existing = db.select().from(accounts).where(eq(accounts.id, body.accountId)).get();
    if (!existing) return c.json({ error: '账号不存在' }, 404);
    let existingSecret: string | null = null;
    if (!body.clientSecret && existing.oauthClientSecretEnc) {
      try {
        existingSecret = decryptSecret(existing.oauthClientSecretEnc);
      } catch {
        existingSecret = null;
      }
    }
    input = {
      accountId: existing.id,
      clientId: body.clientId || existing.oauthClientId || '',
      clientSecret: body.clientSecret !== undefined ? body.clientSecret : existingSecret,
      redirectUri: body.redirectUri,
      username: body.username || existing.username,
      name: body.name || existing.name,
      fromName: body.fromName ?? existing.fromName ?? undefined,
      imapServername: body.imapServername ?? existing.imapServername ?? undefined,
      smtpServername: body.smtpServername ?? existing.smtpServername ?? undefined,
      host: body.host || existing.host,
      port: body.port || existing.port,
      secure: body.secure !== undefined ? body.secure : existing.secure,
      acceptInvalidTls: body.acceptInvalidTls !== undefined ? body.acceptInvalidTls : existing.acceptInvalidTls,
      smtpHost: body.smtpHost || existing.smtpHost || undefined,
      smtpPort: body.smtpPort || existing.smtpPort || undefined,
      smtpSecure: body.smtpSecure !== undefined ? body.smtpSecure : existing.smtpSecure ?? undefined,
    };
  } else {
    input = {
      clientId: String(body.clientId || ''),
      clientSecret: body.clientSecret,
      redirectUri: body.redirectUri,
      username: String(body.username || ''),
      name: body.name,
      fromName: body.fromName,
      imapServername: body.imapServername,
      smtpServername: body.smtpServername,
      host: body.host,
      port: body.port,
      secure: body.secure,
      acceptInvalidTls: body.acceptInvalidTls,
      smtpHost: body.smtpHost,
      smtpPort: body.smtpPort,
      smtpSecure: body.smtpSecure,
    };
  }
  try {
    return c.json(startGoogleOAuth(input));
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }
});

api.post('/oauth/google/exchange', async (c) => {
  const body = await c.req.json<{ flowId?: string; state?: string; code?: string; callbackUrl?: string }>().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: '请求体需要是 JSON' }, 400);
  const codeOrUrl = String(body.callbackUrl || body.code || '').trim();
  if (!codeOrUrl) return c.json({ error: '请粘贴 Google 授权回调地址或授权码' }, 400);
  try {
    const { tokens, session } = await exchangeGoogleOAuthCode({
      flowId: body.flowId,
      state: body.state,
      codeOrUrl,
    });
    const saved = await persistGoogleOAuthAccount(session, tokens);
    markGoogleFlowCompleted(session.flowId, { status: 'authorized', account: saved.account });
    return c.json({ status: 'authorized', account: saved.account }, saved.status as 200 | 201);
  } catch (err) {
    const status = err instanceof OAuthError && err.kind === 'network' ? 502 : 400;
    return c.json({ status: 'failed', error: errMsg(err) }, status);
  }
});

api.get('/oauth/google/poll/:flowId', (c) => {
  return c.json(pollGoogleOAuth(c.req.param('flowId')));
});

// ---------- 通知推送设置与最新桌面事件 ----------

api.get('/settings/notifications', (c) => c.json(getNotificationSettings()));

api.patch('/settings/notifications', async (c) => {
  const body = await c.req.json<Partial<NotificationSettings>>().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: '请求体需要是 JSON' }, 400);
  try {
    return c.json(saveNotificationSettings(body));
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }
});

api.post('/settings/notifications/test', async (c) => {
  const body = (await c.req.json<Partial<NotificationSettings>>().catch(() => ({}))) as Partial<NotificationSettings>;
  try {
    return c.json(await sendTestNotification(body));
  } catch (err) {
    return c.json({ ok: false, error: errMsg(err) }, 400);
  }
});

api.get('/notifications/latest', (c) => {
  const cfg = getNotificationSettings();
  const unreadRow = db
    .select({ n: sql<number>`count(*)` })
    .from(messages)
    .where(
      and(
        eq(messages.seen, false),
        sql`${messages.folderId} NOT IN (SELECT id FROM folders WHERE lower(coalesce(special_use,'')) IN ('\\sent','\\drafts','\\trash','\\junk','\\spam','\\archive','\\all'))`,
        sql`${messages.folderId} NOT IN (SELECT archive_folder_id FROM accounts WHERE archive_folder_id IS NOT NULL)`,
      ),
    )
    .get();
  return c.json({
    enabled: cfg.enabled,
    desktopEnabled: cfg.enabled && cfg.desktopEnabled,
    unreadTotal: Number(unreadRow?.n ?? 0),
    event: cfg.enabled && cfg.desktopEnabled ? getLatestNotifyEvent() : null,
  });
});

// ---------- 晨报 AI 汇总 ----------

api.get('/settings/briefing', (c) => c.json(getBriefingSettings()));

api.patch('/settings/briefing', async (c) => {
  const body = await c.req.json<BriefingSettingsPatch>().catch(() => null);
  if (!body || typeof body !== 'object') return c.json({ error: '请求体需要是 JSON' }, 400);
  try {
    return c.json(saveBriefingSettings(body));
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }
});

api.post('/briefings/generate', async (c) => {
  const body = (await c.req.json<GenerateBriefingInput>().catch(() => ({}))) as GenerateBriefingInput;
  try {
    const item = await generateBriefing({
      trigger: 'manual',
      mode: body.mode,
      windowHours: body.windowHours,
      onlyUnread: body.onlyUnread,
      accountIds: body.accountIds,
      pushNotify: body.pushNotify,
    });
    return c.json(item, 201);
  } catch (err) {
    return c.json({ error: errMsg(err) }, 400);
  }
});

api.get('/briefings', (c) => {
  const limit = Number(c.req.query('limit') ?? 20);
  return c.json({ items: listBriefings(limit) });
});

api.get('/briefings/:id', (c) => {
  const item = getBriefing(c.req.param('id'));
  if (!item) return c.json({ error: '晨报不存在' }, 404);
  return c.json(item);
});

api.delete('/briefings/:id', (c) => {
  const ok = deleteBriefing(c.req.param('id'));
  if (!ok) return c.json({ error: '晨报不存在' }, 404);
  return c.json({ ok: true });
});

// ---------- 统计 ----------

api.get('/stats', (c) => {
  const accN = db.select({ n: sql<number>`count(*)` }).from(accounts).get();
  const total = db.select({ n: sql<number>`count(*)` }).from(messages).get();
  const unread = db
    .select({ n: sql<number>`count(*)` })
    .from(messages)
    .where(eq(messages.seen, false))
    .get();
  // 已加载正文的邮件数：全文搜索的实际覆盖范围（未加载的只能按主题/发件人命中）
  const indexed = db
    .select({ n: sql<number>`count(*)` })
    .from(messages)
    .where(sql`${messages.fetchedAt} IS NOT NULL`)
    .get();
  return c.json({
    accounts: Number(accN?.n ?? 0),
    messages: Number(total?.n ?? 0),
    unread: Number(unread?.n ?? 0),
    indexed: Number(indexed?.n ?? 0),
    drafts: Number(db.select({ n: sql<number>`count(*)` }).from(drafts).get()?.n ?? 0),
  });
});
