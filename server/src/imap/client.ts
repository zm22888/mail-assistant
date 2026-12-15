import { ImapFlow } from 'imapflow';
import type { MailServerConfig } from '../mail/types';

/** IMAP 连接参数（与 POP3 共用同一套字段） */
export type ImapAccountConfig = MailServerConfig;

/** client.list() 返回项的相关字段（imapflow 自带类型不含 name，这里显式声明） */
export interface MailboxListItem {
  path: string;
  name?: string;
  specialUse?: string;
  /** 层级分隔符，Gmail/Dovecot 是 '/'，部分 Exchange 是 '.' */
  delimiter?: string;
  flags?: Set<string>;
}

function buildClient(cfg: ImapAccountConfig): ImapFlow {
  return new ImapFlow({
    host: cfg.host,
    port: cfg.port,
    secure: cfg.secure,
    auth: cfg.accessToken
      ? { user: cfg.username, accessToken: cfg.accessToken }
      : { user: cfg.username, pass: cfg.password },
    logger: false,
    tls: {
      rejectUnauthorized: !cfg.acceptInvalidTls,
      // 走中转时 SNI 与证书校验要用真实域名，否则证书对不上中转机
      ...(cfg.servername ? { servername: cfg.servername } : {}),
    },
    connectionTimeout: 15000,
    greetingTimeout: 15000,
  });
}

/** 建立连接执行操作，无论成败都保证断开 */
export async function withClient<T>(cfg: ImapAccountConfig, fn: (client: ImapFlow) => Promise<T>): Promise<T> {
  const client = buildClient(cfg);
  try {
    await client.connect();
    return await fn(client);
  } finally {
    try {
      await client.logout();
    } catch {
      try {
        client.close();
      } catch {
        /* 连接可能已断开 */
      }
    }
  }
}

/** 连接测试：能连上并列出文件夹即认为凭据有效，返回文件夹数量 */
export async function testConnection(cfg: ImapAccountConfig): Promise<number> {
  return withClient(cfg, async (client) => {
    const boxes = (await client.list()) as unknown as MailboxListItem[];
    return boxes.length;
  });
}

export async function listMailboxes(client: ImapFlow): Promise<MailboxListItem[]> {
  return (await client.list()) as unknown as MailboxListItem[];
}

/** 拉取一封邮件的完整原始内容（正文懒加载时用） */
export async function fetchRawMessage(client: ImapFlow, path: string, uid: number): Promise<Buffer | null> {
  const lock = await client.getMailboxLock(path);
  try {
    const m = (await client.fetchOne(String(uid), { uid: true, source: true }, { uid: true })) as unknown as
      | { source?: Buffer }
      | undefined;
    return m?.source ?? null;
  } finally {
    lock.release();
  }
}

/** 将已读/星标状态回传到 IMAP 服务器（POP 账号不支持，调用方自行跳过） */
export async function setImapFlags(
  client: ImapFlow,
  path: string,
  uid: number,
  patch: { seen?: boolean; starred?: boolean },
): Promise<void> {
  await setImapFlagsMany(client, path, [uid], patch);
}

/**
 * 批量标记：把一串 UID 合成一条 STORE 命令下发（"12,13,40:42"），
 * 几百封邮件也只跑一轮往返，比逐封调用快一个数量级。
 */
export async function setImapFlagsMany(
  client: ImapFlow,
  path: string,
  uids: number[],
  patch: { seen?: boolean; starred?: boolean },
): Promise<number> {
  const list = [...new Set(uids.filter((u) => Number.isFinite(u) && u > 0))].sort((a, b) => a - b);
  if (list.length === 0) return 0;
  const range = list.join(',');
  const lock = await client.getMailboxLock(path);
  try {
    const opts = { uid: true };
    if (patch.seen === true) await client.messageFlagsAdd(range, ['\\Seen'], opts);
    if (patch.seen === false) await client.messageFlagsRemove(range, ['\\Seen'], opts);
    if (patch.starred === true) await client.messageFlagsAdd(range, ['\\Flagged'], opts);
    if (patch.starred === false) await client.messageFlagsRemove(range, ['\\Flagged'], opts);
  } finally {
    lock.release();
  }
  return list.length;
}

/** 批量移动到另一个文件夹（MOVE，服务器不支持时 imapflow 退化为 COPY + \Deleted） */
export async function moveImapMessages(client: ImapFlow, fromPath: string, uids: number[], toPath: string): Promise<number> {
  const list = [...new Set(uids.filter((u) => Number.isFinite(u) && u > 0))].sort((a, b) => a - b);
  if (list.length === 0) return 0;
  const lock = await client.getMailboxLock(fromPath);
  try {
    await client.messageMove(list.join(','), toPath, { uid: true });
  } finally {
    lock.release();
  }
  return list.length;
}

/** 新建文件夹（完整路径，父子层级由服务器按分隔符解释） */
export async function createMailbox(client: ImapFlow, path: string): Promise<void> {
  await client.mailboxCreate(path);
}

export async function renameMailbox(client: ImapFlow, oldPath: string, newPath: string): Promise<void> {
  await client.mailboxRename(oldPath, newPath);
}

export async function deleteMailbox(client: ImapFlow, path: string): Promise<void> {
  await client.mailboxDelete(path);
}

/** 拿服务器声明的层级分隔符；拿不到时按 '/' 处理 */
export async function folderDelimiter(client: ImapFlow): Promise<string> {
  try {
    const boxes = (await client.list()) as unknown as MailboxListItem[];
    const withDelim = boxes.find((b) => typeof b.delimiter === 'string' && b.delimiter.length > 0);
    return withDelim?.delimiter || '/';
  } catch {
    return '/';
  }
}
