declare module "web-push" {
  export function generateVAPIDKeys(): { publicKey: string; privateKey: string };
  export function setVapidDetails(subject: string, publicKey: string, privateKey: string): void;
  export function generateRequestDetails(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload?: string | null,
    options?: Record<string, unknown>,
  ): { endpoint: string; method: string; headers: Record<string, string>; body?: unknown };
  export function sendNotification(
    subscription: { endpoint: string; keys: { p256dh: string; auth: string } },
    payload?: string | null,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  export class WebPushError extends Error { statusCode?: number }
}
