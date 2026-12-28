// 砾点抱石月赛 · 记分与公示榜 —— 替代解前端（Preact + Vite + TypeScript）。
// 三端视图：裁判长（桌面）、线路裁判（平板）、观众（/board）。同一前端工程按角色/路径呈现。
import { render } from 'preact';
import { useEffect, useRef, useState } from 'preact/hooks';
import './styles.css';

const EVENT_ID = 'lidian-2026-12';
const SESSION_KEY = 'lidian.session.v1';
const QUEUE_KEY = 'lidian.pending.v1';

const KIND_LABEL: Record<string, string> = { miss: '未到区', zone: '到区', top: '完攀' };
const kindLabel = (k: string): string => KIND_LABEL[k] || k;

interface SessionUser { username: string; role: 'chief' | 'judge'; displayName: string; assignedRoutes: string[]; }
interface StoredSession { token: string; user: SessionUser; }
interface RankingRow { rank: number; athleteId: string; tops: number; zones: number; attempts: number; }
interface AttemptView {
  id: string; eventId: string; athleteId: string; routeId: string; kind: string; seq: number;
  status: string; idempotencyKey: string; recordedBy: string; recordedAt: string;
  voidedBy?: string; voidedAt?: string; voidReason?: string;
}
interface AuditView { id: string; eventId: string; attemptId: string; action: string; actor: string; at: string; reason: string; before: any; after: any; }
interface RouteView { routeId: string; name: string; color: string; }
interface WorkState {
  event: { id: string; title: string; status: string; finalized: boolean; revision: number; publishedRevision: number | null; publishedAt: string | null };
  athletes: { athleteId: string }[];
  routes: RouteView[];
  revision: number; status: string; finalized: boolean; publishedRevision: number | null;
  publishedAt?: string | null;
  ranking: RankingRow[]; attempts: AttemptView[]; audits: AuditView[];
}
interface QueueItem { idempotencyKey: string; athleteId: string; routeId: string; kind: string; expectedRevision: number; }

function readSession(): StoredSession | null {
  try { const raw = sessionStorage.getItem(SESSION_KEY); if (!raw) return null; const p = JSON.parse(raw); if (p && p.token && p.user) return p; } catch { /* 读不到就重新登录 */ }
  return null;
}
function readQueue(): QueueItem[] {
  try { const raw = localStorage.getItem(QUEUE_KEY); if (!raw) return []; const p = JSON.parse(raw); return Array.isArray(p) ? p : []; } catch { return []; }
}
function makeKey(): string {
  return 'k-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 12);
}
async function apiFetch(path: string, options: any, token?: string): Promise<{ status: number; data: any }> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (options && options.headers) Object.assign(headers, options.headers);
  if (token) headers['X-Session-Token'] = token;
  const res = await fetch(path, { ...options, headers });
  let data: any = null;
  try { data = await res.json(); } catch { data = null; }
  return { status: res.status, data };
}

// ---------------- 登录页 ----------------
function LoginPage({ onLogin }: { onLogin: (s: StoredSession) => void }) {
  const [username, setUsername] = useState('');
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState('');
  async function submit(e: any) {
    e.preventDefault();
    setError('');
    try {
      const r = await apiFetch('/api/login', { method: 'POST', body: JSON.stringify({ username, passphrase }) });
      if (r.status === 200 && r.data && r.data.token) {
        onLogin({ token: r.data.token, user: r.data.user });
      } else {
        setError('用户名或口令不正确');
      }
    } catch {
      setError('网络不可用，请稍后重试');
    }
  }
  return (
    <main className="login-page">
      <h1>砾点抱石月赛 · 记分与公示榜</h1>
      <form className="login-form" onSubmit={submit}>
        <label htmlFor="login-username">用户名</label>
        <input id="login-username" data-testid="login-username" name="username" autoComplete="username"
          value={username} onInput={(e: any) => setUsername(e.currentTarget.value)} />
        <label htmlFor="login-passphrase">口令</label>
        <input id="login-passphrase" data-testid="login-passphrase" name="passphrase" type="password"
          autoComplete="current-password" value={passphrase} onInput={(e: any) => setPassphrase(e.currentTarget.value)} />
        <button data-testid="login-submit" type="submit">登录</button>
        <div data-testid="login-error" role="alert" className="error-text">{error}</div>
      </form>
      <p className="spectator-entry"><a data-testid="spectator-link" href="/board">观众榜</a>（无需登录）</p>
    </main>
  );
}

// ---------------- 工作版：裁判长 / 线路裁判 ----------------
function WorkPage({ session, onLogout }: { session: StoredSession; onLogout: () => void }) {
  const [work, setWork] = useState<WorkState | null>(null);
  const workRef = useRef<WorkState | null>(null);
  workRef.current = work;
  const [live, setLive] = useState('已登录：' + session.user.displayName);
  const [esOpen, setEsOpen] = useState(false);
  const [online, setOnline] = useState(typeof navigator !== 'undefined' ? navigator.onLine : true);
  const [queue, setQueue] = useState<QueueItem[]>(() => (session.user.role === 'judge' ? readQueue() : []));
  const queueRef = useRef<QueueItem[]>(queue);
  queueRef.current = queue;
  const [entryStatus, setEntryStatus] = useState('还没有点记');
  const [chiefEntryStatus, setChiefEntryStatus] = useState('还没有记分');

  const announce = (text: string): void => setLive(text);

  const refresh = async (): Promise<WorkState | null> => {
    try {
      const r = await apiFetch('/api/events/' + EVENT_ID, {}, session.token);
      if (r.status === 200) { workRef.current = r.data; setWork(r.data); return r.data; }
    } catch { /* 网络抖动，稍后重连再刷 */ }
    return null;
  };

  useEffect(() => { void refresh(); }, []);
  useEffect(() => {
    const on = (): void => setOnline(true);
    const off = (): void => setOnline(false);
    window.addEventListener('online', on);
    window.addEventListener('offline', off);
    return () => { window.removeEventListener('online', on); window.removeEventListener('offline', off); };
  }, []);

  // 工作版 SSE：EventSource 自动重连并带 Last-Event-ID；按 revision 去重，跳号时 GET 对齐。
  useEffect(() => {
    const es = new EventSource('/api/events/' + EVENT_ID + '/stream?token=' + encodeURIComponent(session.token));
    es.onopen = () => setEsOpen(true);
    es.onerror = () => setEsOpen(false);
    es.addEventListener('ranking', (ev: any) => {
      try {
        const d = JSON.parse(ev.data);
        const cur = workRef.current;
        if (!cur) return;
        if (typeof d.revision !== 'number' || d.revision <= cur.revision) return; // 已处理过的版本忽略
        if (d.revision === cur.revision + 1) {
          const next: WorkState = { ...cur, revision: d.revision, status: d.status, finalized: !!d.finalized,
            publishedRevision: d.publishedRevision === undefined ? null : d.publishedRevision,
            publishedAt: d.publishedAt === undefined ? null : d.publishedAt, ranking: d.ranking || cur.ranking };
          workRef.current = next; setWork(next);
          announce('名次更新：修订 ' + d.revision + '，第 1 名 ' + (d.ranking && d.ranking[0] ? d.ranking[0].athleteId : '-'));
          void refresh();
        } else {
          void refresh(); // 版本跳号：重新对齐
        }
      } catch { /* 忽略坏帧 */ }
    });
    return () => es.close();
  }, [session.token]);

  const saveQueue = (next: QueueItem[]): void => {
    queueRef.current = next; setQueue(next);
    try { localStorage.setItem(QUEUE_KEY, JSON.stringify(next)); } catch { /* 存储不可用 */ }
  };
  const enqueue = (item: QueueItem): void => { saveQueue([...queueRef.current, item]); };

  // 一次提交：遇到 REVISION_CONFLICT 自动 GET 刷新后用同一 key 重试一次。
  const submitAttempt = async (item: QueueItem): Promise<'ok' | 'network' | 'rejected'> => {
    let rev = item.expectedRevision;
    for (let i = 0; i < 2; i++) {
      let res: Response;
      try {
        res = await fetch('/api/events/' + EVENT_ID + '/attempts', {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Token': session.token },
          body: JSON.stringify({ athleteId: item.athleteId, routeId: item.routeId, kind: item.kind, expectedRevision: rev, idempotencyKey: item.idempotencyKey }),
        });
      } catch { return 'network'; }
      let data: any = null;
      try { data = await res.json(); } catch { data = null; }
      if (res.status === 200 || res.status === 201) {
        const a = data.attempt || {};
        const text = '已记录 ' + a.athleteId + ' ' + a.routeId + ' ' + kindLabel(a.kind) + '（第 ' + a.seq + ' 次尝试）';
        setEntryStatus(text); setChiefEntryStatus(text); announce(text);
        const cur = workRef.current;
        if (cur) {
          const next: WorkState = { ...cur, revision: data.revision, ranking: data.ranking || cur.ranking };
          workRef.current = next; setWork(next);
        }
        void refresh();
        return 'ok';
      }
      const code = data && data.error ? data.error.code : '';
      if (code === 'REVISION_CONFLICT' && i === 0) {
        announce('版本冲突：已刷新到最新版本，正在用同一请求重试');
        const fresh = await refresh();
        if (fresh) rev = fresh.revision; else return 'network';
        continue;
      }
      announce('点记失败：' + (data && data.error ? data.error.message : String(res.status)));
      return 'rejected';
    }
    return 'rejected';
  };

  const flushQueue = async (): Promise<void> => {
    let guard = 0;
    while (queueRef.current.length > 0 && guard < 100) {
      guard++;
      const item = queueRef.current[0];
      const out = await submitAttempt(item);
      if (out === 'network') break;
      saveQueue(queueRef.current.slice(1));
    }
  };

  useEffect(() => {
    const onOnline = (): void => { setOnline(true); void flushQueue(); };
    window.addEventListener('online', onOnline);
    return () => window.removeEventListener('online', onOnline);
  }, []);

  const isJudge = session.user.role === 'judge';
  const connStatus: string = (!online || (isJudge && queue.length > 0)) ? '离线待同步' : (esOpen ? '在线' : '重连中');

  if (!work) {
    return (
      <main className="app-shell">
        <div className="topbar">
          <span data-testid="role-badge">{isJudge ? '线路裁判' : '裁判长'}</span>
          <span data-testid="connection-status">{connStatus}</span>
        </div>
        <p>正在加载…</p>
      </main>
    );
  }

  const revisionText = '修订 ' + work.revision;
  return (
    <main className="app-shell">
      <header className="topbar">
        <h1>{work.event.title}</h1>
        <span data-testid="role-badge">{isJudge ? '线路裁判' : '裁判长'}</span>
        <span data-testid="live-revision">{revisionText}</span>
        <span data-testid="connection-status">{connStatus}</span>
        <button type="button" onClick={onLogout} className="logout-btn">退出</button>
      </header>
      <div data-testid="live-region" aria-live="polite" role="status" className="live-region">{live}</div>
      {isJudge
        ? <JudgeView session={session} work={work} queue={queue} setQueue={saveQueue} entryStatus={entryStatus}
            submitAttempt={submitAttempt} announce={announce} refresh={refresh} />
        : <ChiefView session={session} work={work} entryStatus={chiefEntryStatus} setEntryStatus={setChiefEntryStatus} announce={announce} refresh={refresh} />}
    </main>
  );
}

// ---------------- 裁判长视图 ----------------
function ChiefView(props: {
  session: StoredSession; work: WorkState; entryStatus: string;
  setEntryStatus: (t: string) => void; announce: (t: string) => void; refresh: () => Promise<WorkState | null>;
}) {
  const { session, work, entryStatus, setEntryStatus, announce, refresh } = props;
  const [chiefRoute, setChiefRoute] = useState(work.routes[0] ? work.routes[0].routeId : 'R1');
  const [chiefAthlete, setChiefAthlete] = useState('A01');
  const [selectedAttemptId, setSelectedAttemptId] = useState('');
  const [arbReason, setArbReason] = useState('');

  const doWrite = async (path: string, body: any, okText: string): Promise<boolean> => {
    const r = await apiFetch(path, { method: 'POST', body: JSON.stringify(body) }, session.token);
    if (r.status === 200) { announce(okText); await refresh(); return true; }
    announce('操作失败：' + (r.data && r.data.error ? r.data.error.message : String(r.status)));
    if (r.data && r.data.currentRevision !== undefined) await refresh();
    return false;
  };

  const quickAttempt = async (kind: string): Promise<void> => {
    const key = makeKey();
    const send = async (rev: number) => apiFetch('/api/events/' + EVENT_ID + '/attempts', { method: 'POST',
      body: JSON.stringify({ athleteId: chiefAthlete, routeId: chiefRoute, kind, expectedRevision: rev, idempotencyKey: key }) }, session.token);
    let r = await send(work.revision);
    if (r.status === 409 && r.data && r.data.error && r.data.error.code === 'REVISION_CONFLICT') {
      announce('版本冲突：已刷新到最新版本，正在用同一幂等键重试');
      const fresh = await refresh();
      if (fresh) r = await send(fresh.revision);
    }
    if (r.status === 200 || r.status === 201) {
      const a = r.data.attempt || {};
      const text = '已记录 ' + a.athleteId + ' ' + a.routeId + ' ' + kindLabel(a.kind) + '（第 ' + a.seq + ' 次尝试）';
      setEntryStatus(text);
      announce(text);
      await refresh();
    } else {
      announce('记分失败：' + (r.data && r.data.error ? r.data.error.message : String(r.status)));
      if (r.data && (r.data.error || {}).code === 'REVISION_CONFLICT') await refresh();
    }
  };

  const selected = work.attempts.find((a) => a.id === selectedAttemptId) || null;

  const confirmArb = async (): Promise<void> => {
    if (!selected) return;
    const action = selected.status === 'valid' ? 'void' : 'restore';
    const path = '/api/events/' + EVENT_ID + '/attempts/' + encodeURIComponent(selected.id) + '/' + action;
    const ok = await doWrite(path, { reason: arbReason, expectedRevision: work.revision }, action === 'void' ? '已作废该尝试并写入审计' : '已恢复该尝试并写入审计');
    if (ok) { setSelectedAttemptId(''); setArbReason(''); }
  };

  const leader = work.ranking.length > 0 ? work.ranking[0] : null;
  return (
    <div className="work-grid">
      <section className="card wide">
        <h2>赛事控制</h2>
        <p>状态：{work.status}{work.finalized ? ' · 已定稿' : ''} · 修订 {work.revision} · 公示版 {work.publishedRevision === null ? '无' : work.publishedRevision}</p>
        {work.status === 'scheduled' && (
          <button data-testid="open-event" type="button" onClick={() => { void doWrite('/api/events/' + EVENT_ID + '/open', { expectedRevision: work.revision }, '已开赛 (revision ' + (work.revision + 1) + ')'); }}>开赛</button>
        )}
        <div className="row gap">
          <button data-testid="publish-button" type="button" onClick={() => { void doWrite('/api/events/' + EVENT_ID + '/publish', { expectedRevision: work.revision }, '已公示 (公示版 ' + (work.revision + 1) + ')'); }}>公示</button>
          <button data-testid="finalize-button" type="button" onClick={() => { void doWrite('/api/events/' + EVENT_ID + '/finalize', { expectedRevision: work.revision }, '已定稿'); }}>定稿</button>
          <a data-testid="export-csv" className="action-link" href={'/api/events/' + EVENT_ID + '/export.csv?token=' + encodeURIComponent(session.token)}>导出 CSV</a>
        </div>
      </section>

      <section className="card">
        <h2>实时名次</h2>
        <div className="table-wrap">
          <table data-testid="ranking-table" className="rank-table">
            <thead><tr><th>名次</th><th>选手</th><th>完攀</th><th>到区</th><th>尝试</th></tr></thead>
            <tbody>
              {work.ranking.map((r) => (
                <tr data-testid={'ranking-row-' + r.athleteId} key={r.athleteId}>
                  <td data-testid={'rank-' + r.athleteId}>{r.rank}</td>
                  <td>{r.athleteId}</td>
                  <td data-testid={'tops-' + r.athleteId}>{r.tops}</td>
                  <td data-testid={'zones-' + r.athleteId}>{r.zones}</td>
                  <td data-testid={'attempts-' + r.athleteId}>{r.attempts}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
        <p className="muted">{leader ? '当前第 1 名：' + leader.athleteId : ''}</p>
      </section>

      <section className="card">
        <h2>裁判长快速记分</h2>
        <div className="field-row">
          <label htmlFor="chief-athlete">选手</label>
          <select id="chief-athlete" data-testid="chief-athlete" value={chiefAthlete} onChange={(e: any) => setChiefAthlete(e.currentTarget.value)}>
            {work.athletes.map((a) => <option key={a.athleteId} value={a.athleteId}>{a.athleteId}</option>)}
          </select>
          <label htmlFor="chief-route">线路</label>
          <select id="chief-route" data-testid="chief-route" value={chiefRoute} onChange={(e: any) => setChiefRoute(e.currentTarget.value)}>
            {work.routes.map((r) => <option key={r.routeId} value={r.routeId}>{r.routeId} {r.name}</option>)}
          </select>
        </div>
        <div className="row gap kind-row">
          <button data-testid="chief-kind-miss" type="button" className="kind-btn" onClick={() => void quickAttempt('miss')}>未到区</button>
          <button data-testid="chief-kind-zone" type="button" className="kind-btn" onClick={() => void quickAttempt('zone')}>到区</button>
          <button data-testid="chief-kind-top" type="button" className="kind-btn" onClick={() => void quickAttempt('top')}>完攀</button>
        </div>
        <p data-testid="chief-entry-status">{entryStatus}</p>
      </section>

      <section className="card wide">
        <h2>尝试列表</h2>
        <ul data-testid="attempt-list" className="attempt-list">
          {work.attempts.map((a) => (
            <li key={a.id} data-testid="attempt-row" data-attempt-id={a.id} data-athlete-id={a.athleteId}
              data-route-id={a.routeId} data-seq={String(a.seq)} data-status={a.status}
              className={'attempt-row ' + (a.status === 'voided' ? 'is-void' : 'is-valid')}>
              <span>{a.athleteId} {a.routeId} {kindLabel(a.kind)} 第 {a.seq} 次 · {a.status === 'voided' ? '已作废' : '有效'}</span>
              {a.status === 'voided' && <span className="muted"> 理由：{a.voidReason || ''}（{a.voidedBy || ''}）</span>}
              <button data-testid="attempt-action" type="button" onClick={() => { setSelectedAttemptId(a.id); setArbReason(''); }}>
                {a.status === 'voided' ? '恢复' : '作废'}
              </button>
            </li>
          ))}
        </ul>
        {selected && (
          <div className="arb-panel">
            <p>仲裁：{selected.athleteId} {selected.routeId} {kindLabel(selected.kind)} 第 {selected.seq} 次（{selected.status === 'voided' ? '已作废' : '有效'}）</p>
            <label htmlFor="arb-reason">理由</label>
            <textarea id="arb-reason" data-testid="arb-reason" value={arbReason} onInput={(e: any) => setArbReason(e.currentTarget.value)} />
            <div className="row gap">
              <button data-testid="arb-confirm" type="button" onClick={() => void confirmArb()}>确认</button>
              <button data-testid="arb-cancel" type="button" onClick={() => { setSelectedAttemptId(''); setArbReason(''); }}>取消</button>
            </div>
          </div>
        )}
      </section>

      <section className="card wide">
        <h2>审计记录</h2>
        <ul className="audit-list">
          {work.audits.map((x) => (
            <li key={x.id}>{x.at} · {x.actor} · {x.action === 'void' ? '作废' : '恢复'} · {x.reason} · 前 {JSON.stringify(x.before)} → 后 {JSON.stringify(x.after)}</li>
          ))}
        </ul>
      </section>
    </div>
  );
}

// ---------------- 线路裁判视图 ----------------
function JudgeView(props: {
  session: StoredSession; work: WorkState; queue: QueueItem[]; setQueue: (q: QueueItem[]) => void;
  entryStatus: string; submitAttempt: (item: QueueItem) => Promise<'ok' | 'network' | 'rejected'>;
  announce: (t: string) => void; refresh: () => Promise<WorkState | null>;
}) {
  const { session, work, queue, setQueue, entryStatus, submitAttempt, announce, refresh } = props;
  const [judgeRoute, setJudgeRoute] = useState(work.routes[0] ? work.routes[0].routeId : '');
  const [judgeAthlete, setJudgeAthlete] = useState(work.athletes[0] ? work.athletes[0].athleteId : 'A01');

  const locked = work.attempts.some((a) => a.athleteId === judgeAthlete && a.routeId === judgeRoute && a.status === 'valid' && a.kind === 'top');

  const click = async (kind: string): Promise<void> => {
    const item: QueueItem = { idempotencyKey: makeKey(), athleteId: judgeAthlete, routeId: judgeRoute, kind, expectedRevision: work.revision };
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setQueue([...queue, item]);
      announce('离线：已加入待同步队列（待同步 ' + (queue.length + 1) + '）');
      return;
    }
    const out = await submitAttempt(item);
    if (out === 'network') {
      setQueue([...queue, item]);
      announce('网络不可用：已加入待同步队列（待同步 ' + (queue.length + 1) + '）');
    }
  };

  const routes = work.routes;
  const attempts = work.attempts;
  return (
    <div className="work-grid">
      <section className="card wide judge-controls">
        <h2>线路裁判点记</h2>
        <div className="field-row">
          <label htmlFor="judge-athlete">选手</label>
          <select id="judge-athlete" data-testid="judge-athlete" value={judgeAthlete} onChange={(e: any) => setJudgeAthlete(e.currentTarget.value)}>
            {work.athletes.map((a) => <option key={a.athleteId} value={a.athleteId}>{a.athleteId}</option>)}
          </select>
          <label htmlFor="judge-route">线路</label>
          <select id="judge-route" data-testid="judge-route" value={judgeRoute} onChange={(e: any) => setJudgeRoute(e.currentTarget.value)}>
            {routes.map((r) => <option key={r.routeId} value={r.routeId}>{r.routeId} {r.name}</option>)}
          </select>
        </div>
        <div className="row gap kind-row">
          <button data-testid="kind-miss" type="button" className="kind-btn" aria-label={'未到区：' + judgeAthlete + ' ' + judgeRoute}
            disabled={locked} onClick={() => void click('miss')}>未到区</button>
          <button data-testid="kind-zone" type="button" className="kind-btn" aria-label={'到区：' + judgeAthlete + ' ' + judgeRoute}
            disabled={locked} onClick={() => void click('zone')}>到区</button>
          <button data-testid="kind-top" type="button" className="kind-btn" aria-label={'完攀：' + judgeAthlete + ' ' + judgeRoute}
            disabled={locked} onClick={() => void click('top')}>完攀</button>
        </div>
        {locked && <div data-testid="route-locked" className="locked-note">已完攀，已锁定</div>}
        <p data-testid="entry-status">{entryStatus}</p>
        <p data-testid="pending-count" className="pending-count">{'待同步 ' + queue.length}</p>
      </section>

      <section className="card wide">
        <h2>分配线路尝试</h2>
        <ul data-testid="route-attempts" className="attempt-list">
          {attempts.map((a) => (
            <li key={a.id} data-testid="route-attempt-row" data-attempt-id={a.id} data-status={a.status} className="attempt-row">
              <span>{a.athleteId} {a.routeId} {kindLabel(a.kind)} 第 {a.seq} 次 · {a.status === 'voided' ? '已作废' : '有效'}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}

// ---------------- 观众榜 /board ----------------
function BoardPage() {
  const [board, setBoard] = useState<any | null>(null);
  const [live, setLive] = useState('正在加载公示榜');
  const [conn, setConn] = useState('重连中');

  const load = async (): Promise<void> => {
    try {
      const r = await apiFetch('/api/public/events/' + EVENT_ID + '/board', {});
      if (r.status === 200) setBoard(r.data);
    } catch { /* 稍后重试 */ }
  };

  useEffect(() => { void load(); }, []);
  useEffect(() => {
    const es = new EventSource('/api/public/events/' + EVENT_ID + '/stream');
    es.onopen = () => setConn('在线');
    es.onerror = () => setConn('重连中');
    es.addEventListener('published', (ev: any) => {
      try {
        const d = JSON.parse(ev.data);
        setBoard((prev: any) => ({
          ...(prev || { event: { id: EVENT_ID, title: '砾点抱石月赛 · 十二月场' } }),
          published: true, revision: d.revision, publishedRevision: d.publishedRevision,
          publishedAt: d.publishedAt, finalized: !!d.finalized, ranking: d.ranking,
        }));
        setLive('公示版已更新：第 ' + d.publishedRevision + ' 版');
      } catch { /* 忽略坏帧 */ }
    });
    return () => es.close();
  }, []);

  const published = !!(board && board.published);
  const ranking: RankingRow[] = published ? (board.ranking || []) : [];
  const revText = published ? ('公示版 ' + (board.publishedRevision !== undefined ? board.publishedRevision : board.revision)) : '尚未公示';
  return (
    <main className="app-shell board-page" data-testid="spectator-board">
      <header className="topbar">
        <h1>{board && board.event ? board.event.title : '砾点抱石月赛 · 十二月场'}</h1>
        <span data-testid="role-badge">观众</span>
        <span data-testid="live-revision">{revText}</span>
        <span data-testid="connection-status">{conn}</span>
        <a href="/">返回登录</a>
      </header>
      <div data-testid="live-region" aria-live="polite" role="status" className="live-region">{live}</div>
      <div data-testid="public-revision">{revText}</div>
      {!published && <p data-testid="not-published" className="not-published">尚未公示</p>}
      {published && (
        <div className="table-wrap">
          <table data-testid="public-ranking" className="rank-table">
            <thead><tr><th>名次</th><th>选手</th><th>完攀</th><th>到区</th><th>尝试</th></tr></thead>
            <tbody>
              {ranking.map((r) => (
                <tr data-testid={'public-row-' + r.athleteId} key={r.athleteId}>
                  <td data-testid={'public-rank-' + r.athleteId}>{r.rank}</td>
                  <td>{r.athleteId}</td>
                  <td data-testid={'public-tops-' + r.athleteId}>{r.tops}</td>
                  <td data-testid={'public-zones-' + r.athleteId}>{r.zones}</td>
                  <td data-testid={'public-attempts-' + r.athleteId}>{r.attempts}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </main>
  );
}

function App() {
  const pathname = typeof window !== 'undefined' ? window.location.pathname : '/';
  if (pathname === '/board' || pathname.startsWith('/board/')) return <BoardPage />;
  const [session, setSession] = useState<StoredSession | null>(readSession);
  if (!session) {
    return <LoginPage onLogin={(s) => { try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(s)); } catch { /* 忽略 */ } setSession(s); }} />;
  }
  return <WorkPage session={session} onLogout={() => { try { sessionStorage.removeItem(SESSION_KEY); } catch { /* 忽略 */ } setSession(null); }} />;
}

render(<App />, document.getElementById('app') as Element);
