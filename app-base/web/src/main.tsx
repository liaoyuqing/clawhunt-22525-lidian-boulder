// 旧版（v0）宽屏记分册前端：只有桌面布局；无实时推送；保存时整张评分表覆盖写入。
import { render } from 'preact';
import { useEffect, useState } from 'preact/hooks';
import './styles.css';

const EVENT_ID = 'lidian-2026-12';
const ROUTES = ['R1', 'R2', 'R3', 'R4'];
const ATHLETES = Array.from({ length: 12 }, (_, i) => 'A' + String(i + 1).padStart(2, '0'));

type Cell = { result: string; tries: number };
type Table = Record<string, Record<string, Cell>>;
type RankRow = { rank: number; athleteId: string; tops: number; zones: number; attempts: number };
type User = { username: string; role: string; displayName: string };

function emptyTable(): Table {
  const t: Table = {};
  for (const a of ATHLETES) { t[a] = {}; for (const r of ROUTES) t[a][r] = { result: '', tries: 0 }; }
  return t;
}

async function call(method: string, path: string, token: string, body?: unknown): Promise<any> {
  const res = await fetch(path, { method, headers: { 'Content-Type': 'application/json', ...(token ? { 'X-Session-Token': token } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data?.error?.message || '请求失败 (' + res.status + ')');
  return data;
}

function App() {
  const [token, setToken] = useState<string>(sessionStorage.getItem('lidian.legacy.token') || '');
  const [user, setUser] = useState<User | null>(null);
  const [username, setUsername] = useState('chief');
  const [passphrase, setPassphrase] = useState('');
  const [error, setError] = useState('');
  const [event, setEvent] = useState<any>(null);
  const [table, setTable] = useState<Table>(emptyTable());
  const [ranking, setRanking] = useState<RankRow[]>([]);
  const [note, setNote] = useState('');

  async function refresh(tk = token) {
    if (!tk) return;
    try {
      const data = await call('GET', '/api/events/' + EVENT_ID, tk);
      setEvent(data.event); setTable(data.table);
      const rk = await call('GET', '/api/events/' + EVENT_ID + '/ranking', tk);
      setRanking(rk.ranking);
    } catch (e: any) { setNote(e.message); }
  }

  useEffect(() => { if (token) refresh(token); }, [token]);

  async function login(e: Event) {
    e.preventDefault(); setError('');
    try {
      const data = await call('POST', '/api/login', '', { username, passphrase });
      sessionStorage.setItem('lidian.legacy.token', data.token);
      setToken(data.token); setUser(data.user); setPassphrase('');
    } catch (err: any) { setError(err.message); }
  }

  function setCell(a: string, r: string, patch: Partial<Cell>) {
    setTable((prev) => ({ ...prev, [a]: { ...prev[a], [r]: { ...prev[a][r], ...patch } } }));
  }

  async function openEvent() {
    try { const d = await call('POST', '/api/events/' + EVENT_ID + '/open', token); setEvent((ev: any) => ({ ...ev, status: d.status, revision: d.revision })); setNote('已开赛'); } catch (e: any) { setNote(e.message); }
  }

  async function saveAll() {
    try { const d = await call('PUT', '/api/events/' + EVENT_ID + '/scores', token, { scores: table }); setNote('整表已保存，修订 ' + d.revision); await refresh(); } catch (e: any) { setNote(e.message); }
  }

  function logout() { sessionStorage.removeItem('lidian.legacy.token'); setToken(''); setUser(null); setEvent(null); setRanking([]); }

  if (!token) {
    return (
      <div class="legacy-login">
        <h1>砾点抱石月赛 · 旧版记分册</h1>
        <p class="legacy-sub">宽屏桌面版 · 无实时推送 · 评分整表覆盖保存</p>
        <form onSubmit={login}>
          <label>用户名 <input value={username} onInput={(e) => setUsername((e.target as HTMLInputElement).value)} /></label>
          <label>口令 <input type="password" value={passphrase} onInput={(e) => setPassphrase((e.target as HTMLInputElement).value)} /></label>
          <button type="submit">登录</button>
        </form>
        {error && <p class="legacy-error">{error}</p>}
      </div>
    );
  }

  return (
    <div class="legacy-shell">
      <header class="legacy-head">
        <h1>砾点抱石月赛 · 旧版记分册</h1>
        <div class="legacy-meta">
          <span>赛事：{event?.status || '…'} · 修订 {event?.revision ?? '…'}</span>
          <button onClick={openEvent} disabled={event?.status !== 'scheduled'}>开赛</button>
          <button onClick={saveAll} disabled={event?.status !== 'open'}>保存整表</button>
          <a href={'/api/events/' + EVENT_ID + '/export.csv?token=' + encodeURIComponent(token)}>导出 CSV</a>
          <button onClick={logout}>退出</button>
        </div>
      </header>
      {note && <p class="legacy-note">{note}</p>}
      <section>
        <h2>整表录入（旧版：一次保存覆盖全表）</h2>
        <table class="legacy-table">
          <thead><tr><th>选手</th>{ROUTES.map((r) => <th key={r}>{r}</th>)}</tr></thead>
          <tbody>
            {ATHLETES.map((a) => (
              <tr key={a}>
                <th>{a}</th>
                {ROUTES.map((r) => (
                  <td key={r}>
                    <select value={table[a]?.[r]?.result || ''} onChange={(e) => setCell(a, r, { result: (e.target as HTMLSelectElement).value })}>
                      <option value="">未记录</option><option value="zone">到区</option><option value="top">完攀</option>
                    </select>
                    <input type="number" min="0" max="99" value={table[a]?.[r]?.tries ?? 0} onInput={(e) => setCell(a, r, { tries: Number((e.target as HTMLInputElement).value) || 0 })} />
                  </td>
                ))}
              </tr>
            ))}
          </tbody>
        </table>
      </section>
      <section>
        <h2>名次（完攀数降序 → 到区数降序 → 尝试数升序）</h2>
        <table class="legacy-table legacy-rank">
          <thead><tr><th>名次</th><th>选手</th><th>完攀</th><th>到区</th><th>尝试</th></tr></thead>
          <tbody>{ranking.map((row) => <tr key={row.athleteId}><td>{row.rank}</td><td>{row.athleteId}</td><td>{row.tops}</td><td>{row.zones}</td><td>{row.attempts}</td></tr>)}</tbody>
        </table>
      </section>
    </div>
  );
}

render(<App />, document.getElementById('app')!);
