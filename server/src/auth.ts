import type { MiddlewareHandler } from 'hono';
import { config } from './config';
import { safeEqual } from './crypto';

/** Bearer Token 鉴权中间件（单用户自用，Token 见 data/token.txt 或 APP_TOKEN 环境变量） */
export const authMiddleware: MiddlewareHandler = async (c, next) => {
  const header = c.req.header('authorization') || '';
  const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (!token || !safeEqual(token, config.appToken)) {
    return c.json({ error: 'unauthorized: 缺少或错误的 Bearer Token' }, 401);
  }
  await next();
};
