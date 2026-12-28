/**
 * ClawHunt 22525 黑盒 API 验收测试。
 *
 * 只通过 HTTP 与 SSE 观察被测服务；依据 dossier/CONTRACT.md 的字面契约。
 * 运行（cwd 仓库根）：npx tsx --test blackbox/tests/api.test.ts
 * 环境变量 LIDIAN_BASE_URL 必填。同一文件内用例按顺序串行、共享同一数据库。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  request,
  login,
  newKey,
  errorCode,
  sleep,
  SseConnection,
  type HttpResponse,
} from '../lib/http.ts';
import { computeRanking, normalizeRanking, rankingOf, rankingText, ATHLETE_IDS, type RankingRow } from '../lib/model.ts';

const EVENT = 'lidian-2026-12';

// 模块级共享状态：本文件用例按声明顺序串行执行，共享同一服务与数据库。
let rev = 0;
let chiefToken = '';
let judge1Token = '';
let judge2Token = '';
let judge3Token = '';
let judge4Token = '';
let savedIdemKey = '';
let savedIdemAttemptId = '';

function expectStatus(res: HttpResponse, status: number, label: string): void {
  assert.equal(
    res.status,
    status,
    label + '：期望 HTTP ' + status + '，实际 ' + res.status + '，body=' + JSON.stringify(res.body).slice(0, 800),
  );
}

function expectError(res: HttpResponse, status: number, code: string, label: string): void {
  expectStatus(res, status, label);
  assert.equal(
    errorCode(res),
    code,
    label + '：期望错误码 ' + code + '，实际 ' + JSON.stringify(res.body).slice(0, 500),
  );
  assert.ok(res.body && res.body.error && typeof res.body.error.message === 'string', label + '：缺少 error.message');
}

function assertRankingEquals(actual: any[], expected: any[], label: string): void {
  assert.deepEqual(
    normalizeRanking(actual),
    expected.map((r: any) => ({ rank: r.rank, athleteId: r.athleteId, tops: r.tops, zones: r.zones, attempts: r.attempts })),
    label + '\n  实际: ' + rankingText(actual) + '\n  期望: ' + rankingText(expected),
  );
}

function assertRankingShape(ranking: any[], label: string): void {
  assert.ok(Array.isArray(ranking), label + '：ranking 必须是数组');
  assert.equal(ranking.length, 12, label + '：ranking 必须固定 12 行，实际 ' + ranking.length);
  const ids = ranking.map((r) => r.athleteId);
  assert.equal(new Set(ids).size, 12, label + '：athleteId 必须 12 个互不相同');
  assert.deepEqual([...ids].sort(), ATHLETE_IDS, label + '：athleteId 集合必须是 A01–A12');
  assert.deepEqual(
    ranking.map((r) => r.rank),
    [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
    label + '：rank 必须为 1..12 连续整数（按返回顺序）',
  );
  for (const r of ranking) {
    for (const f of ['tops', 'zones', 'attempts']) {
      assert.ok(Number.isInteger(r[f]) && r[f] >= 0, label + '：' + r.athleteId + '.' + f + ' 必须是非负整数，实际 ' + r[f]);
    }
    assert.ok(r.tops <= r.zones, label + '：' + r.athleteId + ' tops 不得超过 zones（top 计入 zones）');
  }
  // 排序不变量：tops 降序 → zones 降序 → attempts 升序 → athleteId 升序
  for (let i = 1; i < ranking.length; i++) {
    const a = ranking[i - 1];
    const b = ranking[i];
    const ordered =
      a.tops > b.tops ||
      (a.tops === b.tops && a.zones > b.zones) ||
      (a.tops === b.tops && a.zones === b.zones && a.attempts < b.attempts) ||
      (a.tops === b.tops && a.zones === b.zones && a.attempts === b.attempts && a.athleteId < b.athleteId);
    assert.ok(ordered, label + '：排序第 ' + i + ' 与第 ' + (i + 1) + ' 行违反排序口径：' + JSON.stringify(a) + ' / ' + JSON.stringify(b));
  }
}

function assertAttemptsSorted(attempts: any[], label: string): void {
  for (let i = 1; i < attempts.length; i++) {
    const a = attempts[i - 1];
    const b = attempts[i];
    const order = a.athleteId === b.athleteId ? (a.routeId === b.routeId ? a.seq - b.seq : a.routeId.localeCompare(b.routeId)) : a.athleteId.localeCompare(b.athleteId);
    assert.ok(order <= 0, label + '：attempts 未按 athleteId, routeId, seq 升序：' + JSON.stringify(a) + ' / ' + JSON.stringify(b));
  }
}

async function readState(token = chiefToken): Promise<any> {
  const res = await request('/api/events/' + EVENT, { token });
  expectStatus(res, 200, 'GET 工作版');
  return res.body;
}

interface AttemptOpts {
  token?: string;
  expectedRevision?: number;
  key?: string;
}

function makeAttemptBody(athleteId: string, routeId: string, kind: string, opts: AttemptOpts = {}): Record<string, unknown> {
  return {
    athleteId,
    routeId,
    kind,
    expectedRevision: opts.expectedRevision === undefined ? rev : opts.expectedRevision,
    idempotencyKey: opts.key ?? newKey('api'),
  };
}

async function attempt(a: string, r: string, k: string, opts: AttemptOpts = {}) {
  return request('/api/events/' + EVENT + '/attempts', {
    method: 'POST',
    token: opts.token ?? chiefToken,
    body: makeAttemptBody(a, r, k, opts),
  });
}

async function attemptOk(a: string, r: string, k: string, opts: AttemptOpts = {}): Promise<any> {
  const res = await attempt(a, r, k, opts);
  expectStatus(res, 201, '新增尝试 ' + a + ' ' + r + ' ' + k);
  assert.equal(res.body.deduplicated, false, '新增尝试 ' + a + ' ' + r + ' ' + k + '：deduplicated 应为 false');
  assert.equal(res.body.revision, rev + 1, '新增尝试后 revision 应 +1');
  rev = res.body.revision;
  return res.body;
}

async function voidReq(attemptId: string, reason: string, opts: { token?: string; expectedRevision?: number } = {}) {
  return request('/api/events/' + EVENT + '/attempts/' + encodeURIComponent(attemptId) + '/void', {
    method: 'POST',
    token: opts.token ?? chiefToken,
    body: { reason, expectedRevision: opts.expectedRevision === undefined ? rev : opts.expectedRevision },
  });
}

async function restoreReq(attemptId: string, reason: string, opts: { token?: string; expectedRevision?: number } = {}) {
  return request('/api/events/' + EVENT + '/attempts/' + encodeURIComponent(attemptId) + '/restore', {
    method: 'POST',
    token: opts.token ?? chiefToken,
    body: { reason, expectedRevision: opts.expectedRevision === undefined ? rev : opts.expectedRevision },
  });
}

function p95(values: number[]): number {
  const s = [...values].sort((a, b) => a - b);
  return s[Math.ceil(0.95 * s.length) - 1];
}

function assertCsvMatches(csv: string, ranking: any[], label: string): void {
  assert.ok(csv.length > 0, label + '：CSV 为空');
  assert.ok(!csv.startsWith('\uFEFF'), label + '：CSV 不得有 BOM');
  assert.ok(csv.endsWith('\n'), label + '：CSV 必须以 LF 结尾');
  assert.ok(!csv.includes('\r'), label + '：CSV 必须只用 LF 换行（发现 CR）');
  const lines = csv.slice(0, -1).split('\n');
  assert.equal(lines[0], 'rank,athleteId,tops,zones,attempts', label + '：CSV 表头不符，实际 ' + lines[0]);
  assert.equal(lines.length, 13, label + '：CSV 必须有表头 + 12 行，实际 ' + lines.length + ' 行');
  const expected = normalizeRanking(ranking).map((r) => [r.rank, r.athleteId, r.tops, r.zones, r.attempts].join(','));
  assert.deepEqual(lines.slice(1), expected, label + '：CSV 行与同一时刻 ranking 不一致');
}

// ---------------------------------------------------------------------------
// 01 健康检查 / 初始工作版 / 登录
// ---------------------------------------------------------------------------
test('01 health 健康检查与初始工作版', async () => {
  const h = await request('/api/health');
  expectStatus(h, 200, 'GET /api/health');
  assert.equal(h.body.ok, true, 'health.ok 必须为 true');
  assert.equal(h.body.db, true, 'health.db 必须为 true（需实际探测 MongoDB）');
  assert.equal(h.body.service, 'lidian-boulder', 'health.service 必须为 lidian-boulder');

  // 初始公开榜：尚未公示
  const board = await request('/api/public/events/' + EVENT + '/board');
  expectStatus(board, 200, 'GET public board');
  assert.equal(board.body.published, false, '尚未公示时必须 published:false');
  assert.deepEqual(board.body.ranking, [], '尚未公示时 public ranking 必须为空数组');
  assert.equal(board.body.event && board.body.event.id, EVENT, 'public board event.id 必须存在');
  assert.ok(!('attempts' in board.body), '尚未公示的 public board 不得含 attempts');

  // 五个种子账号均可登录
  const accounts: Array<[string, string, string]> = [
    ['chief', 'lidian-chief-2026', 'chief'],
    ['judge-r1', 'lidian-judge-2026', 'judge'],
    ['judge-r2', 'lidian-judge-2026', 'judge'],
    ['judge-r3', 'lidian-judge-2026', 'judge'],
    ['judge-r4', 'lidian-judge-2026', 'judge'],
  ];
  const sessions: Record<string, any> = {};
  for (const [u, pw, role] of accounts) {
    const ses = await login(u, pw);
    sessions[u] = ses;
    assert.equal(typeof ses.token, 'string', u + ' token 必须是字符串');
    assert.ok(ses.token.length > 0, u + ' token 不能为空');
    assert.equal(ses.user.role, role, u + ' 的 role 应为 ' + role);
    assert.equal(ses.user.username, u, u + ' 的 username 回显');
    assert.ok(typeof ses.user.displayName === 'string' && ses.user.displayName.length > 0, u + ' 需有 displayName');
    assert.ok(Array.isArray(ses.user.assignedRoutes), u + ' assignedRoutes 必须是数组');
  }
  chiefToken = sessions.chief.token;
  judge1Token = sessions['judge-r1'].token;
  judge2Token = sessions['judge-r2'].token;
  judge3Token = sessions['judge-r3'].token;
  judge4Token = sessions['judge-r4'].token;
  assert.deepEqual([...sessions['judge-r1'].user.assignedRoutes].sort(), ['R1'], 'judge-r1 assignedRoutes 仅 R1');
  assert.deepEqual([...sessions['judge-r2'].user.assignedRoutes].sort(), ['R2'], 'judge-r2 assignedRoutes 仅 R2');

  // 初始工作版状态
  const st = await readState(chiefToken);
  assert.equal(st.revision, 0, '种子初始 revision 必须 0，实际 ' + st.revision);
  assert.equal(st.status, 'scheduled', '种子初始 status 必须 scheduled');
  assert.equal(st.finalized, false, '种子初始 finalized 必须 false');
  assert.equal(st.publishedRevision, null, '种子初始 publishedRevision 必须 null');
  assert.ok(Array.isArray(st.attempts) && st.attempts.length === 0, '初始 attempts 必须空');
  assert.ok(Array.isArray(st.audits) && st.audits.length === 0, '初始 audits 必须空');
  assert.equal(st.event.id, EVENT, 'event.id 必须 lidian-2026-12');
  assert.ok(typeof st.event.title === 'string' && st.event.title.length > 0, 'event.title 非空');
  assert.equal(st.event.status, 'scheduled');
  assert.equal(st.event.revision, 0);
  assertRankingShape(st.ranking, '初始 ranking');
  for (const r of st.ranking) {
    assert.equal(r.tops, 0, '初始 ' + r.athleteId + ' tops 应为 0');
    assert.equal(r.zones, 0, '初始 ' + r.athleteId + ' zones 应为 0');
    assert.equal(r.attempts, 0, '初始 ' + r.athleteId + ' attempts 应为 0');
  }
  assert.deepEqual(st.ranking.map((r: any) => r.athleteId), ATHLETE_IDS, '全 0 时按 athleteId 升序 A01..A12');
  assert.equal(st.athletes.length, 12, 'athletes 必须 12 名');
  assert.equal(new Set(st.routes.map((r: any) => r.routeId)).size, 4, 'chief 视图 routes 必须 4 条');
  rev = st.revision;
});

test('02 登录失败：401 INVALID_CREDENTIALS 且不改变状态', async () => {
  const wrongPw = await request('/api/login', { method: 'POST', body: { username: 'chief', passphrase: 'wrong-pass' } });
  expectError(wrongPw, 401, 'INVALID_CREDENTIALS', '错误口令登录');

  const wrongUser = await request('/api/login', { method: 'POST', body: { username: 'nobody-here', passphrase: 'lidian-chief-2026' } });
  expectError(wrongUser, 401, 'INVALID_CREDENTIALS', '不存在用户登录');

  const missing = await request('/api/login', { method: 'POST', body: { username: 'chief' } });
  assert.ok(missing.status === 400 || missing.status === 401, '缺少 passphrase 必须 4xx，实际 ' + missing.status);
  assert.ok(missing.body && missing.body.error && typeof missing.body.error.code === 'string', '登录失败必须有 error.code');

  const st = await readState(chiefToken);
  assert.equal(st.revision, 0, '登录失败不得改变 revision');
  assert.equal(st.attempts.length, 0, '登录失败不得产生尝试');
});

test('03 未认证 401 与未知赛事 404', async () => {
  const noToken = await request('/api/events/' + EVENT);
  expectError(noToken, 401, 'UNAUTHENTICATED', '无令牌读工作版');

  const badToken = await request('/api/events/' + EVENT, { token: 'not-a-valid-token' });
  expectError(badToken, 401, 'UNAUTHENTICATED', '无效令牌读工作版');

  const noTokenWrite = await request('/api/events/' + EVENT + '/attempts', {
    method: 'POST',
    body: { athleteId: 'A01', routeId: 'R1', kind: 'miss', expectedRevision: 0, idempotencyKey: newKey('unauth') },
  });
  expectError(noTokenWrite, 401, 'UNAUTHENTICATED', '无令牌写尝试');

  const noTokenOpen = await request('/api/events/' + EVENT + '/open', { method: 'POST', body: { expectedRevision: 0 } });
  expectError(noTokenOpen, 401, 'UNAUTHENTICATED', '无令牌开赛');

  const noTokenCsv = await request('/api/events/' + EVENT + '/export.csv');
  expectError(noTokenCsv, 401, 'UNAUTHENTICATED', '无令牌取 CSV');

  const unknown = await request('/api/events/no-such-event', { token: chiefToken });
  expectError(unknown, 404, 'NOT_FOUND', '未知赛事');

  // 无令牌 SSE 应被拒（非 200）
  await assert.rejects(
    SseConnection.connect('/api/events/' + EVENT + '/stream', { timeoutMs: 2000 }),
    (err: any) => /期望 200，实际 401/.test(String(err)),
    '无令牌工作版 SSE 必须 401',
  );

  // 公共榜不需要令牌
  const pub = await request('/api/public/events/' + EVENT + '/board');
  expectStatus(pub, 200, '公开榜无需令牌');

  const st = await readState(chiefToken);
  assert.equal(st.revision, 0, '未认证调用不得改变状态');
});

test('04 judge 读取隔离：只含分配线路，ranking=[]，audits=[]', async () => {
  for (const [tok, route] of [
    [judge1Token, 'R1'],
    [judge2Token, 'R2'],
    [judge3Token, 'R3'],
    [judge4Token, 'R4'],
  ] as Array<[string, string]>) {
    const res = await request('/api/events/' + EVENT, { token: tok });
    expectStatus(res, 200, 'judge ' + route + ' GET 工作版');
    assert.deepEqual(res.body.routes.map((r: any) => r.routeId), [route], 'judge ' + route + ' 只应看到分配线路');
    assert.deepEqual(res.body.attempts, [], 'judge ' + route + ' 初始 attempts 为空');
    assert.deepEqual(res.body.ranking, [], 'judge 视图 ranking 必须 []');
    assert.deepEqual(res.body.audits, [], 'judge 视图 audits 必须 []');
  }
  const chief = await readState(chiefToken);
  assert.equal(chief.routes.length, 4, 'chief 应看到 4 条线路');
  assert.equal(chief.ranking.length, 12, 'chief 应看到 12 行 ranking');
});

// ---------------------------------------------------------------------------
// 05 开赛与开赛前守卫
// ---------------------------------------------------------------------------
test('05 开赛：开赛前写尝试 EVENT_NOT_OPEN；仅 chief；状态机与版本', async () => {
  assert.equal(rev, 0, '开赛测试开始前 revision 应为 0');

  // judge 不能开赛
  const judgeOpen = await request('/api/events/' + EVENT + '/open', { method: 'POST', token: judge1Token, body: { expectedRevision: 0 } });
  expectError(judgeOpen, 403, 'FORBIDDEN', 'judge 开赛');

  // 开赛前记分 → EVENT_NOT_OPEN（即使 expectedRevision 正确）
  const early = await attempt('A01', 'R1', 'zone', { expectedRevision: 0, key: newKey('early') });
  expectError(early, 409, 'EVENT_NOT_OPEN', '开赛前记分');

  // 开赛的 expectedRevision 过期 → REVISION_CONFLICT 且带 currentRevision
  const staleOpen = await request('/api/events/' + EVENT + '/open', { method: 'POST', token: chiefToken, body: { expectedRevision: 99 } });
  expectError(staleOpen, 409, 'REVISION_CONFLICT', '开赛 stale expectedRevision');
  assert.equal(staleOpen.body.error.currentRevision, 0, 'REVISION_CONFLICT 必须带 currentRevision=0');

  const before = await readState();
  assert.equal(before.status, 'scheduled', '上述失败调用后仍应 scheduled');
  assert.equal(before.revision, 0, '上述失败调用后 revision 仍 0');
  assert.equal(before.attempts.length, 0, '上述失败调用后无 attempts');

  const opened = await request('/api/events/' + EVENT + '/open', { method: 'POST', token: chiefToken, body: { expectedRevision: 0 } });
  expectStatus(opened, 200, 'chief 开赛');
  assert.equal(opened.body.revision, 1, '开赛后 revision 应为 1');
  assert.equal(opened.body.status, 'open', '开赛后 status 应为 open');
  rev = 1;

  const st = await readState();
  assert.equal(st.status, 'open');
  assert.equal(st.revision, 1);
  assert.equal(st.finalized, false);

  // 再次开赛 → INVALID_STATE
  const again = await request('/api/events/' + EVENT + '/open', { method: 'POST', token: chiefToken, body: { expectedRevision: 1 } });
  expectError(again, 409, 'INVALID_STATE', '已开赛后再次开赛');

  // 开赛后 judge 对 chief 专属写接口 → 403
  for (const [path, body] of [
    ['/api/events/' + EVENT + '/publish', { expectedRevision: 1 }],
    ['/api/events/' + EVENT + '/finalize', { expectedRevision: 1 }],
    ['/api/events/' + EVENT + '/open', { expectedRevision: 1 }],
  ] as Array<[string, any]>) {
    const r = await request(path, { method: 'POST', token: judge1Token, body });
    expectError(r, 403, 'FORBIDDEN', 'judge ' + path);
  }
  assert.equal((await readState()).revision, 1, 'judge 越权调用不得改变 revision');
});

test('06 新增尝试字段校验：非法枚举/缺字段 → 400 VALIDATION_ERROR 且无副作用', async () => {
  const cases: Array<[string, any]> = [
    ['athleteId 越界', { athleteId: 'A13', routeId: 'R1', kind: 'miss', expectedRevision: rev, idempotencyKey: newKey('v1') }],
    ['routeId 越界', { athleteId: 'A01', routeId: 'R9', kind: 'miss', expectedRevision: rev, idempotencyKey: newKey('v2') }],
    ['kind 非法', { athleteId: 'A01', routeId: 'R1', kind: 'bogus', expectedRevision: rev, idempotencyKey: newKey('v3') }],
    ['缺 idempotencyKey', { athleteId: 'A01', routeId: 'R1', kind: 'miss', expectedRevision: rev }],
    ['idempotencyKey 过短', { athleteId: 'A01', routeId: 'R1', kind: 'miss', expectedRevision: rev, idempotencyKey: 'abc' }],
    ['idempotencyKey 非法字符', { athleteId: 'A01', routeId: 'R1', kind: 'miss', expectedRevision: rev, idempotencyKey: 'bad key!@#$' }],
    ['缺 expectedRevision', { athleteId: 'A01', routeId: 'R1', kind: 'miss', idempotencyKey: newKey('v4') }],
  ];
  for (const [label, body] of cases) {
    const r = await request('/api/events/' + EVENT + '/attempts', { method: 'POST', token: chiefToken, body });
    expectError(r, 400, 'VALIDATION_ERROR', '字段校验：' + label);
  }
  const st = await readState();
  assert.equal(st.revision, 1, '校验失败后 revision 不变');
  assert.equal(st.attempts.length, 0, '校验失败后不得有 attempts');
});

test('07 judge 记非分配线路 → 403 FORBIDDEN（有期望 revision 也不放行）', async () => {
  const before = await readState();
  const r = await attempt('A01', 'R2', 'zone', { token: judge1Token, expectedRevision: rev, key: newKey('wrongroute') });
  expectError(r, 403, 'FORBIDDEN', 'judge-r1 记 R2');
  const after = await readState();
  assert.equal(after.revision, before.revision, '403 后 revision 不变');
  assert.equal(after.attempts.length, before.attempts.length, '403 后 attempts 数不变');
});

// ---------------------------------------------------------------------------
// 08 计分与排名：从零造 21 条数据，精确期望
// ---------------------------------------------------------------------------
const EXPECTED_AFTER_SCORING: RankingRow[] = [
  { rank: 1, athleteId: 'A05', tops: 2, zones: 2, attempts: 2 },
  { rank: 2, athleteId: 'A06', tops: 1, zones: 2, attempts: 2 },
  { rank: 3, athleteId: 'A07', tops: 1, zones: 1, attempts: 1 },
  { rank: 4, athleteId: 'A01', tops: 1, zones: 1, attempts: 3 },
  { rank: 5, athleteId: 'A02', tops: 1, zones: 1, attempts: 3 },
  { rank: 6, athleteId: 'A03', tops: 0, zones: 2, attempts: 2 },
  { rank: 7, athleteId: 'A04', tops: 0, zones: 1, attempts: 1 },
  { rank: 8, athleteId: 'A08', tops: 0, zones: 1, attempts: 2 },
  { rank: 9, athleteId: 'A12', tops: 0, zones: 0, attempts: 0 },
  { rank: 10, athleteId: 'A09', tops: 0, zones: 0, attempts: 1 },
  { rank: 11, athleteId: 'A10', tops: 0, zones: 0, attempts: 2 },
  { rank: 12, athleteId: 'A11', tops: 0, zones: 0, attempts: 2 },
];

test('08 计分与排名：三种 kind、top 计入 zones、attempts 口径、排序四层规则、12 行 rank 连续', async () => {
  // [athleteId, routeId, kind, 由谁记] —— 21 条从零构造。第 10/13 条由 judge-r2 记（其分配线路 R2）。
  const dataset: Array<[string, string, string, string]> = [
    ['A01', 'R1', 'zone', 'chief'],
    ['A01', 'R1', 'zone', 'chief'],
    ['A01', 'R1', 'top', 'chief'],
    ['A02', 'R1', 'miss', 'chief'],
    ['A02', 'R1', 'miss', 'chief'],
    ['A02', 'R1', 'top', 'chief'],
    ['A03', 'R1', 'zone', 'chief'],
    ['A03', 'R2', 'zone', 'chief'],
    ['A04', 'R1', 'zone', 'chief'],
    ['A05', 'R2', 'top', 'judge-r2'],
    ['A05', 'R3', 'top', 'chief'],
    ['A06', 'R1', 'top', 'chief'],
    ['A06', 'R2', 'zone', 'judge-r2'],
    ['A07', 'R1', 'top', 'chief'],
    ['A08', 'R1', 'zone', 'chief'],
    ['A08', 'R1', 'miss', 'chief'],
    ['A09', 'R1', 'miss', 'chief'],
    ['A10', 'R1', 'miss', 'chief'],
    ['A10', 'R1', 'miss', 'chief'],
    ['A11', 'R1', 'miss', 'chief'],
    ['A11', 'R1', 'miss', 'chief'],
  ];
  const nextSeq: Record<string, number> = {};
  for (const [a, r, kind, who] of dataset) {
    const kk = a + '|' + r;
    nextSeq[kk] = (nextSeq[kk] || 0) + 1;
    const token = who === 'judge-r2' ? judge2Token : chiefToken;
    const key = newKey('score');
    const res = await attempt(a, r, kind, { token, expectedRevision: rev, key });
    expectStatus(res, 201, '计分 ' + a + ' ' + r + ' ' + kind);
    assert.equal(res.body.deduplicated, false, '新键记分不应 deduplicated');
    assert.equal(res.body.revision, rev + 1, '每次成功记分 revision 必须 +1');
    const at = res.body.attempt;
    assert.equal(typeof at.id, 'string', 'attempt.id 必须字符串');
    assert.ok(at.id.length > 0, 'attempt.id 非空');
    assert.equal(at.eventId, EVENT, 'attempt.eventId');
    assert.equal(at.athleteId, a, 'attempt.athleteId');
    assert.equal(at.routeId, r, 'attempt.routeId');
    assert.equal(at.kind, kind, 'attempt.kind');
    assert.equal(at.seq, nextSeq[kk], 'seq 必须是 (athlete,route) 内从 1 递增，' + a + '/' + r);
    assert.equal(at.status, 'valid', 'attempt.status 新记录必须 valid');
    assert.equal(at.idempotencyKey, key, 'attempt.idempotencyKey 回显');
    assert.equal(at.recordedBy, who, 'recordedBy 必须是操作者用户名');
    assert.ok(typeof at.recordedAt === 'string' && Number.isFinite(Date.parse(at.recordedAt)), 'recordedAt 必须 ISO 时间');
    assert.ok(Array.isArray(res.body.ranking) && res.body.ranking.length === 12, '响应须带 12 行 ranking');
    rev = res.body.revision;
  }
  assert.equal(rev, 22, '21 次成功记分后 revision 应为 22，实际 ' + rev);

  const st = await readState();
  assert.equal(st.revision, 22);
  assert.equal(st.attempts.length, 21, '应恰有 21 条尝试');
  assertAttemptsSorted(st.attempts, '计分后 attempts 排序');
  assertRankingShape(st.ranking, '计分后 ranking');
  assert.deepEqual(normalizeRanking(st.ranking), EXPECTED_AFTER_SCORING, '计分后 ranking 必须与手工精确期望一致：' + rankingText(st.ranking));
  assert.deepEqual(normalizeRanking(st.ranking), computeRanking(st.attempts), 'ranking 必须等于由 attempts 纯函数计算的排名');

  // 明确的三项口径点
  const row = (id: string) => rankingOf(st.ranking, id)!;
  assert.equal(row('A05').zones, 2, '两个 top 必须各计一个 zone（top 计入 zones）');
  assert.equal(row('A05').tops, 2, 'A05 tops 2');
  assert.equal(row('A05').attempts, 2, 'A05 attempts 2');
  assert.equal(row('A07').zones, 1, '只有 top 的线路也必须计入 zones（A07）');
  assert.equal(row('A01').attempts, 3, 'attempts 含 zone+zone+top 共 3');
  assert.equal(row('A10').attempts, 2, 'attempts 含未到区（A10 两次 miss）');
  assert.equal(row('A03').zones, 2, '同一线路重复 zone 只算一个 zone（A03 R1+R2）');
  assert.equal(row('A01').tops, 1, '重复 zone + top 的线路 tops=1');

  // 四层排序规则的直接见证
  assert.ok(row('A05').rank < row('A06').rank, 'tops 降序：2 tops 的 A05 在 1 top 的 A06 前');
  assert.ok(row('A06').rank < row('A07').rank, 'zones 降序：同为 1 top，2 zones 的 A06 在 1 zone 的 A07 前');
  assert.ok(row('A07').rank < row('A01').rank, 'attempts 升序：同为 1 top 1 zone，1 次尝试的 A07 在 3 次的 A01 前');
  assert.ok(row('A01').rank < row('A02').rank, 'athleteId 升序：四项全同 A01 在 A02 前');
  assert.ok(row('A10').rank < row('A11').rank || (row('A10').tops === row('A11').tops && row('A10').zones === row('A11').zones && row('A10').attempts === row('A11').attempts), '最后同 0/0/2 时按编号');
});

// ---------------------------------------------------------------------------
// 09 完攀锁定 / 作废解锁 / seq 续增 / RESTORE_CONFLICT
// ---------------------------------------------------------------------------
test('09 完攀锁定：top 后任何 kind → 409 ROUTE_LOCKED；作废解锁后 seq 续增；RESTORE_CONFLICT 保持状态', async () => {
  const before = await readState();
  const beforeCount = before.attempts.length;

  const z1 = await attemptOk('A12', 'R1', 'zone');
  assert.equal(z1.attempt.seq, 1, 'A12/R1 第 1 条 seq 必须 1');
  const z2 = await attemptOk('A12', 'R1', 'zone');
  assert.equal(z2.attempt.seq, 2, 'A12/R1 第 2 条 seq 必须 2');
  const top3 = await attemptOk('A12', 'R1', 'top');
  assert.equal(top3.attempt.seq, 3, 'A12/R1 第 3 条 seq 必须 3');

  let st = await readState();
  let a12 = rankingOf(st.ranking, 'A12')!;
  assert.deepEqual(a12, { rank: 6, athleteId: 'A12', tops: 1, zones: 1, attempts: 3 }, 'A12 完攀后应 1 top/1 zone/3 attempts 第 6 名');
  assert.equal(st.attempts.length, beforeCount + 3, '已新增 3 条 A12 R1 尝试');

  // 完攀后任何 kind 新键都必须 409 ROUTE_LOCKED（带 currentRevision），且无副作用
  for (const kind of ['miss', 'zone', 'top']) {
    const locked = await attempt('A12', 'R1', kind, { expectedRevision: rev, key: newKey('locked') });
    expectError(locked, 409, 'ROUTE_LOCKED', '完攀后 ' + kind);
    assert.equal(locked.body.error.currentRevision, rev, 'ROUTE_LOCKED 必须带 currentRevision=' + rev);
  }
  st = await readState();
  assert.equal(st.revision, rev, 'ROUTE_LOCKED 不得改变 revision');
  assert.equal(st.attempts.length, beforeCount + 3, 'ROUTE_LOCKED 不得新增尝试');

  // 作废该 top → 解锁
  const voidRes = await voidReq(top3.attempt.id, '误触完攀，重新确认');
  expectStatus(voidRes, 200, '作废 A12 R1 top');
  assert.equal(voidRes.body.revision, rev + 1, '作废 revision 必须 +1');
  rev = voidRes.body.revision;
  assert.equal(voidRes.body.attempt.status, 'voided', '作废后 attempt.status=voided');
  assert.equal(voidRes.body.attempt.voidedBy, 'chief', 'voidedBy 应为 chief');
  assert.equal(voidRes.body.attempt.voidReason, '误触完攀，重新确认', 'voidReason 原样保存');

  st = await readState();
  a12 = rankingOf(st.ranking, 'A12')!;
  assert.equal(a12.tops, 0, '作废 top 后 A12 tops=0');
  assert.equal(a12.zones, 1, '作废 top 后仍保留 zone 计 1');
  assert.equal(a12.attempts, 2, '作废 top 后 attempts=2（valid 计入）');

  // 解锁后可再记：seq 必须继续递增（含已作废记录，永不复用）
  const miss4 = await attemptOk('A12', 'R1', 'miss');
  assert.equal(miss4.attempt.seq, 4, '作废后再记 seq 必须 4（续增不复用）');
  const top5 = await attemptOk('A12', 'R1', 'top');
  assert.equal(top5.attempt.seq, 5, '再次 top seq 必须 5');
  st = await readState();
  assert.deepEqual(rankingOf(st.ranking, 'A12')!.tops, 1, '重新 top 后 A12 tops=1');
  assert.equal(rankingOf(st.ranking, 'A12')!.attempts, 4, 'A12 有效尝试 4（zone,zone,miss,top）');

  // 恢复已被作废的旧 top：同 (athlete,route) 已有另一条有效 top → 409 RESTORE_CONFLICT
  const conflict = await restoreReq(top3.attempt.id, '尝试恢复旧完攀');
  expectError(conflict, 409, 'RESTORE_CONFLICT', '已有新 top 时恢复旧 top');
  st = await readState();
  assert.equal(st.revision, rev, 'RESTORE_CONFLICT 不得改变 revision');
  assert.equal(st.attempts.find((a: any) => a.id === top3.attempt.id).status, 'voided', 'RESTORE_CONFLICT 后旧 top 仍 voided');
  assert.equal(st.attempts.find((a: any) => a.id === top5.attempt.id).status, 'valid', 'RESTORE_CONFLICT 后新 top 仍 valid');

  // 要让旧 top 可恢复，先作废新 top，再恢复旧 top
  const void5 = await voidReq(top5.attempt.id, '冲突处理：作废新 top');
  expectStatus(void5, 200, '作废 top5');
  rev = void5.body.revision;
  const restored3 = await restoreReq(top3.attempt.id, '恢复原 top');
  expectStatus(restored3, 200, '恢复旧 top');
  rev = restored3.body.revision;
  assert.equal(restored3.body.attempt.status, 'valid', '恢复后旧 top status=valid');
  assert.ok(!restored3.body.attempt.voidedBy, '恢复后应清空 voidedBy');
  st = await readState();
  assert.equal(st.attempts.find((a: any) => a.id === top5.attempt.id).status, 'voided', 'top5 保持 voided');
  assert.equal(rankingOf(st.ranking, 'A12')!.tops, 1, '恢复后 A12 tops=1');
  assert.equal(rankingOf(st.ranking, 'A12')!.attempts, 4, '恢复后 A12 attempts=4');

  // 复习：恢复一个非 voided 的尝试 → 409 INVALID_STATE
  const invalid = await restoreReq(top3.attempt.id, '重复恢复');
  expectError(invalid, 409, 'INVALID_STATE', '恢复 valid 尝试');
});

// ---------------------------------------------------------------------------
// 10 幂等：顺序重试 / 过期 expectedRevision / 并发 5 次
// ---------------------------------------------------------------------------
test('10 幂等：同 key 重试 200 deduplicated=true 且版本不变；并发 5 次只产生 1 条', async () => {
  const before = await readState();
  const key = newKey('idem-seq');
  const first = await attempt('A04', 'R2', 'zone', { expectedRevision: rev, key });
  expectStatus(first, 201, '幂等首次');
  assert.equal(first.body.deduplicated, false, '首次 deduplicated=false');
  assert.equal(first.body.revision, rev + 1, '首次 revision+1');
  rev = first.body.revision;
  savedIdemKey = key;
  savedIdemAttemptId = first.body.attempt.id;
  const firstAttempt = first.body.attempt;
  assert.equal(firstAttempt.seq, 1, 'A04/R2 首次 seq=1');

  // 顺序重试：expectedRevision 已过期（旧值）仍应按幂等规则 200
  const staleReplay = await attempt('A04', 'R2', 'zone', { expectedRevision: first.body.revision - 1, key });
  expectStatus(staleReplay, 200, '同 key 过期 expectedRevision 重试');
  assert.equal(staleReplay.body.deduplicated, true, '重试必须 deduplicated=true');
  assert.equal(staleReplay.body.revision, rev, '重试不得改变 revision');
  assert.equal(staleReplay.body.attempt.id, firstAttempt.id, '重试应返回原 attempt.id');
  assert.deepEqual(staleReplay.body.attempt, firstAttempt, '重试应返回完全相同的原记录');

  // 已过期很多版本的重试亦 200
  const staleReplay2 = await attempt('A04', 'R2', 'zone', { expectedRevision: 0, key });
  expectStatus(staleReplay2, 200, '同 key 更旧 revision 重试');
  assert.equal(staleReplay2.body.deduplicated, true);

  const afterReplay = await readState();
  assert.equal(afterReplay.revision, rev, '幂等重放不改变 version');
  assert.equal(afterReplay.attempts.length, before.attempts.length + 1, '幂等重放不新增记录');
  assert.equal(afterReplay.audits.length, before.audits.length, '幂等重放不写审计');

  // 同一 key 并发 5 次 → 只 1 条记录（唯一索引）
  const concertKey = newKey('idem-conc');
  const beforeConc = await readState();
  const bodies = Array.from({ length: 5 }, () => ({
    athleteId: 'A04',
    routeId: 'R3',
    kind: 'zone' as const,
    expectedRevision: rev,
    idempotencyKey: concertKey,
  }));
  const results = await Promise.all(
    bodies.map((b) => request('/api/events/' + EVENT + '/attempts', { method: 'POST', token: chiefToken, body: b })),
  );
  const created = results.filter((r) => r.status === 201);
  const dedup = results.filter((r) => r.status === 200 && r.body && r.body.deduplicated === true);
  assert.equal(created.length, 1, '并发同 key：恰好 1 个 201，实际 ' + results.map((r) => r.status).join(','));
  assert.equal(created.length + dedup.length, 5, '并发同 key：其余必须 200 deduplicated=true，实际 ' + results.map((r) => r.status + ':' + (r.body && r.body.deduplicated)).join(','));
  for (const r of dedup) assert.equal(r.body.attempt.id, created[0].body.attempt.id, '并发同 key 返回同一 attempt.id');
  rev = created[0].body.revision;
  const afterConc = await readState();
  assert.equal(afterConc.revision, beforeConc.revision + 1, '并发同 key 只让 revision +1（从 ' + beforeConc.revision + ' 到 ' + afterConc.revision + '）');
  const r3 = afterConc.attempts.filter((a: any) => a.athleteId === 'A04' && a.routeId === 'R3');
  assert.equal(r3.length, 1, '并发同 key 只产生 1 条 (A04,R3) 记录，实际 ' + r3.length);
  assert.equal(r3[0].idempotencyKey, concertKey, '并发留下的记录应为该 key');
  assert.equal(r3[0].seq, 1, 'A04/R3 第一条 seq=1');
});

// ---------------------------------------------------------------------------
// 11 并发 / 版本冲突
// ---------------------------------------------------------------------------
test('11 并发与版本：同 revision 两键并发只一成功；409 刷新后同 key 重试成功；过期写无副作用', async () => {
  const before = await readState();
  const revBefore = rev;
  const keyR2 = newKey('conc-r2');
  const keyR3 = newKey('conc-r3');
  const bodyR2 = { athleteId: 'A09', routeId: 'R2', kind: 'zone', expectedRevision: revBefore, idempotencyKey: keyR2 };
  const bodyR3 = { athleteId: 'A09', routeId: 'R3', kind: 'zone', expectedRevision: revBefore, idempotencyKey: keyR3 };
  const [r2, r3] = await Promise.all([
    request('/api/events/' + EVENT + '/attempts', { method: 'POST', token: chiefToken, body: bodyR2 }),
    request('/api/events/' + EVENT + '/attempts', { method: 'POST', token: chiefToken, body: bodyR3 }),
  ]);
  const all = [r2, r3];
  const winners = all.filter((r) => r.status === 201);
  const conflicts = all.filter((r) => r.status === 409);
  assert.equal(winners.length, 1, '同 expectedRevision 两键并发：恰有一个 200/201，实际 ' + all.map((r) => r.status).join(','));
  assert.equal(conflicts.length, 1, '另一笔必须 409，实际 ' + all.map((r) => r.status).join(','));
  assert.equal(errorCode(conflicts[0]), 'REVISION_CONFLICT', '冲突必须是 REVISION_CONFLICT，实际 ' + JSON.stringify(conflicts[0].body));
  assert.equal(conflicts[0].body.error.currentRevision, winners[0].body.revision, 'REVISION_CONFLICT.currentRevision 必须为成功后的新 revision');
  rev = winners[0].body.revision;
  assert.equal(rev, revBefore + 1, '并发只成功一笔 → revision 只 +1');

  // 谁是赢家、谁输：根据结果确定失败方的 body 与 key
  const loserIsR2 = r2.status === 409;
  const loserBody = loserIsR2 ? bodyR2 : bodyR3;
  const winnerBody = loserIsR2 ? bodyR3 : bodyR2;

  // 409 方刷新后（用 currentRevision）同 key 重试必须成功
  const retry = await request('/api/events/' + EVENT + '/attempts', {
    method: 'POST',
    token: chiefToken,
    body: { ...loserBody, expectedRevision: rev },
  });
  expectStatus(retry, 201, '409 方刷新后同 key 重试');
  assert.equal(retry.body.deduplicated, false, '冲突后重试是首次成功，应 deduplicated=false');
  assert.equal(retry.body.revision, rev + 1, '重试成功后 revision 必须 +1');
  rev = retry.body.revision;

  const after = await readState();
  const both = after.attempts.filter((a: any) => a.athleteId === 'A09' && (a.routeId === 'R2' || a.routeId === 'R3'));
  assert.equal(both.length, 2, '最终 A09 R2/R3 必须各有一条有效尝试，实际 ' + both.length);
  assert.deepEqual(both.map((a: any) => a.routeId).sort(), ['R2', 'R3'], '两条线都要在（无整表覆盖）');
  for (const a of both) assert.equal(a.status, 'valid', 'A09 ' + a.routeId + ' 必须 valid');
  const a09 = rankingOf(after.ranking, 'A09')!;
  assert.equal(a09.zones, 2, 'A09 最终 zones 必须 2（两条线都被计入）');
  assert.equal(a09.attempts, before.attempts.filter((a: any) => a.athleteId === 'A09' && a.status === 'valid').length + 2, 'A09 attempts 加 2');
  assert.deepEqual(normalizeRanking(after.ranking), computeRanking(after.attempts), '最终 ranking 与 attempts 纯函数一致');
  assert.ok(after.attempts.length >= before.attempts.length + 2, '最终尝试数至少 +2');

  // 过期 expectedRevision 的单次写 → 409 且无副作用
  const snap = await readState();
  const stale = await attempt('A03', 'R4', 'miss', { expectedRevision: rev - 1, key: newKey('stale') });
  expectError(stale, 409, 'REVISION_CONFLICT', '过期 expectedRevision 单次写');
  assert.equal(stale.body.error.currentRevision, rev, '过期写 currentRevision 必须是当前 revision');
  const afterStale = await readState();
  assert.equal(afterStale.revision, snap.revision, '过期写后 revision 不变');
  assert.equal(afterStale.attempts.length, snap.attempts.length, '过期写后尝试数不变');
  assert.equal(afterStale.audits.length, snap.audits.length, '过期写后审计数不变');
  assert.deepEqual(normalizeRanking(afterStale.ranking), normalizeRanking(snap.ranking), '过期写后排名不变');
});

// ---------------------------------------------------------------------------
// 12 仲裁：作废 / 恢复 / 审计
// ---------------------------------------------------------------------------
test('12 仲裁作废与恢复：仅 chief、reason 校验、记录保留、统计重算、审计 before/after', async () => {
  const start = await readState();
  assert.equal(rev, 34, '进入仲裁测试前 revision 应为 34（来自上一测试的追踪值）');
  const target = start.attempts.find((a: any) => a.athleteId === 'A06' && a.routeId === 'R2' && a.kind === 'zone' && a.seq === 1);
  assert.ok(target, '前置数据：应存在 A06 R2 的 zone 尝试');
  assert.equal(target.status, 'valid');
  const attemptsBefore = start.attempts.length;
  const auditsBefore = start.audits.length;
  const a06Before = rankingOf(start.ranking, 'A06')!;
  assert.deepEqual(a06Before, { rank: 2, athleteId: 'A06', tops: 1, zones: 2, attempts: 2 }, '作废前 A06 应为 1/2/2 第2名');

  // 仅 chief：judge 作废/恢复 403 FORBIDDEN，且无副作用
  const jv = await voidReq(target.id, 'judge 越权作废', { token: judge1Token });
  expectError(jv, 403, 'FORBIDDEN', 'judge 作废');
  const jr = await restoreReq(target.id, 'judge 越权恢复', { token: judge1Token });
  expectError(jr, 403, 'FORBIDDEN', 'judge 恢复');

  // reason 校验：去空白后为空 → 400 VALIDATION_ERROR；超长 → 400
  const emptyReason = await voidReq(target.id, '   ');
  expectError(emptyReason, 400, 'VALIDATION_ERROR', 'void 空 reason');
  const longReason = await voidReq(target.id, 'x'.repeat(201));
  expectError(longReason, 400, 'VALIDATION_ERROR', 'void 超长 reason');
  const missingAttempt = await voidReq('definitely-no-such-attempt-id', '原因');
  expectError(missingAttempt, 404, 'NOT_FOUND', 'void 不存在的 attemptId');

  // 以上都不得改变状态
  const afterBad = await readState();
  assert.equal(afterBad.revision, rev, '失败的仲裁调用不得改变 revision');
  assert.equal(afterBad.attempts.length, attemptsBefore, '失败的仲裁调用不得改变尝试数');
  assert.equal(afterBad.audits.length, auditsBefore, '失败的仲裁调用不得写审计');
  assert.equal(afterBad.attempts.find((a: any) => a.id === target.id).status, 'valid', '失败后目标仍 valid');

  // 成功作废
  const reason = '误触，未完成到区动作';
  const voidRes = await voidReq(target.id, reason);
  expectStatus(voidRes, 200, '作废 A06 R2 zone');
  assert.equal(voidRes.body.revision, rev + 1, '作废成功 revision 必须 +1');
  rev = voidRes.body.revision;
  assert.equal(voidRes.body.attempt.status, 'voided', '作废后 attempt.status 必须 voided');
  assert.equal(voidRes.body.attempt.voidedBy, 'chief', 'voidedBy 必须是 chief');
  assert.ok(typeof voidRes.body.attempt.voidedAt === 'string' && Number.isFinite(Date.parse(voidRes.body.attempt.voidedAt)), 'voidedAt 必须 ISO 时间');
  assert.equal(voidRes.body.attempt.voidReason, reason, 'voidReason 必须原样记录');
  assert.equal(voidRes.body.attempt.seq, target.seq, '作废后 seq 必须保留');
  assert.equal(voidRes.body.attempt.id, target.id, '作废后原记录 id 不变');
  assert.ok(Array.isArray(voidRes.body.ranking) && voidRes.body.ranking.length === 12, '作废响应带 12 行 ranking');

  const st = await readState();
  assert.equal(st.attempts.length, attemptsBefore, '作废不删除记录：尝试总数不变');
  assert.equal(st.attempts.filter((a: any) => a.status === 'voided').length, start.attempts.filter((a: any) => a.status === 'voided').length + 1, '作废后 voided 条数应恰好多 1 条');
  assert.ok(st.attempts.some((a: any) => a.id === target.id), '原记录仍可查');
  const a06After = rankingOf(st.ranking, 'A06')!;
  assert.deepEqual(a06After, { rank: 2, athleteId: 'A06', tops: 1, zones: 1, attempts: 1 }, '作废 A06 R2 zone 后统计：1 top/1 zone/1 attempt');
  assert.deepEqual(normalizeRanking(st.ranking), computeRanking(st.attempts), '作废后 ranking 必须由剩余有效记录重算');
  // 其他选手的 tops/zones/attempts 不变
  const beforeBy = new Map(normalizeRanking(start.ranking).map((r) => [r.athleteId, r]));
  for (const r of normalizeRanking(st.ranking)) {
    if (r.athleteId === 'A06') continue;
    const b = beforeBy.get(r.athleteId)!;
    assert.equal(r.tops, b.tops, r.athleteId + ' tops 不应因他人作废改变');
    assert.equal(r.zones, b.zones, r.athleteId + ' zones 不应因他人作废改变');
    assert.equal(r.attempts, b.attempts, r.athleteId + ' attempts 不应因他人作废改变');
  }

  // 审计条目：actor/at/reason/before/after（status 与 athlete 四项统计+rank）
  const audit = voidRes.body.audit;
  assert.ok(audit && typeof audit === 'object', '作废响应必须带 audit');
  assert.equal(audit.eventId, EVENT, 'audit.eventId');
  assert.equal(audit.attemptId, target.id, 'audit.attemptId');
  assert.equal(audit.action, 'void', 'audit.action=void');
  assert.equal(audit.actor, 'chief', 'audit.actor=chief');
  assert.ok(typeof audit.at === 'string' && Number.isFinite(Date.parse(audit.at)), 'audit.at 必须 ISO');
  assert.equal(audit.reason, reason, 'audit.reason 原样');
  assert.equal(audit.before.status, 'valid', 'audit.before.status 必须 valid');
  assert.equal(audit.before.athlete.tops, 1, 'audit.before.athlete.tops');
  assert.equal(audit.before.athlete.zones, 2, 'audit.before.athlete.zones');
  assert.equal(audit.before.athlete.attempts, 2, 'audit.before.athlete.attempts');
  assert.equal(audit.before.athlete.rank, 2, 'audit.before.athlete.rank');
  assert.equal(audit.after.status, 'voided', 'audit.after.status 必须 voided');
  assert.equal(audit.after.athlete.tops, 1, 'audit.after.athlete.tops');
  assert.equal(audit.after.athlete.zones, 1, 'audit.after.athlete.zones');
  assert.equal(audit.after.athlete.attempts, 1, 'audit.after.athlete.attempts');
  assert.equal(audit.after.athlete.rank, 2, 'audit.after.athlete.rank');
  assert.equal(st.audits.length, auditsBefore + 1, '审计数必须 +1');
  assert.ok(st.audits.some((x: any) => x.id === audit.id), '审计必须可在 GET 工作版 audits 中查到');
  assert.equal(st.audits[st.audits.length - 1].id, audit.id, '最新审计应为最后一条（按 at 升序）');

  // 已作废尝试再次作废 → 409 INVALID_STATE
  const again = await voidReq(target.id, '重复作废');
  expectError(again, 409, 'INVALID_STATE', '再次作废已 voided 尝试');

  // 恢复成功 + 审计 action=restore
  const restoreRes = await restoreReq(target.id, '误操作，恢复该次到区');
  expectStatus(restoreRes, 200, '恢复 A06 R2 zone');
  assert.equal(restoreRes.body.revision, rev + 1, '恢复成功 revision +1');
  rev = restoreRes.body.revision;
  assert.equal(restoreRes.body.attempt.status, 'valid', '恢复后 attempt.status=valid');
  assert.ok(!('voidedBy' in restoreRes.body.attempt) || !restoreRes.body.attempt.voidedBy, '恢复后应清空 voidedBy');
  assert.ok(!('voidedAt' in restoreRes.body.attempt) || !restoreRes.body.attempt.voidedAt, '恢复后应清空 voidedAt');
  assert.ok(!('voidReason' in restoreRes.body.attempt) || !restoreRes.body.attempt.voidReason, '恢复后应清空 voidReason');
  assert.equal(restoreRes.body.audit.action, 'restore', '恢复审计 action=restore');
  assert.equal(restoreRes.body.audit.actor, 'chief', '恢复审计 actor');
  assert.equal(restoreRes.body.audit.before.status, 'voided', 'restore audit.before.status');
  assert.equal(restoreRes.body.audit.before.athlete.zones, 1, 'restore audit.before.athlete.zones');
  assert.equal(restoreRes.body.audit.before.athlete.attempts, 1, 'restore audit.before.athlete.attempts');
  assert.equal(restoreRes.body.audit.before.athlete.rank, 2, 'restore audit.before.athlete.rank');
  assert.equal(restoreRes.body.audit.after.status, 'valid', 'restore audit.after.status');
  assert.equal(restoreRes.body.audit.after.athlete.tops, 1, 'restore audit.after.athlete.tops');
  assert.equal(restoreRes.body.audit.after.athlete.zones, 2, 'restore audit.after.athlete.zones');
  assert.equal(restoreRes.body.audit.after.athlete.attempts, 2, 'restore audit.after.athlete.attempts');
  assert.equal(restoreRes.body.audit.after.athlete.rank, 2, 'restore audit.after.athlete.rank');

  const stRestored = await readState();
  assert.deepEqual(normalizeRanking(stRestored.ranking), normalizeRanking(start.ranking), '恢复后 ranking 应回到作废前完全一致');
  assert.equal(stRestored.audits.length, auditsBefore + 2, '恢复后再 +1 审计');

  // 普通 zone 尝试作废后恢复成功（A08 R1 zone）
  const zone = stRestored.attempts.find((a: any) => a.athleteId === 'A08' && a.routeId === 'R1' && a.kind === 'zone' && a.status === 'valid');
  assert.ok(zone, '前置数据：A08 R1 zone');
  const zBefore = rankingOf(stRestored.ranking, 'A08')!;
  const zVoid = await voidReq(zone.id, '普通到区误记');
  expectStatus(zVoid, 200, '作废 A08 R1 zone');
  rev = zVoid.body.revision;
  const zMid = await readState();
  assert.equal(rankingOf(zMid.ranking, 'A08')!.zones, zBefore.zones - 1, '作废 zone 后 A08 zones 应减 1');
  const zRest = await restoreReq(zone.id, '核实后恢复');
  expectStatus(zRest, 200, '恢复 A08 R1 zone');
  rev = zRest.body.revision;
  const zEnd = await readState();
  assert.deepEqual(normalizeRanking(zEnd.ranking), normalizeRanking(stRestored.ranking), '普通 zone 作废后恢复应回到原排名');
  assert.equal(zEnd.audits.length, auditsBefore + 4, '本轮共 4 条审计');
});

test('12b judge 工作版视图在所有数据存在时仍隔离（只含分配线路，无 ranking/audits）', async () => {
  const judge = await request('/api/events/' + EVENT, { token: judge1Token });
  expectStatus(judge, 200, 'judge1 GET 工作版');
  assert.deepEqual(judge.body.routes.map((r: any) => r.routeId), ['R1'], 'judge1 只有 R1');
  assert.ok(judge.body.attempts.length > 0, 'judge1 应能看到 R1 的尝试');
  assert.ok(judge.body.attempts.every((a: any) => a.routeId === 'R1'), 'judge1 attempts 只能含 R1');
  assert.deepEqual(judge.body.ranking, [], 'judge 视图 ranking 必须 []');
  assert.deepEqual(judge.body.audits, [], 'judge 视图 audits 必须 []');
  const chiefView = await readState();
  assert.ok(chiefView.attempts.some((a: any) => a.routeId !== 'R1'), 'chief 能看到非 R1 线路的尝试');
  assert.equal(judge.body.revision, chiefView.revision, 'judge 视图 revision 与工作版一致');
});

// ---------------------------------------------------------------------------
// 13 公示隔离
// ---------------------------------------------------------------------------
test('13 公示隔离：未公示不泄露；publish 快照；void 只动工作版；旧 revision 409；重新公示', async () => {
  const before = await readState();
  assert.equal(rev, 38, '进入公示测试前 revision 应为 38');

  // 未公示：public board 为 published:false 且 ranking=[]，不泄露工作版
  const pub0 = await request('/api/public/events/' + EVENT + '/board');
  expectStatus(pub0, 200, '未公示 public board');
  assert.equal(pub0.body.published, false, '有点记但未公示时 public board 必须 published:false');
  assert.deepEqual(pub0.body.ranking, [], '未公示 public board ranking=[]');
  const pubText = JSON.stringify(pub0.body);
  for (const leak of ['A01', 'top', 'attempts', 'audits']) {
    assert.ok(!pubText.includes(leak), '未公示 public board 不得泄露「' + leak + '」');
  }

  // 未公示时 finalize → 409 UNPUBLISHED_CHANGES
  const earlyFinal = await request('/api/events/' + EVENT + '/finalize', { method: 'POST', token: chiefToken, body: { expectedRevision: rev } });
  expectError(earlyFinal, 409, 'UNPUBLISHED_CHANGES', '未公示就 finalize');
  assert.equal((await readState()).revision, rev, 'UNPUBLISHED_CHANGES 不得改版本');

  // 第一次 publish
  const pub1 = await request('/api/events/' + EVENT + '/publish', { method: 'POST', token: chiefToken, body: { expectedRevision: rev } });
  expectStatus(pub1, 200, '第一次 publish');
  assert.equal(pub1.body.revision, rev + 1, 'publish revision 必须 +1');
  assert.equal(pub1.body.publishedRevision, pub1.body.revision, 'publish 后 publishedRevision = 新 revision');
  assert.ok(typeof pub1.body.publishedAt === 'string' && Number.isFinite(Date.parse(pub1.body.publishedAt)), 'publish 返回 publishedAt ISO');
  assert.equal(normalizeRanking(pub1.body.ranking).length, 12);
  assert.deepEqual(normalizeRanking(pub1.body.ranking), normalizeRanking(before.ranking), 'publish 快照应等于当时工作版 ranking');
  rev = pub1.body.revision;
  const snapshot1 = normalizeRanking(pub1.body.ranking);
  const st1 = await readState();
  assert.equal(st1.publishedRevision, rev, '工作版 publishedRevision 应更新');

  // public board 现在与工作版一致
  const board1 = await request('/api/public/events/' + EVENT + '/board');
  assert.equal(board1.body.published, true, 'publish 后 public board published:true');
  assert.equal(board1.body.publishedRevision, rev, 'public board publishedRevision');
  assert.equal(board1.body.revision, rev, 'public board revision');
  assert.equal(board1.body.finalized, false);
  assert.deepEqual(normalizeRanking(board1.body.ranking), snapshot1);

  // 之后 void：工作版 revision+1 排名变，public board 不动
  const a05top = st1.attempts.find((a: any) => a.athleteId === 'A05' && a.routeId === 'R2' && a.kind === 'top' && a.status === 'valid');
  assert.ok(a05top, '前置：A05 R2 top');
  const v = await voidReq(a05top.id, '公示后改判：作废 A05 R2 完攀');
  expectStatus(v, 200, '公示后 void');
  assert.equal(v.body.revision, rev + 1, 'void revision+1');
  rev = v.body.revision;

  const st2 = await readState();
  assert.equal(st2.revision, rev, '工作版 revision 已变');
  assert.equal(st2.publishedRevision, st1.publishedRevision, '作废不改 publishedRevision');
  assert.notDeepEqual(normalizeRanking(st2.ranking), snapshot1, '作废后工作版 ranking 必须变化');
  assert.deepEqual(normalizeRanking(st2.ranking), computeRanking(st2.attempts), '工作版 ranking 与 attempts 一致');
  assert.equal(rankingOf(st2.ranking, 'A05')!.tops, 1, 'A05 被作废 R2 top 后仍保留 R3 top，tops 应为 1');
  assert.equal(rankingOf(st2.ranking, 'A05')!.zones, 1, 'A05 被作废 R2 top 后 zones 应为 1');
  assert.equal(rankingOf(st2.ranking, 'A05')!.attempts, 1, 'A05 被作废 R2 top 后 attempts 应为 1');

  const board2 = await request('/api/public/events/' + EVENT + '/board');
  assert.equal(board2.body.publishedRevision, st1.publishedRevision, 'public board publishedRevision 不变');
  assert.deepEqual(normalizeRanking(board2.body.ranking), snapshot1, 'public board ranking 仍是旧公示快照');
  assert.equal(board2.body.finalized, false);

  // 旧 revision 提交 → 409（不产生写入）
  const oldAttempt = await attempt('A11', 'R2', 'miss', { expectedRevision: st1.revision, key: newKey('oldrev') });
  expectError(oldAttempt, 409, 'REVISION_CONFLICT', '旧 revision 提交尝试');
  assert.equal(oldAttempt.body.error.currentRevision, rev, '旧 revision 冲突返回 currentRevision');
  const oldPublish = await request('/api/events/' + EVENT + '/publish', { method: 'POST', token: chiefToken, body: { expectedRevision: st1.revision } });
  expectError(oldPublish, 409, 'REVISION_CONFLICT', '旧 revision publish');
  assert.equal((await readState()).revision, rev, '旧版本提交后工作版版本不变');
  assert.deepEqual(normalizeRanking((await request('/api/public/events/' + EVENT + '/board')).body.ranking), snapshot1, '旧版本提交后公示版仍不变');

  // 重新 publish → 新快照等于新工作版
  const pub2 = await request('/api/events/' + EVENT + '/publish', { method: 'POST', token: chiefToken, body: { expectedRevision: rev } });
  expectStatus(pub2, 200, '重新 publish');
  assert.equal(pub2.body.revision, rev + 1);
  assert.equal(pub2.body.publishedRevision, pub2.body.revision, '重新 publish 后 publishedRevision = 新 revision');
  rev = pub2.body.revision;
  assert.deepEqual(normalizeRanking(pub2.body.ranking), normalizeRanking(st2.ranking), '重新 publish 快照应等于当前工作版 ranking');
  const board3 = await request('/api/public/events/' + EVENT + '/board');
  assert.equal(board3.body.publishedRevision, rev);
  assert.deepEqual(normalizeRanking(board3.body.ranking), normalizeRanking(st2.ranking));
  const st3 = await readState();
  assert.equal(st3.publishedRevision, rev, '重新 publish 后工作版 publishedRevision 同步');

  // 又拿旧 revision → 409
  const staleAgain = await attempt('A11', 'R2', 'miss', { expectedRevision: pub2.body.revision - 1, key: newKey('oldrev2') });
  expectError(staleAgain, 409, 'REVISION_CONFLICT', '重新公示后旧 revision 提交');
});

// ---------------------------------------------------------------------------
// 14 公示流：只在新公示/定稿时产生事件
// ---------------------------------------------------------------------------
test('14 公示流：作废/恢复不产生事件；新公示推送；Last-Event-ID 补发不重不漏', async () => {
  assert.equal(rev, 41, '进入公示流测试前 revision 应为 41（来自上一测试的追踪值）');

  const pubConn = await SseConnection.connect('/api/public/events/' + EVENT + '/stream', { timeoutMs: 5000 });
  try {
    const snap = await pubConn.waitForMessage((m) => m.event === 'published' && m.id === '41', 5000, 'public 初始快照 41');
    const data = JSON.parse(snap.data);
    assert.equal(data.eventId, EVENT, 'published data.eventId');
    assert.equal(data.published, true, 'published data.published 必须 true');
    assert.equal(data.revision, 41, 'published data.revision = publishedRevision');
    assert.equal(data.publishedRevision, 41, 'published data.publishedRevision');
    assert.equal(data.finalized, false, 'published data.finalized');
    assert.equal(data.ranking.length, 12, 'published data.ranking 12 行');
    assert.ok(data.publishedAt !== undefined, 'published data.publishedAt');
    assert.ok(!snap.data.includes('\n'), 'SSE data 必须是单行 JSON');
    assert.equal(pubConn.retry, '1000', 'SSE 首行 retry 必须 1000');

    const st = await readState();
    const a07 = st.attempts.find((a: any) => a.athleteId === 'A07' && a.routeId === 'R1' && a.kind === 'top' && a.status === 'valid');
    assert.ok(a07, '前置：A07 R1 top valid');

    // 作废 → 不产生公示事件
    const v = await voidReq(a07.id, '公示流测试：作废 A07 top');
    expectStatus(v, 200, '公示流前 void');
    rev = v.body.revision;
    await sleep(700);
    assert.equal(pubConn.messages.length, 1, '作废不得产生公示流事件，实际收到 ' + pubConn.messages.length);

    // 恢复 → 也不产生公示事件
    const r = await restoreReq(a07.id, '公示流测试：恢复 A07 top');
    expectStatus(r, 200, '公示流前 restore');
    rev = r.body.revision;
    await sleep(700);
    assert.equal(pubConn.messages.length, 1, '恢复不得产生公示流事件');

    // 重新公示 → 产生一条 published 事件
    const pb = await request('/api/events/' + EVENT + '/publish', { method: 'POST', token: chiefToken, body: { expectedRevision: rev } });
    expectStatus(pb, 200, '公示流 publish');
    rev = pb.body.revision;
    const ev = await pubConn.waitForMessage((m) => m.event === 'published' && m.id === String(rev), 5000, '新公示事件');
    const evData = JSON.parse(ev.data);
    assert.equal(evData.publishedRevision, rev, '新公示事件 publishedRevision 应等于新 revision');
    assert.equal(evData.revision, rev, '新公示事件 revision 应等于 publishedRevision');
    assert.deepEqual(normalizeRanking(evData.ranking), normalizeRanking(pb.body.ranking), '新公示事件 ranking 与发布响应一致');
    assert.equal(pubConn.messages.length, 2, '此刻应共收到 2 条公示事件（初始快照 + 新公示）');

    // Last-Event-ID=39 补发：只应补 41 与 44（39→41→44），升序不重不漏
    const hist = await SseConnection.connect('/api/public/events/' + EVENT + '/stream', { lastEventId: 39, timeoutMs: 5000 });
    try {
      await hist.waitForMessages((m) => m.event === 'published', 2, 5000, 'public 历史补发');
      await sleep(300);
      const ids = hist.messages.filter((m) => m.event === 'published').map((m) => Number(m.id));
      assert.deepEqual(ids, [41, 44], 'Last-Event-ID=39 应补发 41、44 两条公示事件，实际 ' + ids.join(','));
      for (const m of hist.messages) {
        const d = JSON.parse(m.data);
        assert.equal(d.ranking.length, 12, '每条补发事件必须含完整 ranking');
      }
    } finally {
      hist.close();
    }
  } finally {
    pubConn.close();
  }
});

// ---------------------------------------------------------------------------
// 15 工作版 SSE：无 Last-Event-ID 只 1 条快照；Last-Event-ID 补发；实时到达
// ---------------------------------------------------------------------------
test('15 工作版 SSE：无 Last-Event-ID 只收 1 条快照；带 N 补发 N+1..当前 不重不漏；新写入 ≤5s 到达', async () => {
  assert.equal(rev, 44, '进入工作版 SSE 测试前 revision 应为 44');
  assert.equal(rev, 44);

  // A. 无 Last-Event-ID：只收 1 条当前快照
  const live = await SseConnection.connect('/api/events/' + EVENT + '/stream', { token: chiefToken, timeoutMs: 5000 });
  let histConn: SseConnection | null = null;
  try {
    const first = await live.waitForMessage((m) => m.event === 'ranking', 5000, '工作版 SSE 首条快照');
    assert.equal(first.id, String(rev), '无 Last-Event-ID 首条 id 必须等于当前 revision ' + rev + '，实际 ' + first.id);
    const fd = JSON.parse(first.data);
    assert.equal(fd.eventId, EVENT, 'ranking data.eventId');
    assert.equal(fd.revision, rev, 'ranking data.revision 必须等于 id');
    assert.equal(typeof fd.status, 'string', 'ranking data 必须含 status');
    assert.equal(fd.finalized, false, 'ranking data.finalized');
    assert.ok('publishedRevision' in fd, 'ranking data 必须含 publishedRevision');
    assert.ok('publishedAt' in fd, 'ranking data 必须含 publishedAt');
    assert.equal(fd.ranking.length, 12, 'ranking data 必须含完整 12 行 ranking');
    assert.deepEqual(normalizeRanking(fd.ranking), normalizeRanking((await readState()).ranking), '首条快照 ranking = 当前工作版 ranking');
    assert.equal(live.retry, '1000', '工作版 SSE 首行 retry=1000');
    assert.ok(String(live.responseHeaders['content-type'] || '').includes('text/event-stream'), 'SSE Content-Type 必须 text/event-stream');

    await sleep(300);
    assert.equal(live.messages.filter((m) => m.event === 'ranking').length, 1, '无 Last-Event-ID 只应收到 1 条快照（不得回放全部历史）');

    // B. 带 Last-Event-ID=39 → 补发 40..44 每条一次，升序
    histConn = await SseConnection.connect('/api/events/' + EVENT + '/stream', { token: chiefToken, lastEventId: 39, timeoutMs: 5000 });
    const got = await histConn.waitForMessages((m) => m.event === 'ranking', 5, 5000, '工作版 SSE 历史补发 40..44');
    const ids = got.map((m) => Number(m.id));
    assert.deepEqual(ids, [40, 41, 42, 43, 44], 'Last-Event-ID=39 应补发 revision 40..44 恰各一条，实际 ' + ids.join(','));
    for (let i = 0; i < got.length; i++) {
      const d = JSON.parse(got[i].data);
      assert.equal(d.revision, ids[i], '补发事件 data.revision 必须与 id 一致');
      assert.equal(d.ranking.length, 12, '补发第 ' + ids[i] + ' 条必须含完整 12 行 ranking');
      assert.equal(typeof d.status, 'string', '补发事件 data 必须含 status');
      assert.ok('finalized' in d && 'publishedRevision' in d, '补发事件 data 必须含 finalized/publishedRevision');
    }
    await sleep(200);
    assert.equal(histConn.messages.filter((m) => m.event === 'ranking').length, 5, '补发不得重复：应恰好 5 条 ranking 事件');

    // C. 连接期间一次新写入实时到达 ≤5s
    const w1 = await attempt('A10', 'R2', 'miss', { expectedRevision: rev, key: newKey('sse-w1') });
    expectStatus(w1, 201, 'SSE 实时写入 1');
    rev = w1.body.revision;
    const live1 = await live.waitForMessage((m) => m.event === 'ranking' && m.id === String(rev), 5000, '工作版 SSE 实时事件');
    const ld1 = JSON.parse(live1.data);
    assert.equal(ld1.revision, rev, '实时事件 data.revision = 新 revision');
    assert.equal(ld1.ranking.length, 12, '实时事件含完整 ranking');
    const h1 = await histConn.waitForMessage((m) => m.event === 'ranking' && m.id === String(rev), 5000, '历史连接上的实时事件');
    assert.equal(JSON.parse(h1.data).revision, rev);

    // 再补 3 次写入（A10 R2 miss）完成数据布置 → rev 48
    for (let i = 0; i < 3; i++) {
      const w = await attempt('A10', 'R2', 'miss', { expectedRevision: rev, key: newKey('sse-w') });
      expectStatus(w, 201, 'SSE 阶段写入 ' + (i + 2));
      rev = w.body.revision;
    }
    assert.equal(rev, 48, 'SSE 测试结束时 revision 应为 48');
    const st = await readState();
    const a10 = rankingOf(st.ranking, 'A10')!;
    assert.equal(a10.attempts, 6, 'A10 经 4 次 miss 后 attempts 应为 6，实际 ' + a10.attempts);
  } finally {
    live.close();
    histConn?.close();
  }
});

// ---------------------------------------------------------------------------
// 16 CSV 同源
// ---------------------------------------------------------------------------
test('16 CSV：chief 与 judge 可取、?token= 可用、无令牌 401、格式与工作版 ranking 逐行一致', async () => {
  const st = await readState();
  const csvRes = await request('/api/events/' + EVENT + '/export.csv', { token: chiefToken });
  expectStatus(csvRes, 200, 'chief export.csv');
  assert.ok(String(csvRes.headers.get('content-type') || '').toLowerCase().includes('text/csv'), 'CSV Content-Type 必须是 text/csv，实际 ' + csvRes.headers.get('content-type'));
  assert.ok(String(csvRes.headers.get('content-type') || '').includes('charset=utf-8'), 'CSV Content-Type 必须 charset=utf-8');
  assert.equal(
    csvRes.headers.get('content-disposition'),
    'attachment; filename="lidian-2026-12.csv"',
    'CSV Content-Disposition 必须文件名 lidian-2026-12.csv，实际 ' + csvRes.headers.get('content-disposition'),
  );
  assertCsvMatches(csvRes.text, st.ranking, '定稿前 CSV 与工作版');

  // ?token= 查询参数亦可
  const byQuery = await request('/api/events/' + EVENT + '/export.csv?token=' + encodeURIComponent(chiefToken));
  expectStatus(byQuery, 200, 'chief export.csv?token=');
  assert.equal(byQuery.text, csvRes.text, '?token= 与请求头取到的 CSV 必须一致');

  // judge 也可取
  const jcsv = await request('/api/events/' + EVENT + '/export.csv', { token: judge1Token });
  expectStatus(jcsv, 200, 'judge export.csv');
  assert.equal(jcsv.text, csvRes.text, 'judge CSV 与 chief CSV 一致');
  const jquery = await request('/api/events/' + EVENT + '/export.csv?token=' + encodeURIComponent(judge1Token));
  expectStatus(jquery, 200, 'judge export.csv?token=');

  // 无令牌 401
  const no = await request('/api/events/' + EVENT + '/export.csv');
  expectError(no, 401, 'UNAUTHENTICATED', '无令牌 export.csv');

  // 再取一次工作版确认同一时刻一致：逐行
  const st2 = await readState();
  assert.deepEqual(normalizeRanking(st2.ranking), normalizeRanking(st.ranking), 'CSV 取用前后工作版 ranking 一致（无并发写）');
  assertCsvMatches(csvRes.text, st2.ranking, '同一时刻 GET 工作版比对');
  assert.equal(st2.revision, rev);
});

// ---------------------------------------------------------------------------
// 17 性能采样
// ---------------------------------------------------------------------------
test('17 性能：预热后 20 次 GET 与 20 次新增尝试，P95 ≤1000ms 并输出 PERF 行', async () => {
  assert.equal(rev, 48, '进入性能测试前 revision 应为 48');
  // 预热：2 次写入（A01 R2 不是锁定线路）
  for (let i = 0; i < 2; i++) {
    const w = await attempt('A01', 'R2', 'miss', { expectedRevision: rev, key: newKey('perf-warm') });
    expectStatus(w, 201, '性能预热写');
    rev = w.body.revision;
  }

  const getTimes: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const r = await request('/api/events/' + EVENT, { token: chiefToken });
    const dt = performance.now() - t0;
    expectStatus(r, 200, '性能采样 GET');
    getTimes.push(dt);
  }

  const writeTimes: number[] = [];
  for (let i = 0; i < 20; i++) {
    const t0 = performance.now();
    const w = await attempt('A01', 'R2', 'miss', { expectedRevision: rev, key: newKey('perf-w') });
    const dt = performance.now() - t0;
    expectStatus(w, 201, '性能采样写');
    rev = w.body.revision;
    writeTimes.push(dt);
  }

  const p95Get = p95(getTimes);
  const p95Write = p95(writeTimes);
  console.log('PERF p95_get_ms=' + p95Get.toFixed(1) + ' p95_write_ms=' + p95Write.toFixed(1));
  assert.ok(p95Get <= 1000, 'GET 工作版 P95 必须 ≤1000ms，实际 ' + p95Get.toFixed(1));
  assert.ok(p95Write <= 1000, '新增尝试 P95 必须 ≤1000ms，实际 ' + p95Write.toFixed(1));

  assert.equal(rev, 70, '性能测试结束时 revision 应为 70，实际 ' + rev);
  const st = await readState();
  assert.equal(rankingOf(st.ranking, 'A01')!.attempts, 25, 'A01 经 2 次预热 + 20 次采样后 attempts 应为 25');
  assert.equal(st.attempts.length, 56, '性能测试结束尝试总数应为 56，实际 ' + st.attempts.length);
});

// ---------------------------------------------------------------------------
// 18 定稿：未公示改动 409；先公示再定稿；定稿后全面 409；CSV 与公示榜一致
// ---------------------------------------------------------------------------
test('18 定稿：UNPUBLISHED_CHANGES → publish → finalize → 定稿后全部写接口 409 EVENT_FINALIZED', async () => {
  assert.equal(rev, 70, '进入定稿测试前 revision 应为 70');
  const stBefore = await readState();
  assert.equal(stBefore.publishedRevision, 44, '进入定稿前 publishedRevision 仍为 44（存在未公示改动）');
  assert.notEqual(stBefore.revision, stBefore.publishedRevision, '此时存在未公示改动');

  // judge 不能 finalize / publish
  const jf = await request('/api/events/' + EVENT + '/finalize', { method: 'POST', token: judge1Token, body: { expectedRevision: rev } });
  expectError(jf, 403, 'FORBIDDEN', 'judge finalize');
  const jp = await request('/api/events/' + EVENT + '/publish', { method: 'POST', token: judge1Token, body: { expectedRevision: rev } });
  expectError(jp, 403, 'FORBIDDEN', 'judge publish');

  // 未公示改动 → finalize 409 UNPUBLISHED_CHANGES
  const badFinal = await request('/api/events/' + EVENT + '/finalize', { method: 'POST', token: chiefToken, body: { expectedRevision: rev } });
  expectError(badFinal, 409, 'UNPUBLISHED_CHANGES', '有未公示改动时 finalize');
  assert.equal((await readState()).revision, rev, 'UNPUBLISHED_CHANGES 后 revision 不变');

  // 先 publish，再 finalize
  const pub = await request('/api/events/' + EVENT + '/publish', { method: 'POST', token: chiefToken, body: { expectedRevision: rev } });
  expectStatus(pub, 200, '定稿前最后一次 publish');
  assert.equal(pub.body.revision, rev + 1, 'publish revision +1');
  rev = pub.body.revision; // 71
  const stAfterPub = await readState();
  assert.equal(stAfterPub.publishedRevision, rev, 'publish 后 publishedRevision=revision');
  assert.deepEqual(normalizeRanking(stAfterPub.ranking), normalizeRanking(pub.body.ranking), 'publish 返回 ranking=工作版');

  // 定稿前取 CSV：与工作版 ranking 逐行一致（也要与 public board 一致）
  const csvBefore = await request('/api/events/' + EVENT + '/export.csv', { token: chiefToken });
  expectStatus(csvBefore, 200, '定稿前 CSV');
  assertCsvMatches(csvBefore.text, stAfterPub.ranking, '定稿前 CSV vs 工作版');

  // 定稿
  const fin = await request('/api/events/' + EVENT + '/finalize', { method: 'POST', token: chiefToken, body: { expectedRevision: rev } });
  expectStatus(fin, 200, 'finalize');
  assert.equal(fin.body.revision, rev + 1, 'finalize 后 revision +1');
  assert.equal(fin.body.status, 'final', 'finalize 后 status 必须 final');
  assert.equal(fin.body.finalized, true, 'finalize 后 finalized 必须 true');
  assert.equal(fin.body.publishedRevision, fin.body.revision, 'finalize 后 publishedRevision = 新 revision');
  assert.equal(normalizeRanking(fin.body.ranking).length, 12, 'finalize 响应 ranking 12 行');
  rev = fin.body.revision; // 72

  const stFinal = await readState();
  assert.equal(stFinal.status, 'final', 'GET 工作版 status 必须 final');
  assert.equal(stFinal.finalized, true, 'GET 工作版 finalized 必须 true');
  assert.equal(stFinal.revision, rev, 'GET 工作版 revision');
  assert.equal(stFinal.publishedRevision, rev, 'GET 工作版 publishedRevision = revision');
  assert.deepEqual(normalizeRanking(stFinal.ranking), normalizeRanking(stAfterPub.ranking), '定稿不改变排名内容');

  // public board finalized=true，ranking 与工作版 / CSV 一致
  const board = await request('/api/public/events/' + EVENT + '/board');
  expectStatus(board, 200, '定稿后 public board');
  assert.equal(board.body.published, true);
  assert.equal(board.body.finalized, true, '定稿后 public board finalized 必须 true');
  assert.equal(board.body.publishedRevision, rev, '定稿后 public board publishedRevision = revision');
  assert.deepEqual(normalizeRanking(board.body.ranking), normalizeRanking(stFinal.ranking), '定稿后 public board ranking = 工作版 ranking');

  const csvAfter = await request('/api/events/' + EVENT + '/export.csv', { token: chiefToken });
  expectStatus(csvAfter, 200, '定稿后 CSV');
  assertCsvMatches(csvAfter.text, board.body.ranking, '定稿后 CSV vs 公示榜');
  assertCsvMatches(csvAfter.text, stFinal.ranking, '定稿后 CSV vs 工作版');
  assert.equal(csvAfter.text, csvBefore.text, '定稿前后 CSV 内容一致（排名未变）');

  // 定稿后一切写请求 → 409 EVENT_FINALIZED
  const stNow = await readState();
  const someValid = stNow.attempts.find((a: any) => a.status === 'valid');
  const someVoided = stNow.attempts.find((a: any) => a.status === 'voided');
  assert.ok(someValid, '前置：有 valid 尝试');
  assert.ok(someVoided, '前置：有 voided 尝试');

  const newKeyAttempt = await attempt('A11', 'R4', 'miss', { expectedRevision: rev, key: newKey('final-new') });
  expectError(newKeyAttempt, 409, 'EVENT_FINALIZED', '定稿后新增尝试');
  assert.equal(newKeyAttempt.body.error.currentRevision, rev, 'EVENT_FINALIZED 必须带 currentRevision');

  const vRes = await voidReq(someValid.id, '定稿后作废');
  expectError(vRes, 409, 'EVENT_FINALIZED', '定稿后 void');
  const rRes = await restoreReq(someVoided.id, '定稿后恢复');
  expectError(rRes, 409, 'EVENT_FINALIZED', '定稿后 restore');
  const pRes = await request('/api/events/' + EVENT + '/publish', { method: 'POST', token: chiefToken, body: { expectedRevision: rev } });
  expectError(pRes, 409, 'EVENT_FINALIZED', '定稿后 publish');
  const f2 = await request('/api/events/' + EVENT + '/finalize', { method: 'POST', token: chiefToken, body: { expectedRevision: rev } });
  expectError(f2, 409, 'EVENT_FINALIZED', '定稿后再次 finalize');
  const oRes = await request('/api/events/' + EVENT + '/open', { method: 'POST', token: chiefToken, body: { expectedRevision: rev } });
  expectError(oRes, 409, 'EVENT_FINALIZED', '定稿后 open');

  const afterAll = await readState();
  assert.equal(afterAll.revision, rev, '定稿后 409 调用不得改变 revision');
  assert.equal(afterAll.attempts.length, stNow.attempts.length, '定稿后 409 调用不得改变尝试数');
  assert.equal(afterAll.audits.length, stNow.audits.length, '定稿后 409 调用不得改变审计数');
  assert.deepEqual(normalizeRanking(afterAll.ranking), normalizeRanking(stNow.ranking), '定稿后 409 调用不得改变排名');

  // 定稿后幂等重放仍然 200 deduplicated=true（3.3 第 3 步优先于状态校验）
  const replay = await attempt('A04', 'R2', 'zone', { expectedRevision: 0, key: savedIdemKey });
  expectStatus(replay, 200, '定稿后幂等重放');
  assert.equal(replay.body.deduplicated, true, '定稿后幂等重放必须 deduplicated=true');
  assert.equal(replay.body.attempt.id, savedIdemAttemptId, '定稿后幂等重放返回原尝试');
  assert.equal(replay.body.revision, rev, '定稿后幂等重放不改变 revision');
});

test('19 定稿后只读与 SSE 快照仍可读（收尾核对）', async () => {
  const st = await readState();
  assert.equal(st.status, 'final');
  assert.equal(st.finalized, true);
  assert.equal(st.revision, st.publishedRevision);
  assertRankingShape(st.ranking, '定稿后最终 ranking');
  assertAttemptsSorted(st.attempts, '定稿后 attempts 排序');

  const board = await request('/api/public/events/' + EVENT + '/board');
  assert.equal(board.body.finalized, true);
  assert.deepEqual(normalizeRanking(board.body.ranking), normalizeRanking(st.ranking), '终态 public board = 工作版');

  // 工作版 SSE 无 Last-Event-ID 快照：id 必须等于当前 revision
  const conn = await SseConnection.connect('/api/events/' + EVENT + '/stream', { token: chiefToken, timeoutMs: 5000 });
  try {
    const m = await conn.waitForMessage((x) => x.event === 'ranking', 5000, '终态工作版 SSE 快照');
    assert.equal(m.id, String(st.revision), '终态 SSE 快照 id = revision');
    const d = JSON.parse(m.data);
    assert.equal(d.finalized, true, '终态 SSE 快照 finalized=true');
    assert.equal(d.status, 'final', '终态 SSE 快照 status=final');
    assert.deepEqual(normalizeRanking(d.ranking), normalizeRanking(st.ranking), '终态 SSE 快照 ranking = 工作版');
  } finally {
    conn.close();
  }
});
