/**
 * 黑盒 HTTP / SSE 小工具。
 * 所有地址均来自环境变量 LIDIAN_BASE_URL，本文件不包含任何固定主机地址。
 */
import http from 'node:http';
import https from 'node:https';
import { randomUUID } from 'node:crypto';

export interface HttpResponse {
  status: number;
  headers: Headers;
  text: string;
  body: any;
}

export interface RequestOptions {
  method?: string;
  token?: string;
  body?: unknown;
  headers?: Record<string, string>;
}

export function baseUrl(): string {
  const raw = process.env.LIDIAN_BASE_URL;
  if (!raw || !raw.trim()) {
    throw new Error('缺少环境变量 LIDIAN_BASE_URL：请把它设为本应用可访问的基址（含协议与端口）。');
  }
  return raw.trim().replace(/\/+$/, '');
}

export function apiUrl(pathname: string): string {
  return baseUrl() + (pathname.startsWith('/') ? pathname : '/' + pathname);
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function request(pathname: string, options: RequestOptions = {}): Promise<HttpResponse> {
  const headers: Record<string, string> = { ...(options.headers || {}) };
  if (options.token !== undefined) headers['X-Session-Token'] = options.token;
  let payload: string | undefined;
  if (options.body !== undefined) {
    payload = JSON.stringify(options.body);
    if (!Object.keys(headers).some((k) => k.toLowerCase() === 'content-type')) {
      headers['Content-Type'] = 'application/json';
    }
  }
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST');
  const res = await fetch(apiUrl(pathname), { method, headers, body: payload });
  const text = await res.text();
  let body: any = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* 保持原始文本，供 CSV 等非 JSON 响应使用 */
  }
  return { status: res.status, headers: res.headers, text, body };
}

export interface LoginUser {
  username: string;
  role: 'chief' | 'judge' | string;
  displayName?: string;
  assignedRoutes?: string[];
}

export interface Session {
  token: string;
  username: string;
  user: LoginUser;
}

export async function login(username: string, passphrase: string): Promise<Session> {
  const res = await request('/api/login', { method: 'POST', body: { username, passphrase } });
  if (res.status !== 200 || !res.body || typeof res.body.token !== 'string') {
    throw new Error('登录失败 username=' + username + ' status=' + res.status + ' body=' + JSON.stringify(res.body));
  }
  return { token: res.body.token, username, user: res.body.user };
}

export function newKey(prefix: string): string {
  const p = prefix.replace(/[^A-Za-z0-9_.:-]/g, '').slice(0, 30) || 'k';
  return (p + ':' + randomUUID()).slice(0, 80);
}

export function errorCode(res: HttpResponse): string | undefined {
  return res.body && res.body.error ? res.body.error.code : undefined;
}

export interface WaitOptions {
  timeoutMs?: number;
  intervalMs?: number;
  label?: string;
}

export async function waitUntil(check: () => boolean | Promise<boolean>, options: WaitOptions = {}): Promise<void> {
  const timeoutMs = options.timeoutMs ?? 5000;
  const intervalMs = options.intervalMs ?? 50;
  const start = Date.now();
  let lastError: unknown;
  while (Date.now() - start < timeoutMs) {
    try {
      if (await check()) return;
    } catch (err) {
      lastError = err;
    }
    await sleep(Math.min(intervalMs, Math.max(5, timeoutMs - (Date.now() - start))));
  }
  throw new Error('等待超时 ' + timeoutMs + 'ms：' + (options.label ?? '条件未满足') + (lastError ? '；最后错误：' + String(lastError) : ''));
}

export interface SseMessage {
  event: string;
  id: string;
  data: string;
}

export interface SseConnectOptions {
  token?: string;
  lastEventId?: string | number;
  timeoutMs?: number;
}

interface SseWaiter {
  predicate: (m: SseMessage) => boolean;
  resolve: (m: SseMessage) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

/**
 * 基于 Node http 的 SSE 读取器：保持连接，解析 event/id/data，支持 Last-Event-ID 头，
 * 可按条件等待并随时 destroy 连接。
 */
export class SseConnection {
  messages: SseMessage[] = [];
  retry: string | null = null;
  closed = false;
  responseHeaders: http.IncomingHttpHeaders = {};
  private req: http.ClientRequest | null = null;
  private res: http.IncomingMessage | null = null;
  private buffer = '';
  private curEvent: string | undefined;
  private curId: string | undefined;
  private dataLines: string[] = [];
  private waiters: SseWaiter[] = [];

  private constructor() {}

  static connect(pathname: string, options: SseConnectOptions = {}): Promise<SseConnection> {
    const timeoutMs = options.timeoutMs ?? 5000;
    return new Promise((resolve, reject) => {
      const conn = new SseConnection();
      let settled = false;
      let u: URL;
      try {
        u = new URL(apiUrl(pathname));
      } catch (err) {
        reject(new Error('SSE 地址无效：' + String(err)));
        return;
      }
      const mod = u.protocol === 'https:' ? https : http;
      const headers: Record<string, string> = { Accept: 'text/event-stream', 'Cache-Control': 'no-cache' };
      if (options.token !== undefined) headers['X-Session-Token'] = options.token;
      if (options.lastEventId !== undefined) headers['Last-Event-ID'] = String(options.lastEventId);

      const req = mod.request(u, { method: 'GET', headers, agent: new mod.Agent({ keepAlive: true }) }, (res) => {
        if (res.statusCode !== 200) {
          let body = '';
          res.setEncoding('utf8');
          res.on('data', (c: string) => (body += c));
          res.on('end', () => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              reject(new Error('SSE ' + pathname + ' 期望 200，实际 ' + res.statusCode + '：' + body.slice(0, 300)));
            }
          });
          return;
        }
        conn.req = req;
        conn.res = res;
        conn.responseHeaders = res.headers;
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(conn);
        }
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => conn.feed(chunk));
        res.on('error', (err: Error) => conn.failWaiters(err));
      });
      conn.req = req;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          try { req.destroy(); } catch { /* ignore */ }
          reject(new Error('SSE ' + pathname + ' 连接超时 ' + timeoutMs + 'ms'));
        }
      }, timeoutMs);
      req.on('error', (err: Error) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        } else {
          conn.failWaiters(err);
        }
      });
      req.end();
    });
  }

  private feed(chunk: string): void {
    this.buffer += chunk;
    let idx: number;
    while ((idx = this.buffer.indexOf('\n')) !== -1) {
      let line = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      this.consumeLine(line);
    }
  }

  private consumeLine(line: string): void {
    if (line === '') {
      if (this.dataLines.length === 0 && this.curEvent === undefined && this.curId === undefined) return;
      const msg: SseMessage = {
        event: this.curEvent ?? 'message',
        id: this.curId ?? '',
        data: this.dataLines.join('\n'),
      };
      this.curEvent = undefined;
      this.curId = undefined;
      this.dataLines = [];
      this.messages.push(msg);
      const snapshot = [...this.waiters];
      for (const w of snapshot) {
        if (w.predicate(msg)) {
          clearTimeout(w.timer);
          this.waiters = this.waiters.filter((x) => x !== w);
          w.resolve(msg);
        }
      }
      return;
    }
    if (line.startsWith(':')) return;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') this.curEvent = value;
    else if (field === 'id') this.curId = value;
    else if (field === 'data') this.dataLines.push(value);
    else if (field === 'retry') this.retry = value;
  }

  private failWaiters(err: Error): void {
    for (const w of this.waiters) {
      clearTimeout(w.timer);
      w.reject(err);
    }
    this.waiters = [];
  }

  waitForMessage(predicate: (m: SseMessage) => boolean, timeoutMs = 5000, label = 'SSE 消息'): Promise<SseMessage> {
    const hit = this.messages.find(predicate);
    if (hit) return Promise.resolve(hit);
    if (this.closed) return Promise.reject(new Error('SSE 连接已关闭，无法等待：' + label));
    return new Promise((resolve, reject) => {
      const w: SseWaiter = {
        predicate,
        resolve,
        reject,
        timer: setTimeout(() => {
          this.waiters = this.waiters.filter((x) => x !== w);
          reject(new Error('等待 ' + label + ' 超时 ' + timeoutMs + 'ms；已收 ' + this.messages.length + ' 条：' + this.messages.map((m) => m.event + '#' + m.id).join(',')));
        }, timeoutMs),
      };
      this.waiters.push(w);
    });
  }

  waitForMessages(predicate: (m: SseMessage) => boolean, count: number, timeoutMs = 5000, label = 'SSE 消息'): Promise<SseMessage[]> {
    const got = this.messages.filter(predicate);
    if (got.length >= count) return Promise.resolve(got.slice(0, count));
    return this.waitForMessage(() => this.messages.filter(predicate).length >= count, timeoutMs, label).then(() =>
      this.messages.filter(predicate).slice(0, count),
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try { this.res?.destroy(); } catch { /* ignore */ }
    try { this.req?.destroy(); } catch { /* ignore */ }
    this.failWaiters(new Error('SSE 连接已关闭'));
  }
}
