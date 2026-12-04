import { useRef, useState, type ReactNode } from "react";
import type { KeySpec } from "@claudedock/shared";
import type { HubClient } from "../lib/hub-client";
import { newReqId } from "../lib/hub-client";
import { NO_MODS, PC_PAGE_1, PC_PAGE_2, SHORTCUTS, buildKeySpec, modsAfterKey, type Mods, type PcKey } from "../lib/keyboard";

type Tab = "ime" | "shortcut" | "pc";

/**
 * 终端键盘面板（P18-S3，参照 UU 远程手机版）：
 * - 输入法：用手机自带键盘打字，回车把文字连同回车送进终端；
 * - 快捷键：Claude 终端常用的键；
 * - 电脑键盘：Ctrl / Shift / Alt 修饰键（可开组合键模式）+ 字母数字页 + 符号功能键页。
 * 只向该会话的终端发送按键，不控制整台电脑。
 */
export default function KeyboardPanel({ sessionId, client, onClose, ime }: {
  sessionId: string; client: HubClient;
  /** 终端模式：可收起；对话模式（P18-S11）不传，常驻 */
  onClose?: () => void;
  /** 对话模式的"输入法"页内容（对话输入框）；不传则为终端模式的打字发送行 */
  ime?: ReactNode;
}) {
  const [tab, setTab] = useState<Tab>(ime ? "ime" : "shortcut");
  const [mods, setMods] = useState<Mods>({ ...NO_MODS });
  const [combo, setCombo] = useState(false);
  const [page, setPage] = useState<1 | 2>(1);
  const [text, setText] = useState("");
  const [note, setNote] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const longRef = useRef<{ fired: boolean; timer: ReturnType<typeof setTimeout> | null }>({ fired: false, timer: null });

  function sendKeys(keys: KeySpec[]) {
    void client.request({ type: "input.keys", v: 1, reqId: newReqId(), sessionId, keys });
  }
  async function sendText(submit: boolean) {
    const v = text;
    if (!v) { if (submit) sendKeys(["enter"]); return; }
    const r = await client.request({ type: "input.text", v: 1, reqId: newReqId(), sessionId, text: v, submit, force: true });
    if (r.ok) { setText(""); setNote(""); } else setNote(r.message ?? `发送失败（${r.code ?? "unknown"}）`);
  }
  function pressPc(k: PcKey) {
    if (!k.key) return;
    sendKeys([buildKeySpec(k.key, mods, k.shifted)]);
    setMods(modsAfterKey(mods, combo));
  }
  const toggleMod = (m: keyof Mods) => setMods((s) => ({ ...s, [m]: !s[m] }));

  return (
    <section className="kb-panel" aria-label="终端键盘">
      <div className="kb-tabs" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "ime"} className={tab === "ime" ? "kb-tab active" : "kb-tab"} onClick={() => { setTab("ime"); setTimeout(() => (inputRef.current ?? document.querySelector<HTMLTextAreaElement>(".kb-panel .input-text"))?.focus(), 0); }}>输入法</button>
        <button type="button" role="tab" aria-selected={tab === "shortcut"} className={tab === "shortcut" ? "kb-tab active" : "kb-tab"} onClick={() => setTab("shortcut")}>快捷键</button>
        <button type="button" role="tab" aria-selected={tab === "pc"} className={tab === "pc" ? "kb-tab active" : "kb-tab"} onClick={() => setTab("pc")}>电脑键盘</button>
        {onClose && <button type="button" className="kb-close" aria-label="收起键盘" onClick={onClose}>✕</button>}
      </div>

      {tab === "ime" && ime && <div className="kb-ime kb-ime-chat">{ime}</div>}
      {tab === "ime" && !ime && (
        <div className="kb-ime">
          {/* P18-S10：用 textarea（与对话输入框一致）——浏览器不会对它弹出密码/信用卡/地址自动填充栏 */}
          <div className="kb-ime-row">
            <textarea ref={inputRef} className="kb-ime-input" rows={1} value={text} placeholder="回车发送；长按发送键只输入不回车" enterKeyHint="send"
              autoFocus autoComplete="off" autoCorrect="off" autoCapitalize="off" spellCheck={false} name="cd-terminal-text" data-form-type="other"
              onChange={(e) => setText(e.target.value.replace(/\r?\n/g, ""))}
              onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); void sendText(true); } }} />
            <button type="button" className="btn btn-primary kb-send" aria-label="发送（长按只输入）"
              onContextMenu={(e) => e.preventDefault()}
              onPointerDown={() => { longRef.current = { fired: false, timer: setTimeout(() => { longRef.current.fired = true; void sendText(false); }, 500) }; }}
              onPointerUp={() => { const l = longRef.current; if (l.timer) clearTimeout(l.timer); l.timer = null; if (!l.fired) void sendText(true); }}
              onPointerLeave={() => { const l = longRef.current; if (l.timer) { clearTimeout(l.timer); l.timer = null; l.fired = true; } }}
              onPointerCancel={() => { const l = longRef.current; if (l.timer) { clearTimeout(l.timer); l.timer = null; l.fired = true; } }}>发送</button>
          </div>
          {note && <div className="muted kb-note">{note}</div>}
        </div>
      )}

      {tab === "shortcut" && (
        <div className="kb-grid kb-shortcuts">
          {SHORTCUTS.map((s) => (
            <button key={s.label} type="button" className="kb-key kb-shortcut" aria-label={s.label} title={s.hint} onClick={() => sendKeys([s.spec])}>
              <span className="kb-key-main">{s.label}</span>
            </button>
          ))}
        </div>
      )}

      {tab === "pc" && (
        <div className="kb-pc">
          <div className="kb-mods">
            <label className="kb-combo"><input type="checkbox" checked={combo} onChange={(e) => { setCombo(e.target.checked); if (!e.target.checked) setMods({ ...NO_MODS }); }} /> 组合键模式</label>
            {(["ctrl", "shift", "alt"] as const).map((m) => (
              <button key={m} type="button" aria-pressed={mods[m]} className={mods[m] ? "kb-key kb-mod on" : "kb-key kb-mod"} onClick={() => toggleMod(m)}>
                {m === "ctrl" ? "Ctrl" : m === "shift" ? "Shift" : "Alt"}
              </button>
            ))}
          </div>
          {(page === 1 ? PC_PAGE_1 : PC_PAGE_2).map((row, i) => (
            <div key={i} className="kb-row">
              {row.map((k, j) => k.key
                ? <button key={j} type="button" className="kb-key" style={k.wide ? { flex: k.wide } : undefined} aria-label={k.label} onClick={() => pressPc(k)}>
                    {page === 1 && /^[A-Z]$/.test(k.label) && !mods.shift ? k.label.toLowerCase() : k.label}
                  </button>
                : <span key={j} className="kb-gap" />)}
            </div>
          ))}
          <div className="kb-pages">
            <button type="button" className={page === 1 ? "kb-dot on" : "kb-dot"} aria-label="字母数字" onClick={() => setPage(1)} />
            <button type="button" className={page === 2 ? "kb-dot on" : "kb-dot"} aria-label="符号与功能键" onClick={() => setPage(2)} />
          </div>
        </div>
      )}
    </section>
  );
}
