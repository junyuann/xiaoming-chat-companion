import {
  chatProgressHeader,
  chatResponseSchema,
  chatStreamContentType,
  chatStreamFrameSchema,
  type ChatMessage,
  type ReportProgress,
} from "../shared/chat.ts";
import type { SessionChatRequest } from "../shared/session.ts";

async function readReplyStream(
  body: ReadableStream<Uint8Array>,
  onText?: (content: string) => void,
  onProgress?: ReportProgress,
): Promise<ChatMessage> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let content = "";

  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      // 网络分片可能截断一行 JSON，也可能一次包含多行。
      let end = buffer.indexOf("\n");
      while (end >= 0) {
        const frame = chatStreamFrameSchema.parse(JSON.parse(buffer.slice(0, end)));
        if (frame.type === "done") {
          return { role: "assistant", content };
        }
        if (frame.type === "error") throw new Error(frame.text);
        if (frame.type === "progress") {
          onProgress?.({ text: frame.text, mayWrite: frame.mayWrite });
        } else {
          content += frame.text;
          onText?.(content);
        }
        buffer = buffer.slice(end + 1);
        end = buffer.indexOf("\n");
      }
    }
    throw new Error("回复在传输完成前断开。");
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export async function requestReply(
  request: ChatMessage[] | SessionChatRequest,
  onText?: (content: string) => void,
  onProgress?: ReportProgress,
): Promise<ChatMessage> {
  const response = await fetch("/api/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: chatStreamContentType,
      ...(onProgress && { [chatProgressHeader]: "1" }),
    },
    body: JSON.stringify(Array.isArray(request) ? { messages: request } : request),
  });
  const contentType = response.headers.get("content-type")?.split(";")[0];
  if (response.ok && response.body && contentType === chatStreamContentType) {
    return readReplyStream(response.body, onText, onProgress);
  }

  const body: unknown = await response.json();
  if (response.ok) {
    const parsed = chatResponseSchema.safeParse(body);
    if (parsed.success) {
      return { role: "assistant", content: parsed.data.reply };
    }
  }
  if (
    typeof body === "object" &&
    body !== null &&
    "error" in body &&
    typeof body.error === "string"
  ) {
    throw new Error(body.error);
  }
  throw new Error("服务暂时不可用。");
}
