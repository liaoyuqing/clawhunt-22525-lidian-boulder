/**
 * 计分与排名的纯函数期望模型：只依据 CONTRACT.md 第 2 节的口径从尝试列表计算。
 * 测试用它与服务端返回的 ranking 做精确对照。
 */
export interface AttemptLike {
  athleteId: string;
  routeId: string;
  kind: string;
  status: string;
}

export interface RankingRow {
  rank: number;
  athleteId: string;
  tops: number;
  zones: number;
  attempts: number;
}

export const ATHLETE_IDS: string[] = Array.from({ length: 12 }, (_, i) => 'A' + String(i + 1).padStart(2, '0'));

export function computeRanking(attempts: AttemptLike[]): RankingRow[] {
  const rows = ATHLETE_IDS.map((athleteId) => {
    const valid = attempts.filter((a) => a.athleteId === athleteId && a.status === 'valid');
    const tops = new Set(valid.filter((a) => a.kind === 'top').map((a) => a.routeId)).size;
    const zones = new Set(valid.filter((a) => a.kind === 'zone' || a.kind === 'top').map((a) => a.routeId)).size;
    return { athleteId, tops, zones, attempts: valid.length };
  });
  rows.sort((a, b) => b.tops - a.tops || b.zones - a.zones || a.attempts - b.attempts || a.athleteId.localeCompare(b.athleteId));
  return rows.map((r, i) => ({ rank: i + 1, athleteId: r.athleteId, tops: r.tops, zones: r.zones, attempts: r.attempts }));
}

export function normalizeRanking(rows: any[]): RankingRow[] {
  return (rows || []).map((r: any) => ({ rank: r.rank, athleteId: r.athleteId, tops: r.tops, zones: r.zones, attempts: r.attempts }));
}

export function rankingOf(rows: any[], athleteId: string): RankingRow | undefined {
  return normalizeRanking(rows).find((r) => r.athleteId === athleteId);
}

export function rankingText(rows: any[]): string {
  return normalizeRanking(rows).map((r) => r.rank + '.' + r.athleteId + ' ' + r.tops + '/' + r.zones + '/' + r.attempts).join(' | ');
}
