import { useEffect, useState } from "react";
import { APP_VERSION } from "@claudedock/shared";
import type { HubClient } from "../lib/hub-client";
import { loadAuth } from "../lib/auth";
import { isPushSubscribed, subscribePush, unsubscribePush } from "../lib/push";
import { navigate } from "../lib/router";
import { applyPrefs, loadPrefs, savePrefs, type FontSize, type Prefs, type ThemePref } from "../lib/settings";

export default function Settings({ client: _client, onLogout }: { client: HubClient; onLogout: () => void }) {
  const [prefs, setPrefs] = useState<Prefs>(() => loadPrefs());
  const [pushOn, setPushOn] = useState(false);
  const [pushMsg, setPushMsg] = useState("");
  const [pushBusy, setPushBusy] = useState(false);

  useEffect(() => { void isPushSubscribed().then(setPushOn); }, []);

  function update(p: Prefs) {
    setPrefs(p); savePrefs(p); applyPrefs(p);
  }

  async function togglePush() {
    const auth = loadAuth();
    if (!auth) { setPushMsg("未配对，无法设置推送"); return; }
    setPushBusy(true);
    if (pushOn) {
      await unsubscribePush(auth);
      setPushOn(false); setPushMsg("推送已关闭");
    } else {
      const r = await subscribePush(auth);
      setPushOn(r.ok); setPushMsg(r.message);
    }
    setPushBusy(false);
  }

  return (
    <main>
      <div className="row head-row">
        <button type="button" className="btn" onClick={() => navigate("/")}>← 返回</button>
        <span className="session-title">设置</span><span />
      </div>
      <section className="card">
        <div className="fld">字号（正文 小16 / 中17 / 大19）</div>
        <div className="row">
          {(["small", "medium", "large"] as FontSize[]).map((f) => (
            <button key={f} type="button" className={prefs.fontSize === f ? "btn btn-primary" : "btn"} onClick={() => update({ ...prefs, fontSize: f })}>
              {f === "small" ? "小" : f === "medium" ? "中" : "大"}
            </button>
          ))}
        </div>
        <div className="fld">主题</div>
        <div className="row">
          {(["system", "light", "dark"] as ThemePref[]).map((t) => (
            <button key={t} type="button" className={prefs.theme === t ? "btn btn-primary" : "btn"} onClick={() => update({ ...prefs, theme: t })}>
              {t === "system" ? "跟随系统" : t === "light" ? "浅色" : "深色"}
            </button>
          ))}
        </div>
        <div className="fld">推送通知</div>
        <div className="row">
          <button type="button" className="btn" role="switch" aria-checked={pushOn} disabled={pushBusy} onClick={() => void togglePush()}>
            {pushOn ? "推送：开" : "推送：关"}
          </button>
        </div>
        {pushMsg && <p className="muted">{pushMsg}</p>}
      </section>
      <section className="card">
        <div>版本 {APP_VERSION}</div>
        <button type="button" className="btn btn-danger btn-block" onClick={onLogout}>退出登录</button>
      </section>
    </main>
  );
}
