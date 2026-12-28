// 固定种子数据（唯一数据源）。所有名称、编号、账号与口令均为原创合成的本地测试数据。

export interface SeedUser {
  username: string;
  passphrase: string;
  role: 'chief' | 'judge';
  displayName: string;
  assignedRoutes: string[];
}

export const EVENT_ID = 'lidian-2026-12';

export const SEED_EVENT = {
  id: EVENT_ID,
  title: '砾点抱石月赛 · 十二月场',
  status: 'scheduled' as 'scheduled' | 'open' | 'final',
  revision: 0,
  publishedRevision: null as number | null,
  publishedAt: null as string | null,
  finalized: false,
  openedAt: null as string | null,
  createdAt: '2026-12-01T00:00:00.000Z',
};

export const SEED_ROUTES = [
  { routeId: 'R1', name: '起砾线', color: '青' },
  { routeId: 'R2', name: '折光面', color: '黄' },
  { routeId: 'R3', name: '悬臂梁', color: '橙' },
  { routeId: 'R4', name: '压轴角', color: '紫' },
];

export const SEED_ATHLETES = Array.from({ length: 12 }, (_, i) => ({
  athleteId: 'A' + String(i + 1).padStart(2, '0'),
}));

export const SEED_USERS: SeedUser[] = [
  { username: 'chief', passphrase: 'lidian-chief-2026', role: 'chief', displayName: '裁判长', assignedRoutes: ['R1', 'R2', 'R3', 'R4'] },
  { username: 'judge-r1', passphrase: 'lidian-judge-2026', role: 'judge', displayName: '线路裁判 R1', assignedRoutes: ['R1'] },
  { username: 'judge-r2', passphrase: 'lidian-judge-2026', role: 'judge', displayName: '线路裁判 R2', assignedRoutes: ['R2'] },
  { username: 'judge-r3', passphrase: 'lidian-judge-2026', role: 'judge', displayName: '线路裁判 R3', assignedRoutes: ['R3'] },
  { username: 'judge-r4', passphrase: 'lidian-judge-2026', role: 'judge', displayName: '线路裁判 R4', assignedRoutes: ['R4'] },
];
