// 认证：scrypt 口令校验 + HMAC 紧凑令牌（X-Session-Token 头或 ?token=）。
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Db } from 'mongodb';

const SIGNING_KEY = process.env.SESSION_SIGNING_KEY || 'lidian-local-signing-key-22525';

export interface SessionUser { username: string; role: 'chief' | 'judge'; displayName: string; assignedRoutes: string[] }

export function hashPassphrase(passphrase: string, salt: string): string {
  return scryptSync(passphrase, salt, 32).toString('hex');
}

export function newSalt(): string { return randomBytes(16).toString('hex'); }

export function verifyPassphrase(passphrase: string, salt: string, expectedHex: string): boolean {
  const got = Buffer.from(hashPassphrase(passphrase, salt), 'hex');
  const want = Buffer.from(expectedHex, 'hex');
  return got.length === want.length && timingSafeEqual(got, want);
}

export function signToken(user: SessionUser): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'LID' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({ sub: user.username, role: user.role, name: user.displayName, routes: user.assignedRoutes, exp: Math.floor(Date.now() / 1000) + 12 * 3600 })).toString('base64url');
  const sig = createHmac('sha256', SIGNING_KEY).update(header + '.' + payload).digest('base64url');
  return header + '.' + payload + '.' + sig;
}

export function verifyToken(token: string): SessionUser | null {
  try {
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    const [h, p, s] = parts;
    const expect = createHmac('sha256', SIGNING_KEY).update(h + '.' + p).digest('base64url');
    if (expect.length !== s.length || !timingSafeEqual(Buffer.from(expect), Buffer.from(s))) return null;
    const payload = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    if (typeof payload.exp !== 'number' || payload.exp * 1000 < Date.now()) return null;
    return { username: String(payload.sub), role: payload.role === 'chief' ? 'chief' : 'judge', displayName: String(payload.name), assignedRoutes: Array.isArray(payload.routes) ? payload.routes.map(String) : [] };
  } catch { return null; }
}

export async function authenticate(db: Db, username: string, passphrase: string): Promise<SessionUser | null> {
  const doc = await db.collection('users').findOne({ username });
  if (!doc) return null;
  if (!verifyPassphrase(passphrase, String(doc.salt), String(doc.passHash))) return null;
  return { username: String(doc.username), role: doc.role === 'chief' ? 'chief' : 'judge', displayName: String(doc.displayName), assignedRoutes: (doc.assignedRoutes || []).map(String) };
}
