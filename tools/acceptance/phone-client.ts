import { decrypt, encrypt, parseAgentMsg, type AgentMsg, type BrowserMsg } from "../../packages/shared/src/index";

export interface PhoneClient {
  send: (msg: BrowserMsg) => void;
  request: (msg: BrowserMsg & { reqId: string }, timeoutMs?: number) => Promise<AgentMsg>;
  waitFor: (pred: (m: AgentMsg) => boolean, timeoutMs?: number) => Promise<AgentMsg>;
  messages: AgentMsg[];
  browserId: string;
  close: () => void;
}

export async function connectPhone(opts: {
  webBase: string;
  accessToken: string;
  e2eKey?: string;
  deviceId: string;
}): Promise<PhoneClient> {
  const wsBase = opts.webBase.replace(/^http/, "ws");
  const messages: AgentMsg[] = [];
  const waiters: Array<{ pred: (m: AgentMsg) => boolean; resolve: (m: AgentMsg) => void }> = [];
  let browserId = "";
  let sendChain: Promise<void> = Promise.resolve();

  const ws = new WebSocket(`${wsBase}/ws`);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("phone ws open timeout")), 10000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error("phone ws error")); };
  });

  const authed = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("phone auth timeout")), 10000);
    const prev = ws.onmessage;
    void prev;
    ws.onmessage = async (ev) => {
      try {
        const text = typeof ev.data === "string" ? ev.data : "";
        if (!text) return;
        const frame = JSON.parse(text) as Record<string, unknown>;
        if (frame.t === "authed") {
          browserId = String(frame.browser ?? "");
          clearTimeout(timer);
          resolve();
          return;
        }
        if (frame.t === "from_agent") {
          const data = String(frame.data);
          const plain = opts.e2eKey ? await decrypt(opts.e2eKey, opts.deviceId, data) : data;
          const parsed = parseAgentMsg(plain);
          if (!parsed.ok) return;
          const msg = parsed.data as AgentMsg;
          messages.push(msg);
          for (const w of [...waiters]) {
            if (w.pred(msg)) {
              waiters.splice(waiters.indexOf(w), 1);
              w.resolve(msg);
            }
          }
        }
      } catch { /* 解密/解析失败丢弃 */ }
    };
  });
  ws.send(JSON.stringify({ t: "auth", accessToken: opts.accessToken }));
  await authed;

  async function encodeAndSend(msg: BrowserMsg): Promise<void> {
    const plain = JSON.stringify(msg);
    const data = opts.e2eKey ? await encrypt(opts.e2eKey, opts.deviceId, plain) : plain;
    ws.send(JSON.stringify({ t: "to_agent", data }));
  }
  function queueSend(msg: BrowserMsg): void {
    sendChain = sendChain.then(() => encodeAndSend(msg)).catch(() => {});
  }

  const phone: PhoneClient = {
    messages,
    get browserId() { return browserId; },
    send: (msg) => queueSend(msg),
    async request(msg, timeoutMs = 15000) {
      const ackP = phone.waitFor((m) => m.type === "ack" && m.reqId === msg.reqId, timeoutMs);
      queueSend(msg);
      await sendChain;
      return ackP;
    },
    waitFor(pred, timeoutMs = 15000) {
      const existing = messages.find(pred);
      if (existing) return Promise.resolve(existing);
      return new Promise<AgentMsg>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`phone waitFor timeout ${timeoutMs}ms`)), timeoutMs);
        waiters.push({
          pred,
          resolve: (m) => { clearTimeout(timer); resolve(m); },
        });
      });
    },
    close: () => { try { ws.close(); } catch { /* ignore */ } },
  };

  // 连接后发送 hello（known 为空）
  queueSend({ type: "hello", v: 1, known: {} });
  await sendChain;
  return phone;
}
