/**
 * ClawHunt 22525 黑盒浏览器验收测试（playwright-core + Chromium）。
 * 覆盖四视口：1366×768（裁判长）、1024×768 与 768×1024（线路裁判）、390×844（观众）。
 * 运行（cwd 仓库根）：npx tsx --test blackbox/tests/ui.test.ts
 * 环境变量：LIDIAN_BASE_URL 必填；LIDIAN_CHROMIUM 可选（否则自动探测 Playwright 缓存）。
 * 本文件用例串行执行、共享同一服务与数据库（进入文件时为全新种子：revision=0、scheduled）。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Browser, BrowserContext, Page } from 'playwright-core';
import { apiUrl, login, request } from '../lib/http.ts';
import { launchBrowser } from '../lib/browser.ts';

const EVENT = 'lidian-2026-12';
let browser: Browser;
let chiefToken = '';
let judge2Token = '';

interface PageObj {
  context: BrowserContext;
  page: Page;
}

async function newPage(width: number, height: number): Promise<PageObj> {
  const context = await browser.newContext({ viewport: { width, height } });
  const page = await context.newPage();
  return { context, page };
}

async function gotoLogin(page: Page): Promise<void> {
  await page.goto(apiUrl('/'), { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('[data-testid="login-username"]', { timeout: 5000 });
}

async function loginForm(page: Page, username: string, passphrase: string): Promise<void> {
  await gotoLogin(page);
  await page.locator('[data-testid="login-username"]').fill(username);
  await page.locator('[data-testid="login-passphrase"]').fill(passphrase);
  await page.locator('[data-testid="login-submit"]').click();
  await page.waitForSelector('[data-testid="role-badge"]', { timeout: 5000 });
}

async function text(page: Page, testid: string): Promise<string> {
  const loc = page.locator('[data-testid="' + testid + '"]');
  await loc.waitFor({ state: 'attached', timeout: 5000 });
  return ((await loc.textContent()) || '').trim();
}

async function waitText(page: Page, testid: string, pattern: RegExp, timeout = 6000): Promise<string> {
  await page.waitForFunction(
    (args: { sel: string; src: string; fl: string }) => {
      const el = document.querySelector('[data-testid="' + args.sel + '"]');
      return !!el && new RegExp(args.src, args.fl).test(el.textContent || '');
    },
    { sel: testid, src: pattern.source, fl: pattern.flags },
    { timeout },
  );
  return text(page, testid);
}

async function waitAnyTestId(page: Page, prefix: string, timeout = 5000): Promise<void> {
  await page.waitForFunction(
    (p: string) => Array.from(document.querySelectorAll('[data-testid]')).some((e) => (e.getAttribute('data-testid') || '').startsWith(p)),
    prefix,
    { timeout },
  );
}

async function assertNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const m = await page.evaluate(() => ({ sw: document.documentElement.scrollWidth, iw: window.innerWidth }));
  assert.ok(m.sw <= m.iw, label + '：横向溢出 document.documentElement.scrollWidth=' + m.sw + ' > window.innerWidth=' + m.iw);
}

async function mark(page: Page): Promise<string> {
  const v = 'mark-' + Math.random();
  await page.evaluate((m: string) => { (window as any).__uiReloadMarker = m; }, v);
  return v;
}

async function assertMark(page: Page, v: string, label: string): Promise<void> {
  const got = await page.evaluate(() => (window as any).__uiReloadMarker);
  assert.equal(got, v, label + '：window 标记丢失，说明发生了整页刷新/跳转');
}

async function tabUntilTestId(page: Page, matcher: (tid: string) => boolean, max = 100): Promise<string> {
  for (let i = 0; i < max; i++) {
    await page.keyboard.press('Tab');
    const tid = await page.evaluate(() => (document.activeElement && document.activeElement.getAttribute('data-testid')) || '');
    if (tid && matcher(tid)) return tid;
  }
  throw new Error('Tab 循环 ' + max + ' 次仍未聚焦到期望的 data-testid');
}

async function focusOutlineOf(page: Page): Promise<{ style: string; width: number }> {
  const o = await page.evaluate(() => {
    const el = document.activeElement as HTMLElement | null;
    if (!el) return { style: 'none', width: 0 };
    const cs = getComputedStyle(el);
    return { style: cs.outlineStyle, width: parseFloat(cs.outlineWidth || '0') };
  });
  return o;
}

async function selectByText(page: Page, testid: string, needle: string): Promise<void> {
  const val = await page.evaluate(
    (args: { sel: string; needle: string }) => {
      const el = document.querySelector('[data-testid="' + args.sel + '"]') as HTMLSelectElement | null;
      if (!el) return '';
      const hit = Array.from(el.options).find((o) => (o.textContent || '').includes(args.needle) || o.value === args.needle);
      return hit ? hit.value : '';
    },
    { sel: testid, needle },
  );
  assert.ok(val !== '', '下拉框 ' + testid + ' 中找不到选项 ' + needle);
  await page.locator('[data-testid="' + testid + '"]').selectOption(val);
}

async function state(): Promise<any> {
  const r = await request('/api/events/' + EVENT, { token: chiefToken });
  assert.equal(r.status, 200, 'GET state failed: ' + r.status);
  return r.body;
}

function attemptsOf(st: any, athleteId: string, routeId: string): any[] {
  return (st.attempts || []).filter((a: any) => a.athleteId === athleteId && a.routeId === routeId);
}

before(async () => {
  browser = await launchBrowser();
  chiefToken = (await login('chief', 'lidian-chief-2026')).token;
  judge2Token = (await login('judge-r2', 'lidian-judge-2026')).token;
});

after(async () => {
  await browser.close();
});

// ---------------------------------------------------------------------------
test('U01 1366×768 登录页键盘可完成、role-badge/live-revision、open-event 开赛且无整页刷新', async () => {
  const { context, page } = await newPage(1366, 768);
  try {
    await gotoLogin(page);

    // 可见 <label>（用户名 / 口令）
    const labels = await page.locator('label').allTextContents();
    assert.ok(labels.some((t) => t.includes('用户名')), '应有可见 label 用户名，实际 ' + JSON.stringify(labels));
    assert.ok(labels.some((t) => t.includes('口令')), '应有可见 label 口令，实际 ' + JSON.stringify(labels));

    // 纯键盘：Tab 到用户名 → 输入 → Tab 到口令 → 输入 → Tab 到提交 → Enter
    const t1 = await tabUntilTestId(page, (t) => t === 'login-username');
    assert.equal(t1, 'login-username');
    await page.keyboard.type('chief');
    await tabUntilTestId(page, (t) => t === 'login-passphrase');
    await page.keyboard.type('lidian-chief-2026');
    await tabUntilTestId(page, (t) => t === 'login-submit');
    await page.keyboard.press('Enter');
    await page.waitForSelector('[data-testid="role-badge"]', { timeout: 5000 });

    const role = await text(page, 'role-badge');
    assert.ok(role.includes('裁判长'), '登录后 role-badge 应为 裁判长，实际 ' + role);

    const lr0 = await text(page, 'live-revision');
    assert.ok(/修订\s*[:：]?\s*0\b/.test(lr0) || lr0.includes('修订 0'), '初始 live-revision 应含 修订 0，实际 ' + lr0);

    // 页面内写 window 标记，随后开赛不应整页刷新
    const mk = await mark(page);
    await page.locator('[data-testid="open-event"]').click();
    await waitText(page, 'live-revision', /修订\s*1(?!\d)/, 6000);
    await assertMark(page, mk, 'open-event 之后');
    const st = await state();
    assert.equal(st.status, 'open', '点击 open-event 后状态应为 open');
    assert.equal(st.revision, 1, '点击 open-event 后 revision 应 1');

    await assertNoHorizontalOverflow(page, '1366×768 裁判长页');
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------------------
test('U02 1024×768 线路裁判 judge-r1：只看到 R1；到区→entry-status/live-region；≥48；焦点；完攀锁定；无溢出', async () => {
  const { context, page } = await newPage(1024, 768);
  try {
    await loginForm(page, 'judge-r1', 'lidian-judge-2026');
    const role = await text(page, 'role-badge');
    assert.ok(role.includes('线路裁判'), 'role-badge 应为 线路裁判，实际 ' + role);

    await page.waitForSelector('[data-testid="judge-route"]', { timeout: 5000 });
    const routeOptionTexts = (await page.evaluate(() => {
      const el = document.querySelector('[data-testid="judge-route"]') as HTMLSelectElement;
      return Array.from(el.options).map((o) => (o.textContent || '').trim()).filter((t) => t.length > 0);
    })).filter((t: string) => t !== '');
    assert.ok(routeOptionTexts.length > 0, 'judge-route 应有选项');
    assert.ok(routeOptionTexts.every((t: string) => t.includes('R1')), 'judge-r1 的 judge-route 只应含 R1，实际 ' + JSON.stringify(routeOptionTexts));
    assert.equal(new Set(routeOptionTexts).size, 1, 'judge-route 只应包含一个分配线路选项');

    await selectByText(page, 'judge-route', 'R1');
    await selectByText(page, 'judge-athlete', 'A03');

    // 三按钮文案与尺寸
    const texts: string[] = [];
    for (const id of ['kind-miss', 'kind-zone', 'kind-top']) {
      texts.push(await text(page, id));
      const box = await page.locator('[data-testid="' + id + '"]').boundingBox();
      assert.ok(box, id + ' 应有包围盒');
      assert.ok(box!.width >= 48 && box!.height >= 48, id + ' 包围盒必须 ≥48×48，实际 ' + box!.width + '×' + box!.height);
    }
    assert.ok(texts[0].includes('未到区') && texts[1].includes('到区') && texts[2].includes('完攀'), 'kind-* 文案必须 未到区/到区/完攀，实际 ' + JSON.stringify(texts));

    // takep focus via Tab and check visible focus outline
    const focused = await tabUntilTestId(page, (t) => t.startsWith('kind-'));
    const fo = await focusOutlineOf(page);
    assert.notEqual(fo.style, 'none', 'focus 后 outlineStyle 必须非 none（' + focused + '）');
    assert.ok(fo.width >= 2, 'focus 后 outlineWidth 必须 ≥2px，实际 ' + fo.width);

    // live-region 的 aria-live 语义
    const lr = page.locator('[data-testid="live-region"]');
    assert.equal(await lr.getAttribute('aria-live'), 'polite', 'live-region 必须 aria-live="polite"');
    assert.equal(await lr.getAttribute('role'), 'status', 'live-region 必须 role="status"');
    const beforeLive = (await lr.textContent()) || '';

    // 点「到区」→ entry-status 含 A03 R1 到区 与 第 1 次
    await page.locator('[data-testid="kind-zone"]').click();
    const es = await waitText(page, 'entry-status', /A03/, 5000);
    assert.ok(es.includes('A03'), 'entry-status 必须含 A03，实际 ' + es);
    assert.ok(es.includes('R1'), 'entry-status 必须含 R1，实际 ' + es);
    assert.ok(es.includes('到区'), 'entry-status 必须含 到区，实际 ' + es);
    assert.ok(/第\s*1\s*次/.test(es), 'entry-status 必须含 第 1 次，实际 ' + es);

    await page.waitForFunction((prev: string) => {
      const el = document.querySelector('[data-testid="live-region"]');
      return !!el && (el.textContent || '') !== prev && (el.textContent || '').trim().length > 0;
    }, beforeLive, { timeout: 5000 });

    // 点「完攀」→ route-locked 出现且三按钮 disabled
    await page.locator('[data-testid="kind-top"]').click();
    await page.waitForSelector('[data-testid="route-locked"]', { timeout: 5000 });
    const lockedText = await text(page, 'route-locked');
    assert.ok(lockedText.includes('已完攀，已锁定'), 'route-locked 文案应为 已完攀，已锁定，实际 ' + lockedText);
    for (const id of ['kind-miss', 'kind-zone', 'kind-top']) {
      assert.equal(await page.locator('[data-testid="' + id + '"]').isDisabled(), true, id + ' 完攀后必须 disabled');
    }

    await assertNoHorizontalOverflow(page, '1024×768 线路裁判页');
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------------------
test('U03 768×1024 竖屏线路裁判：同一流程（A04）、无横向溢出、≥48、焦点、锁定', async () => {
  const { context, page } = await newPage(768, 1024);
  try {
    await loginForm(page, 'judge-r1', 'lidian-judge-2026');
    await page.waitForSelector('[data-testid="judge-route"]', { timeout: 5000 });
    await selectByText(page, 'judge-route', 'R1');
    await selectByText(page, 'judge-athlete', 'A04');

    for (const id of ['kind-miss', 'kind-zone', 'kind-top']) {
      const box = await page.locator('[data-testid="' + id + '"]').boundingBox();
      assert.ok(box && box.width >= 48 && box.height >= 48, '768×1024 ' + id + ' 包围盒必须 ≥48×48，实际 ' + JSON.stringify(box));
    }
    const focused = await tabUntilTestId(page, (t) => t.startsWith('kind-'));
    const fo = await focusOutlineOf(page);
    assert.notEqual(fo.style, 'none', '768×1024 focus outlineStyle non-none');
    assert.ok(fo.width >= 2, '768×1024 outlineWidth ≥2，实际 ' + fo.width);

    await page.locator('[data-testid="kind-zone"]').click();
    const es = await waitText(page, 'entry-status', /A04/, 5000);
    assert.ok(es.includes('R1') && es.includes('到区') && /第\s*1\s*次/.test(es), '768×1024 entry-status 必须含 A04 R1 到区 第 1 次，实际 ' + es);

    await page.locator('[data-testid="kind-top"]').click();
    await page.waitForSelector('[data-testid="route-locked"]', { timeout: 5000 });
    assert.equal(await page.locator('[data-testid="kind-top"]').isDisabled(), true, '768×1024 完攀后 kind-top disabled');
    await assertNoHorizontalOverflow(page, '768×1024 线路裁判页');
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------------------
test('U04 裁判长实时更新：judge-r2 经 API 记 A05 R2 到区后，chief 页 6 秒内 zones-A05 变 1（SSE）', async () => {
  const { context, page } = await newPage(1366, 768);
  try {
    await loginForm(page, 'chief', 'lidian-chief-2026');
    await page.waitForSelector('[data-testid="ranking-table"]', { timeout: 5000 });

    const st0 = await state();
    assert.equal(attemptsOf(st0, 'A05', 'R2').length, 0, '前置：A05 R2 尚无尝试');
    const z0 = await text(page, 'zones-A05');
    assert.equal(z0.trim(), '0', '初始 zones-A05 应为 0，实际 ' + z0);

    const mk = await mark(page);
    const r = await attemptApi(judge2Token, 'A05', 'R2', 'zone', st0.revision, 'ui-realtime-a05');
    assert.equal(r.status, 201, 'API 记 A05 R2 到区应 201，实际 ' + r.status + ' ' + JSON.stringify(r.body).slice(0, 200));

    await waitText(page, 'zones-A05', /^\s*1\s*$/, 6000);
    await assertMark(page, mk, 'chief 实时更新后');
    assert.equal((await text(page, 'attempts-A05')).trim(), '1', 'attempts-A05 应为 1');
    const liveRev = await text(page, 'live-revision');
    assert.ok(liveRev.includes(String(st0.revision + 1)), 'live-revision 应显示新 revision ' + (st0.revision + 1) + '，实际 ' + liveRev);
    await assertNoHorizontalOverflow(page, '1366×768 裁判长实时页');
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------------------
test('U05 390×844 观众手机：未公示 not-published 无行；公示后 6 秒内 public-row-A01 与 public-revision 出现；只请求 /api/public/*', async () => {
  const { context, page } = await newPage(390, 844);
  const apiRequests: string[] = [];
  page.on('request', (req) => {
    const u = req.url();
    if (u.includes('/api/')) apiRequests.push(u);
  });
  try {
    await page.goto(apiUrl('/board'), { waitUntil: 'domcontentloaded' });
    await page.waitForSelector('[data-testid="not-published"]', { timeout: 5000 });
    const np = await text(page, 'not-published');
    assert.ok(np.includes('尚未公示'), 'not-published 文案应为 尚未公示，实际 ' + np);
    assert.equal(await page.locator('[data-testid^="public-row-"]').count(), 0, '未公示时不得出现任何 public-row-* 行');

    // 只允许 /api/public/* 请求
    assert.ok(apiRequests.length > 0, '观众页应有 /api/public/* 请求');
    assert.ok(apiRequests.every((u) => new URL(u).pathname.startsWith('/api/public/')), '观众页只允许 /api/public/* 请求，实际 ' + JSON.stringify(apiRequests.slice(0, 20)));
    assert.ok(!apiRequests.some((u) => u.includes('/api/events')), '观众页不得请求 /api/events');

    const st = await state();
    const mk = await mark(page);
    const pub = await request('/api/events/' + EVENT + '/publish', { method: 'POST', token: chiefToken, body: { expectedRevision: st.revision } });
    assert.equal(pub.status, 200, 'chief API publish 应 200，实际 ' + pub.status + ' ' + JSON.stringify(pub.body).slice(0, 200));

    await page.waitForSelector('[data-testid="public-row-A01"]', { timeout: 6000 });
    await assertMark(page, mk, '观众公示更新后');
    const pr = await text(page, 'public-revision');
    assert.ok(pr.includes('公示版'), 'public-revision 应含 公示版，实际 ' + pr);
    assert.ok(pr.includes(String(pub.body.publishedRevision)), 'public-revision 应含 ' + pub.body.publishedRevision + '，实际 ' + pr);
    const rows = await page.locator('[data-testid^="public-row-"]').count();
    assert.equal(rows, 12, '公示后应有 12 条 public-row-*，实际 ' + rows);
    assert.equal(await page.locator('[data-testid="not-published"]').count(), 0, '已公示后 not-published 不应出现');
    assert.ok(apiRequests.every((u) => new URL(u).pathname.startsWith('/api/public/')), '公示后仍只允许 /api/public/* 请求');
    await assertNoHorizontalOverflow(page, '390×844 观众页');
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------------------
test('U06 离线待同步（judge-r2 页）：离线点未到区 → 待同步 1 → 恢复在线 → 待同步 0 且 A11 R2 恰 1 条 miss', async () => {
  const { context, page } = await newPage(1024, 768);
  try {
    await loginForm(page, 'judge-r2', 'lidian-judge-2026');
    await page.waitForSelector('[data-testid="judge-route"]', { timeout: 5000 });
    const routeTexts = (await page.evaluate(() => {
      const el = document.querySelector('[data-testid="judge-route"]') as HTMLSelectElement;
      return Array.from(el.options).map((o) => (o.textContent || '').trim()).filter((t) => t.length > 0);
    })).filter((t: string) => t !== '');
    assert.ok(routeTexts.every((t: string) => t.includes('R2')), 'judge-r2 只能看到 R2，实际 ' + JSON.stringify(routeTexts));

    await selectByText(page, 'judge-route', 'R2');
    await selectByText(page, 'judge-athlete', 'A11');

    const before = await state();
    assert.equal(attemptsOf(before, 'A11', 'R2').length, 0, '前置：A11 R2 无尝试');

    await context.setOffline(true);
    await page.locator('[data-testid="kind-miss"]').click();
    await waitText(page, 'pending-count', /待同步\s*1/, 3000);

    await context.setOffline(false);
    await waitText(page, 'pending-count', /待同步\s*0/, 8000);

    const after = await state();
    const gap = attemptsOf(after, 'A11', 'R2').filter((a: any) => a.kind === 'miss' && a.status === 'valid');
    assert.equal(gap.length, 1, '恢复在线后 A11 R2 应恰好新增 1 条有效未到区尝试，实际 ' + gap.length);
    assert.equal(gap[0].recordedBy, 'judge-r2', '该尝试 recordedBy 应为 judge-r2');
    assert.equal(after.revision, before.revision + 1, '同步成功只让 revision +1，实际 ' + before.revision + '→' + after.revision);
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------------------
test('U07 键盘操作：裁判长快速记分区 Tab 聚焦 chief-kind-* 焦点可见，Enter 成功记分', async () => {
  const { context, page } = await newPage(1366, 768);
  try {
    await loginForm(page, 'chief', 'lidian-chief-2026');
    await page.waitForSelector('[data-testid="chief-athlete"]', { timeout: 5000 });

    await selectByText(page, 'chief-athlete', 'A06');
    await selectByText(page, 'chief-route', 'R4');

    const beforeEntry = (await page.locator('[data-testid="chief-entry-status"]').textContent()) || '';
    const focused = await tabUntilTestId(page, (t) => t.startsWith('chief-kind-'));
    const fo = await focusOutlineOf(page);
    assert.notEqual(fo.style, 'none', 'chief-kind-* focus 后 outlineStyle 必须非 none（' + focused + '）');
    assert.ok(fo.width >= 2, 'chief-kind-* focus 后 outlineWidth 必须 ≥2px，实际 ' + fo.width);

    await page.keyboard.press('Enter');
    await page.waitForFunction(
      (prev: string) => {
        const el = document.querySelector('[data-testid="chief-entry-status"]');
        return !!el && (el.textContent || '') !== prev && (el.textContent || '').trim().length > 0;
      },
      beforeEntry,
      { timeout: 5000 },
    );
    const es = (await page.locator('[data-testid="chief-entry-status"]').textContent()) || '';
    assert.ok(es.includes('A06'), 'chief-entry-status 应含 A06，实际 ' + es);

    const st = await state();
    const added = attemptsOf(st, 'A06', 'R4');
    assert.equal(added.length, 1, 'Enter 记分后 A06 R4 应有 1 条尝试，实际 ' + added.length);
    assert.equal(added[0].kind, focused.replace('chief-kind-', ''), '记录的 kind 应等于聚焦的 chief-kind 按钮：' + focused);
    await assertNoHorizontalOverflow(page, '1366×768 裁判长键盘记分页');
  } finally {
    await context.close();
  }
});

// ---------------------------------------------------------------------------
test('U08 四视口横向溢出统一巡检（1366×768 / 1024×768 / 768×1024 / 390×844）', async () => {
  for (const [w, h] of [[1366, 768], [1024, 768], [768, 1024], [390, 844]] as Array<[number, number]>) {
    const { context, page } = await newPage(w, h);
    try {
      await gotoLogin(page);
      await assertNoHorizontalOverflow(page, w + '×' + h + ' 登录页');
      await page.goto(apiUrl('/board'), { waitUntil: 'domcontentloaded' });
      await page.waitForSelector('[data-testid="spectator-board"]', { timeout: 5000 });
      await assertNoHorizontalOverflow(page, w + '×' + h + ' 观众榜');
    } finally {
      await context.close();
    }
  }
});

async function attemptApi(token: string, athleteId: string, routeId: string, kind: string, expectedRevision: number, keyPrefix: string) {
  return request('/api/events/' + EVENT + '/attempts', {
    method: 'POST',
    token,
    body: { athleteId, routeId, kind, expectedRevision, idempotencyKey: keyPrefix + '-' + Math.random().toString(36).slice(2) + '-' + Date.now() },
  });
}
