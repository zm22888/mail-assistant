/**
 * 最小可用的 POP3 客户端（RFC 1939）。
 *
 * 没有引入第三方库：POP3 是「一行命令 + 一行状态码 + 可选多行数据」的纯文本协议，
 * 自己实现反而更容易控制超时、点转义（dot-stuffing）和二进制保真。
 *
 * 只实现只读所需的命令：USER / PASS / STAT / UIDL / LIST / TOP / RETR / QUIT。
 * 刻意不实现 DELE —— 这个助理的定位是「只收不发、不动服务器」，任何情况下都不删远端邮件。
 */
import net from 'node:net';
import tls from 'node:tls';
import type { MailServerConfig } from '../mail/types';

const CONNECT_TIMEOUT_MS = 15_000;
const COMMAND_TIMEOUT_MS = 30_000;
const CRLF = Buffer.from('\r\n');

/** 服务器分配的消息标识：num 是会话内的序号（会漂移），uidl 才是稳定身份 */
export interface Pop3MessageRef {
  num: number;
  uidl: string;
}

/** 按行切分的读取器：POP3 的响应单位就是行，多行响应以单独一个 "." 行结束 */
class LineReader {
  private lines: Buffer[] = [];
  private waiters: { resolve: (line: Buffer) => void; reject: (err: Error) => void }[] = [];
  private buffered: Buffer = Buffer.alloc(0);
  private failure: Error | null = null;

  push(chunk: Buffer): void {
    this.buffered = this.buffered.length ? Buffer.concat([this.buffered, chunk]) : chunk;
    let idx = this.buffered.indexOf(0x0a);
    while (idx >= 0) {
      let line = this.buffered.subarray(0, idx);
      this.buffered = this.buffered.subarray(idx + 1);
      // 容忍只用 LF 的服务器
      if (line.length > 0 && line[line.length - 1] === 0x0d) line = line.subarray(0, line.length - 1);
      this.deliver(line);
      idx = this.buffered.indexOf(0x0a);
    }
  }

  private deliver(line: Buffer): void {
    const waiter = this.waiters.shift();
    if (waiter) waiter.resolve(line);
    else this.lines.push(line);
  }

  read(): Promise<Buffer> {
    const line = this.lines.shift();
    if (line) return Promise.resolve(line);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiters.push({ resolve, reject });
    });
  }

  /** 连接异常时让所有挂起的读取立即失败，避免同步任务永久挂住 */
  fail(err: Error): void {
    if (!this.failure) this.failure = err;
    for (const w of this.waiters.splice(0)) w.reject(this.failure);
  }
}

function joinLines(lines: Buffer[]): Buffer {
  const parts: Buffer[] = [];
  for (const l of lines) parts.push(l, CRLF);
  return Buffer.concat(parts);
}

export class Pop3Client {
  private sock: net.Socket | null = null;
  private readonly reader = new LineReader();
  /** 最近一次 -ERR 的服务器原因，用于组装可读的错误信息 */
  private lastError: string | null = null;

  constructor(private readonly cfg: MailServerConfig) {}

  /** 建立连接并完成登录 */
  async connect(): Promise<void> {
    const { host, port, secure, acceptInvalidTls } = this.cfg;
    const sock = secure
      ? tls.connect({
          host,
          port,
          // 走中转时用真实域名做 SNI 与证书校验
          servername: this.cfg.servername || host,
          rejectUnauthorized: !acceptInvalidTls,
        })
      : net.connect({ host, port });
    this.sock = sock;
    sock.setNoDelay(true);
    sock.setTimeout(COMMAND_TIMEOUT_MS);
    sock.on('data', (chunk: Buffer) => this.reader.push(chunk));
    sock.on('error', (err: Error) => this.reader.fail(err));
    sock.on('close', () => this.reader.fail(new Error('POP3 连接已关闭')));
    sock.on('timeout', () => sock.destroy(new Error('POP3 服务器响应超时')));

    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          sock.destroy();
          reject(new Error('连接超时'));
        }, CONNECT_TIMEOUT_MS);
        const onReady = () => {
          clearTimeout(timer);
          resolve();
        };
        sock.once(secure ? 'secureConnect' : 'connect', onReady);
        sock.once('error', (err: Error) => {
          clearTimeout(timer);
          reject(err);
        });
      });
    } catch (err) {
      this.destroy();
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`无法连接 POP3 服务器 ${host}:${port}（${msg}）`, { cause: err });
    }

    // 问候语：+OK 才能继续
    const greeting = (await this.reader.read()).toString('utf8');
    if (!/^\+OK/i.test(greeting)) {
      this.destroy();
      throw new Error(`POP3 服务器拒绝连接: ${greeting.replace(/^-ERR\s*/i, '').trim()}`);
    }
    await this.command(`USER ${this.cfg.username}`);
    try {
      await this.command(`PASS ${this.cfg.password}`);
    } catch (err) {
      // 登录失败最常见于「服务端只开了 IMAP」或授权码错误，错误信息要能直接指导操作
      this.destroy();
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`POP3 登录失败: ${msg}（请确认服务器已开启 POP3 且使用的是授权码而非登录密码）`);
    }
  }

  /** 发送命令并校验状态码；-ERR 时抛出服务器给出的原因 */
  private async command(line: string): Promise<string> {
    const status = await this.tryCommand(line);
    if (status === null) {
      // 只回显命令名：PASS 后面跟着密码，不能进日志或错误信息
      const reason = this.lastError ? `：${this.lastError}` : '';
      throw new Error(`POP3 命令被拒绝（${line.split(' ')[0]}）${reason}`);
    }
    return status;
  }

  /** 同 command，但 -ERR 时返回 null（用于探测可选的 TOP / UIDL / LIST 命令） */
  private async tryCommand(line: string): Promise<string | null> {
    const sock = this.sock;
    if (!sock || sock.destroyed) throw new Error('POP3 连接已断开');
    this.lastError = null;
    await new Promise<void>((resolve, reject) => {
      sock.write(`${line}\r\n`, (err) => (err ? reject(err) : resolve()));
    });
    const status = (await this.reader.read()).toString('utf8');
    if (/^\+OK/i.test(status)) return status;
    if (/^-ERR/i.test(status)) {
      this.lastError = status.replace(/^-ERR\s*/i, '').trim() || null;
      return null;
    }
    throw new Error(`POP3 响应异常: ${status.slice(0, 200)}`);
  }

  /** 读取多行响应体，直到单独一行 "."，同时还原点转义 */
  private async readMulti(): Promise<Buffer[]> {
    const out: Buffer[] = [];
    for (;;) {
      const line = await this.reader.read();
      if (line.length === 1 && line[0] === 0x2e) break; // "."
      // 内容里以 "." 开头的行在传输时被多加了一个点，这里还原
      out.push(line.length > 0 && line[0] === 0x2e ? line.subarray(1) : line);
    }
    return out;
  }

  async stat(): Promise<{ count: number; size: number }> {
    const status = await this.command('STAT');
    const [, count, size] = status.trim().split(/\s+/);
    return { count: Number(count) || 0, size: Number(size) || 0 };
  }

  /** UIDL：稳定标识，用于去重与删除检测（RFC 1939 的可选命令，现代服务器都支持） */
  async uidl(): Promise<Pop3MessageRef[]> {
    const status = await this.tryCommand('UIDL');
    if (status === null) throw new Error('服务器不支持 UIDL 命令，无法对邮件去重，已跳过同步');
    const lines = await this.readMulti();
    const refs: Pop3MessageRef[] = [];
    for (const line of lines) {
      const [num, uidl] = line.toString('utf8').trim().split(/\s+/);
      const n = Number(num);
      if (Number.isFinite(n) && uidl) refs.push({ num: n, uidl });
    }
    return refs;
  }

  /** LIST：每封邮件的字节数，用来填充列表页的「大小」 */
  async list(): Promise<Map<number, number>> {
    const status = await this.tryCommand('LIST');
    if (status === null) return new Map();
    const lines = await this.readMulti();
    const sizes = new Map<number, number>();
    for (const line of lines) {
      const [num, size] = line.toString('utf8').trim().split(/\s+/);
      const n = Number(num);
      const s = Number(size);
      if (Number.isFinite(n) && Number.isFinite(s)) sizes.set(n, s);
    }
    return sizes;
  }

  /** TOP n 0：只要信头。服务器不支持时返回 null，由调用方回退到 RETR */
  async top(num: number, lines = 0): Promise<Buffer | null> {
    const status = await this.tryCommand(`TOP ${num} ${lines}`);
    if (status === null) return null;
    return joinLines(await this.readMulti());
  }

  /** RETR：整封原始邮件 */
  async retr(num: number): Promise<Buffer> {
    await this.command(`RETR ${num}`);
    return joinLines(await this.readMulti());
  }

  /** 正常结束会话（不删除任何邮件，QUIT 在只读语义下不会触发 UPDATE 阶段的删除） */
  async quit(): Promise<void> {
    try {
      if (this.sock && !this.sock.destroyed) await this.tryCommand('QUIT');
    } catch {
      /* 连接可能已断开，忽略 */
    } finally {
      this.destroy();
    }
  }

  destroy(): void {
    try {
      this.sock?.destroy();
    } catch {
      /* 已关闭 */
    }
    this.sock = null;
    this.reader.fail(new Error('POP3 连接已关闭'));
  }
}

/** 建立连接 + 登录，调用方负责 finally 里 quit() */
export async function connectPop3(cfg: MailServerConfig): Promise<Pop3Client> {
  const client = new Pop3Client(cfg);
  try {
    await client.connect();
    return client;
  } catch (err) {
    client.destroy();
    throw err;
  }
}

/** 连接测试：登录成功并拿到 STAT 即认为凭据有效 */
export async function testPop3Connection(cfg: MailServerConfig): Promise<{ count: number; size: number }> {
  const client = await connectPop3(cfg);
  try {
    return await client.stat();
  } finally {
    await client.quit();
  }
}
