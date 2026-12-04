export const HUB_LIMITS = {
  MAX_FRAME_BYTES: 1024 * 1024,
  BROWSER_FRAMES_PER_SEC: 60,
  SEND_BUFFER_BYTES: 2 * 1024 * 1024,
  MAX_FORMAT_ERRORS: 20,
  HEARTBEAT_INTERVAL_MS: 30000,
  IDLE_TIMEOUT_MS: 60000,
} as const;

/** 滑动 1 秒窗口限速。 */
export class FrameRateLimiter {
  private stamps: number[] = [];
  constructor(private maxPerSec: number = HUB_LIMITS.BROWSER_FRAMES_PER_SEC) {}
  allow(now = Date.now()): boolean {
    this.stamps = this.stamps.filter((t) => now - t < 1000);
    if (this.stamps.length >= this.maxPerSec) return false;
    this.stamps.push(now);
    return true;
  }
}

export class FormatErrorCounter {
  private count = 0;
  constructor(private max: number = HUB_LIMITS.MAX_FORMAT_ERRORS) {}
  inc(): boolean { this.count++; return this.count >= this.max; }
  get value(): number { return this.count; }
}
