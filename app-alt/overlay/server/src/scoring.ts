// 计分与排名的唯一纯函数口径：工作版 GET、CSV 与投影读模型共用同一个 computeRanking。
export interface RankingRow {
  rank: number;
  athleteId: string;
  tops: number;
  zones: number;
  attempts: number;
}

export interface AttemptLike {
  athleteId: string;
  routeId: string;
  kind: string;
  status: string;
}

export interface AttemptHistoryDoc extends AttemptLike {
  statusHistory?: Array<{ revision: number; status: string }>;
  createdRevision?: number;
}

export function computeRanking(attempts: readonly AttemptLike[], athleteIds: readonly string[]): RankingRow[] {
  const stats = new Map<string, { tops: number; zones: number; attempts: number; topRoutes: Set<string>; zoneRoutes: Set<string> }>();
  for (const id of athleteIds) stats.set(id, { tops: 0, zones: 0, attempts: 0, topRoutes: new Set(), zoneRoutes: new Set() });
  for (const a of attempts) {
    if (a.status !== 'valid') continue;
    const s = stats.get(a.athleteId);
    if (!s) continue;
    s.attempts += 1;
    if (a.kind === 'top') { s.topRoutes.add(a.routeId); s.zoneRoutes.add(a.routeId); }
    else if (a.kind === 'zone') { s.zoneRoutes.add(a.routeId); }
  }
  const rows = athleteIds.map((athleteId) => {
    const s = stats.get(athleteId)!;
    return { athleteId, tops: s.topRoutes.size, zones: s.zoneRoutes.size, attempts: s.attempts };
  });
  rows.sort((x, y) => {
    if (x.tops !== y.tops) return y.tops - x.tops;
    if (x.zones !== y.zones) return y.zones - x.zones;
    if (x.attempts !== y.attempts) return x.attempts - y.attempts;
    return x.athleteId < y.athleteId ? -1 : x.athleteId > y.athleteId ? 1 : 0;
  });
  return rows.map((r, i) => ({ rank: i + 1, athleteId: r.athleteId, tops: r.tops, zones: r.zones, attempts: r.attempts }));
}

export function attemptStatusAt(doc: AttemptHistoryDoc, revision: number): string | null {
  const hist = Array.isArray(doc.statusHistory) ? doc.statusHistory : [];
  let status: string | null = null;
  for (const h of hist) {
    if (h.revision <= revision) status = h.status;
  }
  if (status === null && doc.createdRevision !== undefined && doc.createdRevision <= revision) status = doc.status;
  return status;
}

export function computeRankingAsOf(docs: readonly AttemptHistoryDoc[], revision: number, athleteIds: readonly string[]): RankingRow[] {
  const view: AttemptLike[] = [];
  for (const d of docs) {
    const st = attemptStatusAt(d, revision);
    if (st) view.push({ athleteId: d.athleteId, routeId: d.routeId, kind: d.kind, status: st });
  }
  return computeRanking(view, athleteIds);
}
