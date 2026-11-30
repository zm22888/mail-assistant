import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const DATA_DIR = process.env.DATA_DIR || path.join(process.cwd(), 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });
fs.mkdirSync(path.join(DATA_DIR, 'attachments'), { recursive: true });

/** 从数据目录读取密钥文件，不存在则生成（首次运行自动初始化） */
function loadOrCreateSecret(file: string, generator: () => string): string {
  const p = path.join(DATA_DIR, file);
  if (fs.existsSync(p)) {
    const v = fs.readFileSync(p, 'utf8').trim();
    if (v) return v;
  }
  const generated = generator();
  fs.writeFileSync(p, generated, { mode: 0o600 });
  return generated;
}

const envToken = process.env.APP_TOKEN?.trim();
const generatedToken = envToken ? '' : loadOrCreateSecret('token.txt', () => crypto.randomBytes(24).toString('hex'));

const envKey = process.env.ENCRYPTION_KEY?.trim();
const encryptionKey = envKey || loadOrCreateSecret('secret.key', () => crypto.randomBytes(32).toString('hex'));

export const config = {
  port: Number(process.env.PORT || 3000),
  host: process.env.HOST || '0.0.0.0',
  dataDir: DATA_DIR,
  attachmentDir: path.join(DATA_DIR, 'attachments'),
  dbFile: path.join(DATA_DIR, 'mail.db'),
  /** 客户端访问 API 用的 Bearer Token */
  appToken: envToken || generatedToken,
  /** Token 是否为本次自动生成的（用于启动日志提示） */
  tokenGenerated: !envToken,
  /** 邮箱密码等敏感信息加密用的主密钥 */
  encryptionKey,
  /** Web 静态资源目录（Expo web export 产物），存在才挂载 */
  webDir: process.env.WEB_DIR || path.join(process.cwd(), 'web'),
  /** 每个账号的自动同步间隔（分钟） */
  syncIntervalMin: Math.min(24 * 60, Math.max(0.1, Number(process.env.SYNC_INTERVAL_MIN) || 5)),
  /**
   * 每轮同步做 flags 对齐 / 幽灵邮件检测时，最多比对的邮件数。
   * 超过该数量只对齐最新的 N 封，并跳过删除检测（保守策略，避免大邮箱拖慢同步或误删）。
   */
  flagsSyncMax: Math.max(1, Number(process.env.SYNC_FLAGS_MAX) || 2000),
  /**
   * POP3 单轮同步最多拉取多少封新邮件的信头。POP3 没有批量取信头的命令，
   * 只能一封一个 TOP，首次接入大邮箱需要分几轮补齐（每轮按最新的先取）。
   */
  popFetchBatch: Math.max(1, Number(process.env.POP_FETCH_BATCH) || 500),
  /**
   * 每轮同步顺带预取多少封邮件的正文（最新优先）。全文索引只覆盖已加载的正文，
   * 预取让搜索能逐步覆盖存量邮件；设为 0 关闭，退回纯懒加载。
   */
  bodyPrefetchPerSync: Math.max(0, Number(process.env.BODY_PREFETCH_PER_SYNC ?? 20)),
};
