/** 聊天软件通道（P19-S8 / R12，REQUIREMENTS R11 / R12 / D18）的公共类型 */

export type ChannelName = "telegram" | "feishu";
export const CHANNEL_NAMES: readonly ChannelName[] = ["telegram", "feishu"];
export const CHANNEL_LABEL: Record<ChannelName, string> = { telegram: "Telegram", feishu: "飞书" };

export interface ChatButton { text: string; data: string }
export interface ChatMessage {
  text: string;
  /** 可选等宽代码块内容（供终端 TUI 画面按等宽对齐渲染） */
  codeBlock?: string;
  buttons?: ChatButton[][];
  /** 静默发送（Telegram disable_notification，不响铃不弹窗） */
  silent?: boolean;
}

export interface ChatFileAttachment {
  name: string;
  mime?: string;
  size?: number;
  isImage?: boolean;
  /** 仅在绑定校验通过后才实际下载文件字节 */
  download: () => Promise<Uint8Array>;
}

export type ChatEvent =
  | { kind: "text"; chatId: string; userId: string; userName?: string; text: string; replyTo?: string }
  | { kind: "button"; chatId: string; userId: string; data: string; callbackId: string; messageId: string }
  | { kind: "file"; chatId: string; userId: string; userName?: string; files: ChatFileAttachment[]; caption?: string; replyTo?: string }
  | { kind: "chat_entered"; chatId: string; userId: string };

/** 一种聊天软件的收发实现；令牌与密钥只在实现内部使用，不写日志 */
export interface ChatTransport {
  readonly name: ChannelName;
  /** 单条消息的最大字数（Telegram 4096） */
  readonly maxText: number;
  /** 平台支持的发送单文件大小上限（字节） */
  readonly maxSendFileBytes?: number;
  /** 平台支持的接收单文件大小上限（字节） */
  readonly maxRecvFileBytes?: number;
  start(onEvent: (e: ChatEvent) => void): void;
  stop(): void;
  /** 发送消息，返回消息 id（失败返回 null） */
  send(chatId: string, m: ChatMessage): Promise<string | null>;
  edit(chatId: string, messageId: string, m: ChatMessage): Promise<void>;
  /** 按钮点击的回应（Telegram 要求 answerCallbackQuery，否则按钮一直转圈） */
  ackButton(callbackId: string, text?: string): Promise<void>;
  /** 发送本地文件或图片到聊天（R12）；返回消息 id（失败返回 null） */
  sendFile?: (chatId: string, filePath: string, opts?: { name?: string; caption?: string; isImage?: boolean }) => Promise<string | null>;
}
