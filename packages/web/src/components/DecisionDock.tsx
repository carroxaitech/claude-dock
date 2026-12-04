import { useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import type { Decision, DecisionAnswer } from "@claudedock/shared";
import type { HubClient } from "../lib/hub-client";
import { newReqId } from "../lib/hub-client";
import { compactInput, recentPcClosed } from "../lib/format";
import { useStore } from "../state/store";

export default function DecisionDock({ sessionId, decisions, client, onOpenTerminal }: {
  sessionId: string; decisions: Decision[]; client: HubClient; onOpenTerminal: () => void;
}) {
  const state = useStore();
  // 另一端（电脑）处理掉的选择：卡片撤销后短暂显示提示（R5）
  const pcNotes = recentPcClosed(state.closedNotes, sessionId, Date.now());
  if (!decisions.length && !pcNotes.length) return null;
  return (
    <section className="decision-dock" aria-label="待处理选择">
      {pcNotes.map((n) => <div key={n.decisionId} className="decision-note muted" role="status">{n.text}</div>)}
      {decisions.map((d) => <DecisionCard key={d.decisionId} sessionId={sessionId} decision={d} client={client} onOpenTerminal={onOpenTerminal} />)}
    </section>
  );
}

function DecisionCard({ sessionId, decision, client, onOpenTerminal }: {
  sessionId: string; decision: Decision; client: HubClient; onOpenTerminal: () => void;
}) {
  const [denyMsg, setDenyMsg] = useState("");
  const [picked, setPicked] = useState<Record<string, string[]>>({});
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState("");
  const [info, setInfo] = useState<OptionInfoData | null>(null);

  async function respond(answer: DecisionAnswer) {
    setBusy(true);
    const r = await client.request({ type: "decision.respond", v: 1, reqId: newReqId(), sessionId, decisionId: decision.decisionId, answer });
    setBusy(false);
    if (!r.ok) setNote(r.code === "decision_closed" ? "已在电脑/手机上处理" : (r.message ?? "发送失败"));
  }

  if (decision.viaTerminal) {
    return (
      <article className="decision-card">
        <h3>{decision.title}</h3>
        {decision.plan && <div className="md"><ReactMarkdown remarkPlugins={[remarkGfm]}>{decision.plan}</ReactMarkdown></div>}
        {decision.inputPreview && <pre className="code">{decision.inputPreview}</pre>}
        <button type="button" className="btn btn-primary" onClick={onOpenTerminal}>在终端面板中回答</button>
      </article>
    );
  }

  return (
    <article className="decision-card">
      <h3>{decision.title}</h3>
      {decision.kind === "permission" && (
        <>
          {decision.inputPreview && <pre className="code code-wrap">{compactInput(decision.inputPreview) ?? decision.inputPreview}</pre>}
          <div className="row">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void respond({ action: "allow" })}>允许</button>
            {decision.canAllowSession && <button type="button" className="btn" disabled={busy} onClick={() => void respond({ action: "allow_session" })}>本会话总是允许</button>}
          </div>
          <div className="row">
            <input className="text-input" placeholder="拒绝附言（可选）" value={denyMsg} onChange={(e) => setDenyMsg(e.target.value)} />
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void respond({ action: "deny", ...(denyMsg ? { message: denyMsg } : {}) })}>拒绝</button>
          </div>
        </>
      )}
      {decision.kind === "question" && decision.questions?.map((q) => (
        <div key={q.question} className="question">
          <div className="q-title">{q.header ? `${q.header} · ` : ""}{q.question}</div>
          <div className="row wrap">
            {q.options.map((o) => {
              const sel = (picked[q.question] ?? []).includes(o.label);
              const toggle = () => setPicked((p) => {
                const cur = p[q.question] ?? [];
                const next = q.multiSelect ? (sel ? cur.filter((x) => x !== o.label) : [...cur, o.label]) : [o.label];
                return { ...p, [q.question]: next };
              });
              const hasInfo = !!(o.description || o.preview);
              return (
                <span key={o.label} className={hasInfo ? "opt-chip has-info" : "opt-chip"}>
                  <button type="button" className={sel ? "btn btn-primary opt-btn" : "btn opt-btn"} aria-pressed={sel} onClick={toggle}>{o.label}</button>
                  {hasInfo && <button type="button" className="opt-info" aria-label={`说明 · ${o.label}`} onClick={() => setInfo({ q: q.question, label: o.label, description: o.description, preview: o.preview, multi: q.multiSelect, toggle, selected: sel })}>ⓘ</button>}
                </span>
              );
            })}
          </div>
        </div>
      ))}
      {info && <OptionInfo info={info} onClose={() => setInfo(null)} />}
      {decision.kind === "question" && (
        <button type="button" className="btn btn-primary" disabled={busy || !decision.questions?.every((q) => (picked[q.question] ?? []).length > 0)}
          onClick={() => void respond({ action: "answer", answers: picked })}>提交回答</button>
      )}
      {decision.kind === "plan" && (
        <>
          {decision.plan && <div className="md plan-md"><ReactMarkdown remarkPlugins={[remarkGfm]}>{decision.plan}</ReactMarkdown></div>}
          <div className="row">
            <button type="button" className="btn btn-primary" disabled={busy} onClick={() => void respond({ action: "approve_plan" })}>批准计划</button>
          </div>
          <div className="row">
            <input className="text-input" placeholder="修改意见（可选）" value={denyMsg} onChange={(e) => setDenyMsg(e.target.value)} />
            <button type="button" className="btn btn-danger" disabled={busy} onClick={() => void respond({ action: "reject_plan", ...(denyMsg ? { message: denyMsg } : {}) })}>要求修改</button>
          </div>
        </>
      )}
      {note && <div className="muted">{note}</div>}
    </article>
  );
}

interface OptionInfoData { q: string; label: string; description?: string; preview?: string; multi: boolean; selected: boolean; toggle: () => void }

/**
 * 选项说明浮层（P18-S5）：盖在页面上方，不改变原有布局；点空白处或 ✕ 关闭。
 * 显示选项的说明与代码预览，并可直接选择该项。
 */
function OptionInfo({ info, onClose }: { info: OptionInfoData; onClose: () => void }) {
  return (
    <div className="info-backdrop" onClick={onClose}>
      <div className="info-sheet" role="dialog" aria-label={`选项说明：${info.label}`} onClick={(e) => e.stopPropagation()}>
        <div className="info-head">
          <span className="info-title">{info.label}</span>
          <button type="button" className="kb-close info-close" aria-label="关闭说明" onClick={onClose}>✕</button>
        </div>
        <div className="info-q muted">{info.q}</div>
        {info.description && <div className="info-desc">{info.description}</div>}
        {info.preview && <pre className="code info-preview">{info.preview}</pre>}
        <button type="button" className="btn btn-primary btn-block" onClick={() => { if (!info.selected || info.multi) info.toggle(); onClose(); }}>
          {info.selected ? (info.multi ? "取消选择此项" : "已选择") : "选择此项"}
        </button>
      </div>
    </div>
  );
}
