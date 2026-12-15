import type { AgentMsg } from "@claudedock/shared";

type CloseAck = Extract<AgentMsg, { type: "ack" }>;
type Reply = (client: string, msg: CloseAck) => void | Promise<void>;
interface PendingClose {
  requests: Map<string, { client: string; reqId: string }>;
  timeout: ReturnType<typeof setTimeout>;
}

/** 每个会话只转发一次关闭指令；所有发起者等待同一个宿主的真实退出事件。 */
export class SessionCloseCoordinator {
  private readonly pending = new Map<string, PendingClose>();
  constructor(private readonly reply: Reply, private readonly timeoutMs = 12000) {}

  request(sid: string, client: string, reqId: string, send: () => boolean): void {
    const key = JSON.stringify([client, reqId]);
    const current = this.pending.get(sid);
    if (current) {
      current.requests.set(key, { client, reqId });
      return;
    }
    const timeout = setTimeout(() => this.finish(sid, "关闭超时，未确认进程退出"), this.timeoutMs);
    timeout.unref?.();
    this.pending.set(sid, { requests: new Map([[key, { client, reqId }]]), timeout });
    if (!send()) this.finish(sid, "会话已结束或连接不可用", "not_found");
  }

  finish(sid: string, error?: string, code = "busy"): void {
    const pending = this.pending.get(sid);
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pending.delete(sid);
    for (const { client, reqId } of pending.requests.values()) {
      const ack: CloseAck = { type: "ack", v: 1, reqId, ok: !error, ...(error ? { code, message: error } : {}) };
      void Promise.resolve(this.reply(client, ack)).catch(() => { /* 客户端离线，不重发关闭 */ });
    }
  }
}
