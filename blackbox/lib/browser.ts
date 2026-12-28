/**
 * Chromium 可执行文件解析与启动（playwright-core）。
 * 顺序：环境变量 LIDIAN_CHROMIUM → 本机 Playwright 浏览器缓存 → 清晰报错。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser } from 'playwright-core';

function versionNumber(dirName: string): number {
  const m = dirName.match(/(\d+)/);
  return m ? Number(m[1]) : -1;
}

function listChromiumDirs(root: string): string[] {
  if (!fs.existsSync(root)) return [];
  try {
    return fs
      .readdirSync(root)
      .filter((n) => n.startsWith('chromium-'))
      .sort((a, b) => versionNumber(b) - versionNumber(a));
  } catch {
    return [];
  }
}

function candidatePaths(): string[] {
  const out: string[] = [];
  const roots: string[] = [];
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) roots.push(process.env.PLAYWRIGHT_BROWSERS_PATH);

  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    roots.push(path.join(local, 'ms-playwright'));
    for (const root of roots) {
      for (const d of listChromiumDirs(root)) {
        for (const sub of ['chrome-win64', 'chrome-win']) {
          out.push(path.join(root, d, sub, 'chrome.exe'));
        }
      }
    }
  } else if (process.platform === 'darwin') {
    roots.push(path.join(os.homedir(), 'Library', 'Caches', 'ms-playwright'));
    for (const root of roots) {
      for (const d of listChromiumDirs(root)) {
        out.push(path.join(root, d, 'chrome-mac-arm64', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
        out.push(path.join(root, d, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'));
      }
    }
  } else {
    roots.push(path.join(os.homedir(), '.cache', 'ms-playwright'));
    for (const root of roots) {
      for (const d of listChromiumDirs(root)) {
        out.push(path.join(root, d, 'chrome-linux64', 'chrome'));
        out.push(path.join(root, d, 'chrome-linux', 'chrome'));
      }
    }
  }
  return out;
}

export function resolveChromiumExecutable(): string {
  const fromEnv = process.env.LIDIAN_CHROMIUM;
  if (fromEnv && fromEnv.trim()) {
    if (!fs.existsSync(fromEnv.trim())) {
      throw new Error('LIDIAN_CHROMIUM 指向的文件不存在：' + fromEnv);
    }
    return fromEnv.trim();
  }
  for (const c of candidatePaths()) {
    if (fs.existsSync(c)) return c;
  }
  throw new Error(
    '未找到 Chromium 可执行文件。请设置环境变量 LIDIAN_CHROMIUM，或在联网环境运行 npx playwright install chromium 后重试。已探测路径：' +
      candidatePaths().join(' ; '),
  );
}

export async function launchBrowser(): Promise<Browser> {
  const executablePath = resolveChromiumExecutable();
  return chromium.launch({ executablePath, headless: true });
}
