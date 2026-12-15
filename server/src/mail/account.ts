/** 从账号记录还原连接参数（解密授权码或刷新 OAuth 访问令牌），三条链路共用 */
import { decryptSecret } from '../crypto';
import type { AccountRow } from '../db/schema';
import { normalizeAuthSecret } from './hostfix';
import { ensureOAuthAccessToken, isOAuthAuthType } from './oauth';
import type { MailServerConfig } from './types';

export function accountServerConfig(acc: AccountRow): MailServerConfig {
  return {
    host: acc.host,
    port: acc.port,
    secure: acc.secure,
    acceptInvalidTls: acc.acceptInvalidTls,
    username: acc.username,
    // 老账号可能存着带空格的 Google 应用密码，读出来时再清一次
    password: acc.passwordEnc ? normalizeAuthSecret(decryptSecret(acc.passwordEnc), acc.imapServername || acc.host) : '',
    servername: acc.imapServername,
  };
}

/** 异步解析连接参数：OAuth 账号在建连前自动检查并单飞刷新 access_token */
export async function resolveAccountServerConfig(acc: AccountRow): Promise<MailServerConfig> {
  if (isOAuthAuthType(acc.authType)) {
    const accessToken = await ensureOAuthAccessToken(acc);
    return {
      host: acc.host,
      port: acc.port,
      secure: acc.secure,
      acceptInvalidTls: acc.acceptInvalidTls,
      username: acc.username,
      password: '',
      authType: 'oauth2',
      accessToken,
      servername: acc.imapServername,
    };
  }
  return accountServerConfig(acc);
}
