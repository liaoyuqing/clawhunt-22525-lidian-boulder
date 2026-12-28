// 会话令牌与口令散列：scrypt 派生值 + 随机盐存库，令牌用 HMAC 签名并跨重启可验。
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';

export interface SessionUser {
  username: string;
  role: 'chief' | 'judge';
  displayName: string;
  assignedRoutes: string[];
}

export function hashPassphrase(passphrase: string, salt: string): string {
  return scryptSync(passphrase, salt, 32).toString('hex');
}

export function verifyPassphrase(passphrase: string, salt: string, expectedHex: string): boolean {
  try {
    const got = Buffer.from(hashPassphrase(passphrase, salt), 'hex');
    const want = Buffer.from(expectedHex, 'hex');
    return got.length === want.length && timingSafeEqual(got, want);
  } catch {
    return false;
  }
}

export function newSalt(): string {
  return randomBytes(16).toString('hex');
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString('base64url');
}

function signingKey(): string {
  return process.env.SESSION_SIGNING_KEY || 'lidian-alt-session-signing-key-22525';
}

export function signToken(user: SessionUser): string {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'LID' }));
  const payload = b64url(JSON.stringify({
    sub: user.username,
    role: user.role,
    name: user.displayName,
    routes: user.assignedRoutes,
    exp: Math.floor(Date.now() / 1000) + 24 * 3600,
  }));
  const sig = createHmac('sha256', signingKey()).update(header + '.' + payload).digest('base64url');
  return header + '.' + payload + '.' + sig;
}

export function verifyToken(token: string): SessionUser | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    const expect = createHmac('sha256', signingKey()).update(h + '.' + p).digest();
    const got = Buffer.from(s, 'base64url');
    if (expect.length !== got.length || !timingSafeEqual(expect, got)) return null;
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) return null;
    if (payload.role !== 'chief' && payload.role !== 'judge') return null;
    return {
      username: String(payload.sub),
      role: payload.role,
      displayName: String(payload.name || payload.sub),
      assignedRoutes: Array.isArray(payload.routes) ? payload.routes.map(String) : [],
    };
  } catch {
    return null;
  }
}

export function tokenFromRequest(req: Request): string {
  const headerToken = req.header('x-session-token');
  if (headerToken) return String(headerToken);
  const q = req.query.token;
  return typeof q === 'string' ? q : '';
}

export function authenticate(req: Request, res: Response, next: NextFunction): void {
  const user = verifyToken(tokenFromRequest(req));
  if (!user) {
    res.status(401).json({ error: { code: 'UNAUTHENTICATED', message: '需要登录' } });
    return;
  }
  (req as Request & { user: SessionUser }).user = user;
  next();
}
