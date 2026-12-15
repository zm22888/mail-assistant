/** IMAP / POP3 共用的服务器连接参数 */
export interface MailServerConfig {
  host: string;
  port: number;
  secure: boolean;
  acceptInvalidTls: boolean;
  username: string;
  password: string;
  /** 认证方式：默认 password；oauth2 时使用 accessToken 走 XOAUTH2 */
  authType?: 'password' | 'oauth2';
  accessToken?: string;
  /**
   * TLS 握手的服务器名（SNI + 证书校验目标）。只有走中转时才需要：
   * host 指向中转机，servername 仍是真实服务商域名。
   */
  servername?: string | null;
}

/** 数据库里 protocol 字段的规范化取值（兼容 pop / pop3 两种写法） */
export type MailProtocol = 'imap' | 'pop3';

export function normalizeProtocol(value: string | null | undefined): MailProtocol {
  const v = (value || 'imap').toLowerCase();
  return v === 'pop' || v === 'pop3' ? 'pop3' : 'imap';
}
