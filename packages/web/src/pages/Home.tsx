import { useEffect, useState } from "react";
import type { HubClient } from "../lib/hub-client";
import { newReqId } from "../lib/hub-client";
import { navigate } from "../lib/router";
import { PHASE_LABEL, dirShortName, formatDuration, newSessionHint, pendingCount, sessionDisplayTopic } from "../lib/format";
import { useStore } from "../state/store";
import FileDrawer from "../components/FileDrawer";

export default function Home({ client }: { client: HubClient }) {
  const state = useStore();
  const [, setTick] = useState(0);
  const [sheet, setSheet] = useState(false);
  const [filesOpen, setFilesOpen] = useState(false);
  const [cwd, setCwd] = useState("");
  const [custom, setCustom] = useState("");
  const [cont, setCont] = useState(false);
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(t);
  }, []);
  useEffect(() => { if (state.device?.workDirs[0] && !cwd) setCwd(state.device.workDirs[0]); }, [state.device, cwd]);

  async function openSession() {
    const dir = custom.trim() || cwd;
    if (!dir) { setNote("请选择目录"); return; }
    setBusy(true);
    const r = await client.request({ type: "session.open", v: 1, reqId: newReqId(), cwd: dir, continueLast: cont });
    setBusy(false);
    if (r.ok && r.sessionId) { setSheet(false); navigate(`/s/${encodeURIComponent(r.sessionId)}`); return; }
    setNote(r.code === "bad_cwd" ? "目录不存在或不在允许范围内" : (r.message ?? "打开会话失败"));
  }

  const now = Date.now();
  const hint = newSessionHint(state.device);
  const sessions = state.sessionOrder.map((id) => state.sessions[id]).filter((s): s is NonNullable<typeof s> => !!s);

  return (
    <main className="app-home">
      <header className="home-head">
        <div className="home-head-row">
          <div className="home-brand">
            <h1 className="home-title">Claude Dock</h1>
            <span className={state.deviceOnline ? "home-status online" : "home-status muted"}>
              {state.deviceOnline ? "● " : "○ "}
              {state.device?.name ?? "我的电脑"}
              {!state.deviceOnline ? "（离线）" : ""}
            </span>
          </div>
          <div className="home-actions">
            <button type="button" className="btn head-btn" disabled={!state.deviceOnline} onClick={() => setFilesOpen(true)}>文件</button>
            <button type="button" className="btn head-btn" onClick={() => navigate("/settings")}>设置</button>
          </div>
        </div>
      </header>

      <div className="home-scroll">
        <div className="home-section-bar">
          <span className="muted">进行中的会话（{sessions.length}）</span>
        </div>
        <section className="session-list">
          {sessions.map((s) => {
            const pending = pendingCount((state.decisions[s.sessionId] ?? []).length, s.pendingDecisions);
            const topic = sessionDisplayTopic(s, state.blocks[s.sessionId]);
            const shortDir = dirShortName(s.cwd);
            const shortId = s.sessionId.slice(0, 8);
            return (
              <button key={s.sessionId} type="button" className="card session-card" onClick={() => navigate(`/s/${encodeURIComponent(s.sessionId)}`)}>
                <span className="session-topic">{topic ?? `新会话 · ${shortDir || s.title}`}</span>
                <span className="muted session-sub" title={s.cwd}>
                  {s.cwd} · {shortId}
                </span>
                <span className="session-meta-row">
                  <span className={`badge ph-${s.state.phase}`}>{PHASE_LABEL[s.state.phase]}</span>
                  <span className="muted">{formatDuration(now - s.startedAt)}</span>
                  {s.model && <span className="muted">· {s.model}</span>}
                  {pending > 0 && <span className="badge badge-decision">{pending} 待处理</span>}
                </span>
              </button>
            );
          })}
          {!sessions.length && <p className="muted" style={{ padding: "20px 4px", textAlign: "center" }}>暂无会话。点下方按钮新建。</p>}
        </section>
      </div>

      <footer className="home-foot">
        <button type="button" className="btn btn-primary home-new-btn" disabled={!state.deviceOnline} onClick={() => setSheet(true)}>＋ 新建会话</button>
      </footer>

      {sheet && (
        <div className="sheet-backdrop" onClick={() => setSheet(false)}>
          <div className="bottom-sheet" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="新建会话">
            <h2>新建会话</h2>
            <div className="fld">常用目录</div>
            <div className="dir-list">
              {(state.device?.workDirs ?? []).map((d) => (
                <button key={d} type="button" className={cwd === d && !custom ? "btn btn-primary dir-btn" : "btn dir-btn"} onClick={() => { setCwd(d); setCustom(""); }}>{d}</button>
              ))}
            </div>
            {hint.hint && <div className="err-text no-dirs-hint" role="status">{hint.hint}</div>}
            {state.device?.allowAnyDir && (
              <input className="text-input" placeholder="自定义路径" value={custom} onChange={(e) => setCustom(e.target.value)} />
            )}
            <label className="check-row"><input type="checkbox" checked={cont} onChange={(e) => setCont(e.target.checked)} /> 继续上次会话</label>
            {note && <div className="err-text">{note}</div>}
            <div className="row">
              <button type="button" className="btn" onClick={() => setSheet(false)}>取消</button>
              <button type="button" className="btn btn-primary" disabled={busy || !hint.canOpen} onClick={() => void openSession()}>打开</button>
            </div>
          </div>
        </div>
      )}
      {filesOpen && <FileDrawer client={client} onClose={() => setFilesOpen(false)} />}
    </main>
  );
}
