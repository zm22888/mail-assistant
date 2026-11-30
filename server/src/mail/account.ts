/** 从账号记录还原连接参数（解密授权码），三条链路共用 */
import { decryptSecret } from '../crypto';
import type { AccountRow } from '../db/schema';
import { normalizeAuthSecret } from './hostfix';
import type { MailServerConfig } from './types';

export function accountServerConfig(acc: AccountRow): MailServerConfig {
  return {
    host: acc.host,
    port: acc.port,
    secure: acc.secure,
    acceptInvalidTls: acc.acceptInvalidTls,
    username: acc.username,
    // 老账号可能存着带空格的 Google 应用密码，读出来时再清一次
    password: normalizeAuthSecret(decryptSecret(acc.passwordEnc), acc.imapServername || acc.host),
    servername: acc.imapServername,
  };
}
