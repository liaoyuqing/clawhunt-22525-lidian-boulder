// 统一的 HTTP 错误类型与响应工具（中文注释）。
import type { Response } from 'express';

export class HttpError extends Error {
  status: number;
  code: string;
  extra?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, extra?: Record<string, unknown>) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

export function fail(status: number, code: string, message: string, extra?: Record<string, unknown>): never {
  throw new HttpError(status, code, message, extra);
}

export function sendHttpError(res: Response, err: HttpError): void {
  const error: Record<string, unknown> = { code: err.code, message: err.message };
  if (err.extra) {
    for (const key of Object.keys(err.extra)) error[key] = err.extra[key];
  }
  const body: Record<string, unknown> = { error };
  if (err.extra && err.extra.currentRevision !== undefined) body.currentRevision = err.extra.currentRevision;
  res.status(err.status).json(body);
}
