// 流式响应解析的纯逻辑层：NDJSON（Ollama /api/chat）与 SSE（OpenAI /
// Anthropic，项5）的逐行/逐事件解析器。网络读取在 modules/Chat.ts 与
// apiProviders.ts，本文件只做「字节流文本 → 结构化事件」的切分与抽取，
// 供 scripts/stream-check.mjs 直接打包自查。
//
// 共同难点是跨 chunk 半行：fetch 的 ReadableStream 每次 read() 给到的
// 文本边界任意，解析器必须自己缓冲未完成的行，绝不能假设一次 read 就是
// 一行/一个事件。

/**
 * 流已开始输出后中断：携带已生成的部分文本，供 UI 保留并标注。
 * stopped=true 表示用户主动点「停止生成」（与超时/断连区分，UI 尾注不同）。
 */
export class StreamPartialError extends Error {
  partial: string;
  stopped: boolean;
  constructor(partial: string, message: string, stopped = false) {
    super(message);
    this.name = "StreamPartialError";
    this.partial = partial;
    this.stopped = stopped;
  }
}

/**
 * 把外部 AbortSignal（如「停止生成」按钮的 controller）并入内部 controller：
 * 外部 abort 时标记 userStopped 并联动 abort 内部（超时走内部 timer，互不影响）。
 * 返回 { userStopped, dispose }：userStopped() 区分「用户停止」与「超时/断连」，
 * 流结束后调 dispose 解绑监听。
 */
export function linkExternalAbort(
  ctrl: AbortController,
  external?: AbortSignal,
): { userStopped: () => boolean; dispose: () => void } {
  let stopped = false;
  if (!external) return { userStopped: () => stopped, dispose: () => {} };
  if (external.aborted) {
    stopped = true;
    ctrl.abort();
    return { userStopped: () => stopped, dispose: () => {} };
  }
  const onAbort = () => {
    stopped = true;
    ctrl.abort();
  };
  external.addEventListener("abort", onAbort, { once: true });
  return {
    userStopped: () => stopped,
    dispose: () => external.removeEventListener("abort", onAbort),
  };
}

/**
 * NDJSON 行解析器：push 文本块，返回本次新解析出的完整行事件（JSON 对象）。
 * 空行跳过；解析失败的行跳过（半行会被缓冲，不会走到解析这一步；真正坏行
 * 丢弃而不是让整个流失败）。end() 冲刷尾部无换行的最后一行。
 */
export class NdjsonParser {
  private buf = "";

  push(chunk: string): Record<string, unknown>[] {
    this.buf += chunk;
    const out: Record<string, unknown>[] = [];
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const line = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      const ev = parseJsonLine(line);
      if (ev) out.push(ev);
    }
    return out;
  }

  end(): Record<string, unknown>[] {
    const rest = this.buf;
    this.buf = "";
    const ev = parseJsonLine(rest);
    return ev ? [ev] : [];
  }
}

function parseJsonLine(line: string): Record<string, unknown> | null {
  const t = line.trim();
  if (!t) return null;
  try {
    const v = JSON.parse(t) as unknown;
    return v && typeof v === "object" ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Ollama /api/chat 流式事件抽取：正文增量 / 完成标记 / 错误。 */
export function ollamaStreamEvent(ev: Record<string, unknown>): {
  content: string;
  done: boolean;
  error: string | null;
} {
  const msg = ev.message as { content?: unknown } | undefined;
  const content = typeof msg?.content === "string" ? msg.content : "";
  const error = typeof ev.error === "string" && ev.error ? ev.error : null;
  return { content, done: ev.done === true, error };
}

/** 生成统计（优化项4）：流结束时回收的 token 数与速度；提供方没有就缺省。 */
export interface StreamStats {
  tokens?: number;
  tokPerSec?: number;
}

/**
 * Ollama 末帧（done=true）统计抽取：eval_count = 生成 token 数，
 * eval_duration = 生成耗时（纳秒）。非末帧或字段缺失回 null。
 */
export function ollamaStreamStats(ev: Record<string, unknown>): StreamStats | null {
  if (ev.done !== true) return null;
  const count = typeof ev.eval_count === "number" && ev.eval_count > 0 ? ev.eval_count : undefined;
  const durNs = typeof ev.eval_duration === "number" && ev.eval_duration > 0 ? ev.eval_duration : undefined;
  if (count === undefined && durNs === undefined) return null;
  const stats: StreamStats = {};
  if (count !== undefined) stats.tokens = count;
  if (count !== undefined && durNs !== undefined) {
    stats.tokPerSec = count / (durNs / 1e9);
  }
  return stats;
}

// ---- SSE（Server-Sent Events）：OpenAI / Anthropic 流式响应 ----

/**
 * SSE 解析器：push 文本块，按空行切分事件，把每个事件的 data: 行拼起来
 * 回调（多行 data 以 \n 连接）。event:/id:/注释行忽略。跨 chunk 半行与
 * 半个事件都由内部缓冲处理；end() 冲刷最后一个无空行结尾的事件。
 */
export class SseParser {
  private buf = "";
  private dataLines: string[] = [];

  constructor(private onData: (data: string) => void) {}

  push(chunk: string): void {
    this.buf += chunk;
    let idx: number;
    while ((idx = this.buf.indexOf("\n")) >= 0) {
      const raw = this.buf.slice(0, idx);
      this.buf = this.buf.slice(idx + 1);
      this.handleLine(raw.replace(/\r$/, ""));
    }
  }

  end(): void {
    if (this.buf) {
      this.handleLine(this.buf.replace(/\r$/, ""));
      this.buf = "";
    }
    this.flush();
  }

  private handleLine(line: string) {
    if (line === "") {
      this.flush();
      return;
    }
    if (line.startsWith("data:")) {
      this.dataLines.push(line.slice(5).replace(/^ /, ""));
    }
    // 其余（event: / id: / retry: / : 注释）不影响正文抽取，忽略
  }

  private flush() {
    if (this.dataLines.length === 0) return;
    const data = this.dataLines.join("\n");
    this.dataLines = [];
    this.onData(data);
  }
}

/** 从一条 SSE data 里抽错误信息（OpenAI 与 Anthropic 的 error 形状都兼容）；无错误回 null。 */
export function sseErrorMessage(data: string): string | null {
  try {
    const j = JSON.parse(data) as { error?: { message?: unknown } };
    const msg = j?.error?.message;
    return typeof msg === "string" && msg ? msg : null;
  } catch {
    return null;
  }
}

/** OpenAI chat.completions 流式增量：choices[0].delta.content；[DONE] 与非正文事件回空串。 */
export function openAiStreamToken(data: string): string {
  if (data.trim() === "[DONE]") return "";
  try {
    const j = JSON.parse(data) as {
      choices?: { delta?: { content?: unknown } }[];
    };
    const c = j?.choices?.[0]?.delta?.content;
    return typeof c === "string" ? c : "";
  } catch {
    return "";
  }
}

/** Anthropic messages 流式增量：content_block_delta 的 text_delta；其余事件回空串。 */
export function anthropicStreamToken(data: string): string {
  try {
    const j = JSON.parse(data) as {
      type?: string;
      delta?: { type?: string; text?: unknown };
    };
    if (j?.type === "content_block_delta" && j?.delta?.type === "text_delta") {
      return typeof j.delta.text === "string" ? j.delta.text : "";
    }
    return "";
  } catch {
    return "";
  }
}

/**
 * OpenAI 流式 usage 抽取（优化项4）：仅当请求带 stream_options.include_usage
 * 时，末尾会有一帧 choices 为空、带 usage 的事件；取 completion_tokens。
 * 普通增量帧回 null。
 */
export function openAiStreamUsage(data: string): number | null {
  if (data.trim() === "[DONE]") return null;
  try {
    const j = JSON.parse(data) as { usage?: { completion_tokens?: unknown } };
    const n = j?.usage?.completion_tokens;
    return typeof n === "number" && n > 0 ? n : null;
  } catch {
    return null;
  }
}

/**
 * Anthropic 流式 usage 抽取（优化项4）：message_delta 帧的 usage.output_tokens
 * 为累计输出 token 数（取最后一帧）；其余帧回 null。
 */
export function anthropicStreamUsage(data: string): number | null {
  try {
    const j = JSON.parse(data) as {
      type?: string;
      usage?: { output_tokens?: unknown };
    };
    if (j?.type !== "message_delta") return null;
    const n = j?.usage?.output_tokens;
    return typeof n === "number" && n > 0 ? n : null;
  } catch {
    return null;
  }
}
