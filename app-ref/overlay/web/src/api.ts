// 前端 API 与本地会话/待同步队列辅助。
export const EVENT_ID = 'lidian-2026-12';
export const ATHLETE_IDS = Array.from({ length: 12 }, (_, i) => 'A' + String(i + 1).padStart(2, '0'));

export interface User { username: string; role: 'chief' | 'judge'; displayName: string; assignedRoutes: string[] }
export interface Attempt { id: string; eventId: string; athleteId: string; routeId: string; kind: 'miss' | 'zone' | 'top'; seq: number; status: 'valid' | 'voided'; idempotencyKey: string; recordedBy: string; recordedAt: string; voidedBy?: string; voidedAt?: string; voidReason?: string }
export interface RankRow { rank: number; athleteId: string; tops: number; zones: number; attempts: number }
export interface Audit { id: string; action: 'void' | 'restore'; actor: string; at: string; reason: string; attemptId: string; before: any; after: any }
export interface EventData {
  event: { id: string; title: string; status: string; finalized: boolean; revision: number; publishedRevision: number | null; publishedAt: string | null };
  athletes: { athleteId: string }[]; routes: { routeId: string; name: string; color: string }[];
  revision: number; status: string; finalized: boolean; publishedRevision: number | null;
  ranking: RankRow[]; attempts: Attempt[]; audits: Audit[];
}

export interface AttemptInput { athleteId: string; routeId: string; kind: 'miss' | 'zone' | 'top'; idempotencyKey: string }

export class ApiError extends Error {
  status: number; code: string; currentRevision?: number;
  constructor(status: number, code: string, message: string, currentRevision?: number) {
    super(message); this.name = 'ApiError'; this.status = status; this.code = code; this.currentRevision = currentRevision;
  }
}

const TOKEN_KEY = 'lidian.session.token';
const USER_KEY = 'lidian.session.user';

export function getToken(): string { return sessionStorage.getItem(TOKEN_KEY) || ''; }
export function getUser(): User | null {
  try { const raw = sessionStorage.getItem(USER_KEY); return raw ? JSON.parse(raw) as User : null; } catch { return null; }
}
export function setSession(token: string, user: User): void {
  sessionStorage.setItem(TOKEN_KEY, token);
  sessionStorage.setItem(USER_KEY, JSON.stringify(user));
}
export function clearSession(): void { sessionStorage.removeItem(TOKEN_KEY); sessionStorage.removeItem(USER_KEY); }

export async function api<T = any>(path: string, opts: { method?: string; token?: string; body?: unknown } = {}): Promise<T> {
  const headers: Record<string, string> = {};
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  if (opts.token) headers['X-Session-Token'] = opts.token;
  let res: Response;
  try {
    res = await fetch(path, { method: opts.method || 'GET', headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) });
  } catch (e: any) { throw new ApiError(0, 'NETWORK_ERROR', '网络不可用'); }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = data?.error || {};
    throw new ApiError(res.status, String(err.code || 'ERROR'), String(err.message || ('请求失败 ' + res.status)), typeof err.currentRevision === 'number' ? err.currentRevision : undefined);
  }
  return data as T;
}

let keySeq = 0;
export function newKey(): string {
  keySeq += 1;
  return 'k-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10) + '-' + keySeq.toString(36);
}

export function kindLabel(kind: string): string {
  return kind === 'miss' ? '未到区' : kind === 'zone' ? '到区' : kind === 'top' ? '完攀' : kind;
}

export interface PendingItem { idempotencyKey: string; athleteId: string; routeId: string; kind: 'miss' | 'zone' | 'top' }
export function queueKey(username: string): string { return 'lidian.pending.' + username; }
export function loadQueue(username: string): PendingItem[] {
  try { const raw = localStorage.getItem(queueKey(username)); const arr = raw ? JSON.parse(raw) : []; return Array.isArray(arr) ? arr : []; } catch { return []; }
}
export function saveQueue(username: string, items: PendingItem[]): void {
  try { localStorage.setItem(queueKey(username), JSON.stringify(items)); } catch { /* 存储满时忽略 */ }
}
