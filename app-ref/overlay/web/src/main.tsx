// 参考解前端：同一工程按角色呈现裁判长桌面、线路裁判平板、观众手机；SSE 工作流/公示流；离接待同步与 409 自动刷新重试。
import { render } from 'preact';
import { useCallback, useEffect, useRef, useState } from 'preact/hooks';
import {
  EVENT_ID, ATHLETE_IDS, api, getToken, getUser, setSession, clearSession, newKey, kindLabel, loadQueue, saveQueue,
  type User, type EventData, type AttemptInput, type PendingItem,
} from './api';
import './styles.css';

interface Hooks { token: string; getRev: () => number; refresh: () => Promise<EventData | null>; announce: (s: string) => void }
type PostResult = { status: 'ok' | 'network' | 'rejected'; data?: any; code?: string };

async function postAttempt(item: AttemptInput, h: Hooks): Promise<PostResult> {
  const send = async (rev: number): Promise<Response | null> => {
    try {
      return await fetch('/api/events/' + EVENT_ID + '/attempts', {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Session-Token': h.token },
        body: JSON.stringify({ ...item, expectedRevision: rev }),
      });
    } catch { return null; }
  };
  let res = await send(h.getRev());
  if (!res) return { status: 'network' };
  if (res.status === 409) {
    const body = await res.json().catch(() => ({} as any));
    const code = String(body?.error?.code || '');
    if (code === 'REVISION_CONFLICT') {
      h.announce('版本冲突：刷新后自动重试');
      const fresh = await h.refresh();
      const nextRev = typeof body?.error?.currentRevision === 'number' ? body.error.currentRevision : (fresh?.revision ?? h.getRev());
      res = await send(nextRev);
      if (!res) return { status: 'network' };
    } else if (code === 'ROUTE_LOCKED') {
      h.announce('该选手该线路已完攀锁定');
      await h.refresh();
      return { status: 'rejected', code };
    } else if (code === 'EVENT_FINALIZED') {
      h.announce('赛事已定稿，不可修改');
      await h.refresh();
      return { status: 'rejected', code };
    } else {
      h.announce('提交被拒绝：' + (body?.error?.message || '状态冲突'));
      await h.refresh();
      return { status: 'rejected', code };
    }
  }
  if (res.ok) { const data = await res.json(); return { status: 'ok', data }; }
  const body = await res.json().catch(() => ({} as any));
  h.announce('提交失败：' + (body?.error?.message || ('HTTP ' + res.status)));
  return { status: 'rejected', code: String(body?.error?.code || '') };
}

async function postAction(path: string, token: string, revRef: { current: number }, refresh: () => Promise<EventData | null>, announce: (s: string) => void, okMsg: string): Promise<boolean> {
  try {
    await api('/api/events/' + EVENT_ID + path, { method: 'POST', token, body: { expectedRevision: revRef.current } });
    announce(okMsg);
    await refresh();
    return true;
  } catch (e: any) {
    if (e.code === 'REVISION_CONFLICT') {
      await refresh();
      announce('版本冲突：已刷新为修订 ' + revRef.current + '，请重试');
    } else if (e.code === 'UNPUBLISHED_CHANGES') {
      announce('存在尚未公示的改动，请先公示');
    } else if (e.code === 'EVENT_FINALIZED') {
      announce('赛事已定稿，不可修改');
      await refresh();
    } else if (e.code === 'EVENT_NOT_OPEN') {
      announce('赛事尚未开赛');
      await refresh();
    } else {
      announce('操作失败：' + (e.message || e.code));
      await refresh();
    }
    return false;
  }
}

function useWorkingEvent(token: string) {
  const [data, setData] = useState<EventData | null>(null);
  const [connection, setConnection] = useState('重连中');
  const [announcement, setAnnouncement] = useState('');
  const revRef = useRef(0);
  const dataRevRef = useRef(-1);
  const refresh = useCallback(async (): Promise<EventData | null> => {
    try {
      const d = await api<EventData>('/api/events/' + EVENT_ID, { token });
      revRef.current = Math.max(revRef.current, d.revision);
      if (d.revision >= dataRevRef.current) { dataRevRef.current = d.revision; setData(d); }
      return d;
    } catch (e: any) {
      if (e.status === 401) { clearSession(); location.href = '/'; }
      return null;
    }
  }, [token]);
  useEffect(() => {
    let stopped = false;
    void refresh();
    const es = new EventSource('/api/events/' + EVENT_ID + '/stream?token=' + encodeURIComponent(token));
    es.onopen = () => { if (!stopped) setConnection('在线'); };
    es.onerror = () => { if (!stopped) setConnection('重连中'); };
    es.addEventListener('ranking', (raw: Event) => {
      try {
        const p = JSON.parse((raw as MessageEvent).data);
        if (typeof p.revision !== 'number' || p.revision <= revRef.current) return;
        revRef.current = p.revision;
        if (p.revision >= dataRevRef.current) {
          dataRevRef.current = p.revision;
          setData((prev) => prev ? { ...prev, revision: p.revision, status: p.status, finalized: !!p.finalized, publishedRevision: p.publishedRevision ?? null, ranking: p.ranking,
            event: { ...prev.event, status: p.status, finalized: !!p.finalized, revision: p.revision, publishedRevision: p.publishedRevision ?? null } } : prev);
        }
        setAnnouncement((prev) => { const base = (prev || '').replace(/；?榜单已更新，修订 \d+/g, ''); return base ? base + '；榜单已更新，修订 ' + p.revision : '榜单已更新，修订 ' + p.revision; });
        void refresh();
      } catch { /* 忽略坏事件 */ }
    });
    return () => { stopped = true; es.close(); };
  }, [token, refresh]);
  return { data, refresh, connection, announcement, setAnnouncement, revRef };
}

function Shell(props: { roleLabel: string; revisionText: string; connection: string; onLogout?: () => void }) {
  return (
    <header class="topbar">
      <div class="brand"><h1>砾点抱石月赛</h1><span class="role" data-testid="role-badge">{props.roleLabel}</span></div>
      <div class="statusline">
        <span class="pill" data-testid="live-revision">{props.revisionText}</span>
        <span class="pill" data-testid="connection-status">{props.connection}</span>
        {props.onLogout && <button type="button" class="ghost" onClick={props.onLogout}>退出</button>}
      </div>
    </header>
  );
}

function LiveRegion(props: { text: string }) {
  return <div class="live" data-testid="live-region" role="status" aria-live="polite">{props.text}</div>;
}

function LoginView(props: { onLogin: (token: string, user: User) => void }) {
  const [username, setUsername] = useState('chief');
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState('');
  async function submit(e: Event): Promise<void> {
    e.preventDefault(); setError('');
    try {
      const d = await api('/api/login', { method: 'POST', body: { username, passphrase } });
      setSession(d.token, d.user);
      props.onLogin(d.token, d.user);
    } catch (err: any) { setError(err.message || '登录失败'); }
  }
  return (
    <main class="login-page">
      <h1>砾点抱石月赛 · 触屏记分与公示榜</h1>
      <p class="sub">裁判长与线路裁判在此登录；观众可直接查看已公示榜单。</p>
      <form class="login-form" onSubmit={submit}>
        <label for="login-username">用户名</label>
        <input id="login-username" data-testid="login-username" value={username} autocomplete="username" onInput={(e) => setUsername((e.target as HTMLInputElement).value)} />
        <label for="login-passphrase">口令</label>
        <input id="login-passphrase" type="password" data-testid="login-passphrase" value={passphrase} autocomplete="current-password" onInput={(e) => setPassphrase((e.target as HTMLInputElement).value)} />
        <button type="submit" class="primary" data-testid="login-submit">登录</button>
      </form>
      {error && <p class="error" data-testid="login-error" role="alert">{error}</p>}
      <p class="spectator-entry"><a href="/board" data-testid="spectator-link">观众榜</a></p>
    </main>
  );
}

const KINDS = ['miss', 'zone', 'top'] as const;

function JudgeView(props: { token: string; user: User; onLogout: () => void }) {
  const ev = useWorkingEvent(props.token);
  const refresh = ev.refresh; const announce = ev.setAnnouncement;
  const data = ev.data;
  const availableRoutes = data?.routes?.length ? data.routes.map((r) => r.routeId) : props.user.assignedRoutes;
  const [routeId, setRouteId] = useState(props.user.assignedRoutes[0] || 'R1');
  const [athleteId, setAthleteId] = useState('A01');
  const [entryStatus, setEntryStatus] = useState('');
  const [pending, setPending] = useState<PendingItem[]>(() => loadQueue(props.user.username));
  const flushingRef = useRef(false);
  const locked = !!data?.attempts.some((a) => a.athleteId === athleteId && a.routeId === routeId && a.status === 'valid' && a.kind === 'top');

  const flush = useCallback(async (): Promise<void> => {
    if (flushingRef.current) return;
    flushingRef.current = true;
    try {
      let queue = loadQueue(props.user.username);
      while (queue.length > 0) {
        const item = queue[0];
        const r = await postAttempt(item, { token: props.token, getRev: () => ev.revRef.current, refresh, announce });
        if (r.status === 'network') break;
        queue = queue.slice(1); saveQueue(props.user.username, queue); setPending(queue);
        if (r.status === 'ok' && r.data?.attempt) {
          const a = r.data.attempt;
          const msg = '已记录 ' + a.athleteId + ' ' + a.routeId + ' ' + kindLabel(a.kind) + '（第 ' + a.seq + ' 次尝试）';
          setEntryStatus(msg); announce(msg); await refresh();
        } else { announce('待同步点击被拒绝：' + (r.code || '状态冲突')); await refresh(); }
      }
      setPending(loadQueue(props.user.username));
    } finally { flushingRef.current = false; }
  }, [props.token, props.user.username, refresh, announce]);

  useEffect(() => {
    const onOnline = () => { void flush(); };
    window.addEventListener('online', onOnline);
    const timer = setInterval(() => { if (loadQueue(props.user.username).length > 0) void flush(); }, 1000);
    if (loadQueue(props.user.username).length > 0) void flush();
    return () => { window.removeEventListener('online', onOnline); clearInterval(timer); };
  }, [flush, props.user.username]);

  async function onKind(kind: 'miss' | 'zone' | 'top'): Promise<void> {
    if (locked) return;
    const item: PendingItem = { idempotencyKey: newKey(), athleteId, routeId, kind };
    const r = await postAttempt(item, { token: props.token, getRev: () => ev.revRef.current, refresh, announce });
    if (r.status === 'network') {
      const q = [...loadQueue(props.user.username), item]; saveQueue(props.user.username, q); setPending(q);
      const msg = '网络不可用，已加入待同步：' + athleteId + ' ' + routeId + ' ' + kindLabel(kind);
      setEntryStatus(msg); announce(msg);
    } else if (r.status === 'ok' && r.data?.attempt) {
      const a = r.data.attempt;
      const msg = '已记录 ' + a.athleteId + ' ' + a.routeId + ' ' + kindLabel(a.kind) + '（第 ' + a.seq + ' 次尝试）';
      setEntryStatus(msg); announce(msg); await refresh();
    } else { await refresh(); }
  }

  const routeAttempts = (data?.attempts || []).filter((a) => a.routeId === routeId);
  return (
    <div class="page">
      <Shell roleLabel="线路裁判" revisionText={'修订 ' + (data?.revision ?? 0)} connection={ev.connection} onLogout={props.onLogout} />
      <LiveRegion text={ev.announcement} />
      <main class="panel">
        <h2>逐次点记</h2>
        <div class="row">
          <label>线路 <select data-testid="judge-route" value={routeId} onChange={(e) => setRouteId((e.target as HTMLSelectElement).value)}>{availableRoutes.map((r) => <option key={r} value={r}>{r}</option>)}</select></label>
          <label>当前选手 <select data-testid="judge-athlete" value={athleteId} onChange={(e) => setAthleteId((e.target as HTMLSelectElement).value)}>{ATHLETE_IDS.map((a) => <option key={a} value={a}>{a}</option>)}</select></label>
        </div>
        <p class="hint">当前：{athleteId} · {routeId}</p>
        {locked && <p class="locked" data-testid="route-locked">已完攀，已锁定</p>}
        <div class="kind-grid">
          {KINDS.map((k) => (
            <button key={k} type="button" class={'kind-btn kind-' + k} data-testid={'kind-' + k} disabled={locked} aria-label={'为 ' + athleteId + ' 在 ' + routeId + ' 记 ' + kindLabel(k)} onClick={() => { void onKind(k); }}>{kindLabel(k)}</button>
          ))}
        </div>
        <p class="entry-status" data-testid="entry-status">{entryStatus || '尚未点记'}</p>
        <p class="pending" data-testid="pending-count">待同步 {pending.length}</p>
        <h3>{routeId} 尝试记录</h3>
        <ul class="attempts" data-testid="route-attempts">
          {routeAttempts.length === 0 ? <li class="empty">暂无尝试</li> : routeAttempts.map((a) => (
            <li key={a.id} class={a.status === 'voided' ? 'voided' : ''}><span>{a.athleteId} #{a.seq} {kindLabel(a.kind)}</span><span class="tag">{a.status === 'voided' ? '已作废' : '有效'}</span></li>
          ))}
        </ul>
      </main>
    </div>
  );
}

function ChiefView(props: { token: string; user: User; onLogout: () => void }) {
  const ev = useWorkingEvent(props.token);
  const refresh = ev.refresh; const announce = ev.setAnnouncement;
  const data = ev.data;
  const [routeId, setRouteId] = useState('R1');
  const [athleteId, setAthleteId] = useState('A01');
  const [chiefStatus, setChiefStatus] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [reason, setReason] = useState('');
  const selected = data?.attempts.find((a) => a.id === selectedId) || null;
  const routes = data?.routes?.length ? data.routes.map((r) => r.routeId) : ['R1', 'R2', 'R3', 'R4'];

  async function onQuickKind(kind: 'miss' | 'zone' | 'top'): Promise<void> {
    const item: AttemptInput = { idempotencyKey: newKey(), athleteId, routeId, kind };
    const r = await postAttempt(item, { token: props.token, getRev: () => ev.revRef.current, refresh, announce });
    if (r.status === 'ok' && r.data?.attempt) {
      const a = r.data.attempt;
      const msg = '已记录 ' + a.athleteId + ' ' + a.routeId + ' ' + kindLabel(a.kind) + '（第 ' + a.seq + ' 次尝试）';
      setChiefStatus(msg); announce(msg); await refresh();
    } else if (r.status === 'network') { announce('网络不可用，请稍后重试'); }
    else { setChiefStatus('提交未成功'); await refresh(); }
  }

  async function confirmArbitration(): Promise<void> {
    if (!selected) return;
    const text = reason.trim();
    if (!text) { announce('请填写改判理由'); return; }
    const action = selected.status === 'valid' ? 'void' : 'restore';
    try {
      await api('/api/events/' + EVENT_ID + '/attempts/' + encodeURIComponent(selected.id) + '/' + action, { method: 'POST', token: props.token, body: { expectedRevision: ev.revRef.current, reason: text } });
      announce((action === 'void' ? '已作废 ' : '已恢复 ') + selected.athleteId + ' ' + selected.routeId + ' #' + selected.seq);
      setSelectedId(null); setReason(''); await refresh();
    } catch (e: any) {
      if (e.code === 'REVISION_CONFLICT') { await refresh(); announce('版本冲突：已刷新为修订 ' + ev.revRef.current + '，请重试'); }
      else if (e.code === 'RESTORE_CONFLICT') { announce('恢复被拒：该线路已有另一条有效完攀'); await refresh(); }
      else if (e.code === 'EVENT_FINALIZED') { announce('赛事已定稿，不可修改'); await refresh(); }
      else { announce('改判失败：' + (e.message || e.code)); await refresh(); }
    }
  }

  return (
    <div class="page">
      <Shell roleLabel="裁判长" revisionText={'修订 ' + (data?.revision ?? 0)} connection={ev.connection} onLogout={props.onLogout} />
      <LiveRegion text={ev.announcement} />
      <main class="panel">
        <div class="actionbar">
          <button type="button" class="primary" data-testid="open-event" disabled={data?.status !== 'scheduled'} onClick={() => { void postAction('/open', props.token, ev.revRef, refresh, announce, '已开赛'); }}>开赛</button>
          <button type="button" class="primary" data-testid="publish-button" onClick={() => { void postAction('/publish', props.token, ev.revRef, refresh, announce, '已公示，公示版已更新'); }}>公示</button>
          <button type="button" class="primary" data-testid="finalize-button" onClick={() => { void postAction('/finalize', props.token, ev.revRef, refresh, announce, '已定稿'); }}>定稿</button>
          <a class="primary linkbtn" data-testid="export-csv" href={'/api/events/' + EVENT_ID + '/export.csv?token=' + encodeURIComponent(props.token)}>导出 CSV</a>
          <span class="pill">赛事：{data?.status || '…'}{data?.finalized ? ' · 已定稿' : ''}</span>
        </div>

        <section class="block">
          <h2>实时名次</h2>
          <table class="rank-table" data-testid="ranking-table">
            <thead><tr><th>名次</th><th>选手</th><th>完攀</th><th>到区</th><th>尝试</th></tr></thead>
            <tbody>
              {(data?.ranking || []).map((r) => (
                <tr key={r.athleteId} data-testid={'ranking-row-' + r.athleteId}>
                  <td data-testid={'rank-' + r.athleteId}>{r.rank}</td>
                  <td data-testid={'athlete-' + r.athleteId}>{r.athleteId}</td>
                  <td data-testid={'tops-' + r.athleteId}>{r.tops}</td>
                  <td data-testid={'zones-' + r.athleteId}>{r.zones}</td>
                  <td data-testid={'attempts-' + r.athleteId}>{r.attempts}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>

        <section class="block">
          <h2>快速记分（任意线路）</h2>
          <div class="row">
            <label>线路 <select data-testid="chief-route" value={routeId} onChange={(e) => setRouteId((e.target as HTMLSelectElement).value)}>{routes.map((r) => <option key={r} value={r}>{r}</option>)}</select></label>
            <label>选手 <select data-testid="chief-athlete" value={athleteId} onChange={(e) => setAthleteId((e.target as HTMLSelectElement).value)}>{ATHLETE_IDS.map((a) => <option key={a} value={a}>{a}</option>)}</select></label>
          </div>
          <div class="kind-grid">
            {KINDS.map((k) => (
              <button key={k} type="button" class={'kind-btn kind-' + k} data-testid={'chief-kind-' + k} aria-label={'为 ' + athleteId + ' 在 ' + routeId + ' 记 ' + kindLabel(k)} onClick={() => { void onQuickKind(k); }}>{kindLabel(k)}</button>
            ))}
          </div>
          <p class="entry-status" data-testid="chief-entry-status">{chiefStatus || '尚未点记'}</p>
        </section>

        <section class="block">
          <h2>尝试与仲裁</h2>
          <ul class="attempts" data-testid="attempt-list">
            {(data?.attempts || []).length === 0 ? <li class="empty">暂无尝试</li> : (data?.attempts || []).map((a) => (
              <li key={a.id} data-testid="attempt-row" data-attempt-id={a.id} data-athlete-id={a.athleteId} data-route-id={a.routeId} data-seq={a.seq} data-status={a.status} class={a.status === 'voided' ? 'voided' : ''}>
                <span>{a.athleteId} {a.routeId} #{a.seq} {kindLabel(a.kind)}</span>
                <span class="tag">{a.status === 'voided' ? '已作废' : '有效'}</span>
                <button type="button" class="act-btn" data-testid="attempt-action" onClick={() => { setSelectedId(a.id); setReason(''); }}>{a.status === 'valid' ? '作废' : '恢复'}</button>
              </li>
            ))}
          </ul>
          {selected && (
            <div class="arb-box">
              <p>对 {selected.athleteId} {selected.routeId} #{selected.seq} {kindLabel(selected.kind)} 执行{selected.status === 'valid' ? '作废' : '恢复'}（{selected.status === 'voided' ? '已作废' : '有效'}）</p>
              <label for="arb-reason">改判理由</label>
              <input id="arb-reason" data-testid="arb-reason" value={reason} maxLength={200} onInput={(e) => setReason((e.target as HTMLInputElement).value)} />
              <div class="arb-actions">
                <button type="button" class="primary" data-testid="arb-confirm" onClick={() => { void confirmArbitration(); }}>确认</button>
                <button type="button" class="ghost" data-testid="arb-cancel" onClick={() => { setSelectedId(null); setReason(''); }}>取消</button>
              </div>
            </div>
          )}
          {(data?.audits || []).length > 0 && (
            <div class="audit-box">
              <h3>改判审计（{data!.audits.length}）</h3>
              <ul class="audits" data-testid="audit-list">
                {data!.audits.map((x) => (
                  <li key={x.id}>{x.action === 'void' ? '作废' : '恢复'} · {x.actor} · {x.reason} · 前:完攀{x.before.athlete.tops}/到区{x.before.athlete.zones}/尝试{x.before.athlete.attempts}/第{x.before.athlete.rank} → 后:完攀{x.after.athlete.tops}/到区{x.after.athlete.zones}/尝试{x.after.athlete.attempts}/第{x.after.athlete.rank}</li>
                ))}
              </ul>
            </div>
          )}
        </section>
      </main>
    </div>
  );
}

function BoardView() {
  const [board, setBoard] = useState<any>(null);
  const [connection, setConnection] = useState('重连中');
  const [announcement, setAnnouncement] = useState('');
  const pubRevRef = useRef(-1);
  useEffect(() => {
    let stopped = false;
    void (async () => {
      try {
        const d = await api('/api/public/events/' + EVENT_ID + '/board');
        if (!stopped) { if (d.published) pubRevRef.current = Math.max(pubRevRef.current, d.revision); setBoard(d); if (d.published) setAnnouncement('已加载公示版 ' + d.publishedRevision); }
      } catch { /* 首次加载失败后由流事件兜底 */ }
    })();
    const es = new EventSource('/api/public/events/' + EVENT_ID + '/stream');
    es.onopen = () => { if (!stopped) setConnection('在线'); };
    es.onerror = () => { if (!stopped) setConnection('重连中'); };
    es.addEventListener('published', (raw: Event) => {
      try {
        const p = JSON.parse((raw as MessageEvent).data);
        if (typeof p.publishedRevision !== 'number' || p.publishedRevision <= pubRevRef.current) return;
        pubRevRef.current = p.publishedRevision;
        setBoard((prev: any) => ({ published: true, event: prev?.event ?? { id: EVENT_ID, title: '砾点抱石月赛 · 十二月场' }, revision: p.publishedRevision, publishedRevision: p.publishedRevision, publishedAt: p.publishedAt, finalized: !!p.finalized, ranking: p.ranking }));
        setAnnouncement('公示榜已更新，公示版 ' + p.publishedRevision);
      } catch { /* 忽略坏事件 */ }
    });
    return () => { stopped = true; es.close(); };
  }, []);
  const revisionText = board?.published ? '公示版 ' + board.publishedRevision : '尚未公示';
  return (
    <div class="page board-page">
      <header class="topbar">
        <div class="brand"><h1>砾点抱石月赛 · 公示榜</h1><span class="role" data-testid="role-badge">观众</span></div>
        <div class="statusline">
          <span class="pill" data-testid="public-revision">{revisionText}</span>
          <span class="pill" data-testid="live-revision">{revisionText}</span>
          <span class="pill" data-testid="connection-status">{connection}</span>
        </div>
      </header>
      <LiveRegion text={announcement} />
      <main class="panel" data-testid="spectator-board">
        {!board ? <p class="hint">加载中…</p> : !board.published ? <p class="not-published" data-testid="not-published">尚未公示</p> : (
          <>
            <p class="hint">名次：完攀数降序 → 到区数降序 → 尝试数升序{board.finalized ? ' · 已定稿' : ''}</p>
            <table class="rank-table" data-testid="public-ranking">
              <thead><tr><th>名次</th><th>选手</th><th>完攀</th><th>到区</th><th>尝试</th></tr></thead>
              <tbody>
                {(board.ranking || []).map((r: any) => (
                  <tr key={r.athleteId} data-testid={'public-row-' + r.athleteId}>
                    <td data-testid={'public-rank-' + r.athleteId}>{r.rank}</td>
                    <td>{r.athleteId}</td>
                    <td data-testid={'public-tops-' + r.athleteId}>{r.tops}</td>
                    <td data-testid={'public-zones-' + r.athleteId}>{r.zones}</td>
                    <td data-testid={'public-attempts-' + r.athleteId}>{r.attempts}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </main>
    </div>
  );
}

function App() {
  const [token, setToken] = useState(getToken());
  const [user, setUser] = useState<User | null>(getUser());
  if (location.pathname.startsWith('/board')) return <BoardView />;
  if (!token || !user) return <LoginView onLogin={(t, u) => { setToken(t); setUser(u); }} />;
  const logout = (): void => { clearSession(); setToken(''); setUser(null); };
  return user.role === 'chief'
    ? <ChiefView token={token} user={user} onLogout={logout} />
    : <JudgeView token={token} user={user} onLogout={logout} />;
}

render(<App />, document.getElementById('app')!);
