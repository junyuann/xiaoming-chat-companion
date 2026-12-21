import { resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout } from "node:timers/promises";
import express, { type ErrorRequestHandler, type Router } from "express";
import {
  chatProgressHeader,
  chatRequestSchema,
  chatStreamContentType,
  type ChatMessage,
  type ReportProgress,
} from "../shared/chat.ts";
import { sessionChatRequestSchema } from "../shared/session.ts";
import type { AgentContext, ContextManager } from "./context.ts";
import { sessionRouter, type SessionStore } from "./sessions.ts";
import type { TaskStore } from "./task-store.ts";
import { taskRouter } from "./tasks.ts";

interface AppDependencies {
  reply(
    messages: ChatMessage[],
    reportProgress?: ReportProgress,
    context?: AgentContext,
  ): Promise<string>;
  tasks: TaskStore;
  personalRouter?: Router;
  sessions?: SessionStore;
  contextManager?: ContextManager;
  followUpRouter?: Router;
}

async function* chatFrames(reply: string) {
  const characters = Array.from(reply);
  // 短句逐段显示，长清单合并为更大的片段。
  const chunkSize = Math.max(2, Math.ceil(characters.length / 60));
  for (let start = 0; start < characters.length; start += chunkSize) {
    const text = characters.slice(start, start + chunkSize).join("");
    yield JSON.stringify({ type: "text", text }) + "\n";
    if (start + chunkSize < characters.length) await setTimeout(24);
  }
  yield JSON.stringify({ type: "done" }) + "\n";
}

export function createApp({
  reply,
  tasks,
  personalRouter,
  sessions,
  contextManager,
  followUpRouter,
}: AppDependencies) {
  const app = express();
  app.use(express.json({ limit: "1mb" }));

  app.post("/api/chat", async (req, res) => {
    const sessionInput = sessionChatRequestSchema.safeParse(req.body);
    const legacyInput = chatRequestSchema.safeParse(req.body);
    let runReply: (reportProgress?: ReportProgress) => Promise<string>;
    if (sessionInput.success && sessions) {
      const { sessionId, turnId } = sessionInput.data;
      const turn = sessions.begin(sessionInput.data);
      if (turn.kind === "missing") return res.status(404).json({ error: "会话已不存在。" });
      if (turn.kind === "replay") {
        runReply = async (reportProgress) => {
          for (const text of turn.message.progress) reportProgress?.({ text });
          return turn.message.content;
        };
      } else if (turn.kind === "started") {
        runReply = async (reportProgress) => {
          const progress: string[] = [];
          try {
            const forward: ReportProgress = (event) => {
              progress.push(event.text);
              reportProgress?.(event);
            };
            const prepared = contextManager
              ? await contextManager.prepare(sessionId, turn.messages.at(-1)!, forward)
              : { messages: turn.messages, context: undefined };
            const answer = await reply(prepared.messages, forward, prepared.context);
            if (!answer.trim()) throw new Error("模型没有返回回复。");
            // 先保存完整回复，再开始向浏览器输出。刷新或断线也能恢复记录。
            sessions.complete(sessionId, turnId, answer, progress);
            return answer;
          } catch (error) {
            sessions.fail(sessionId, turnId, progress);
            throw error;
          }
        };
      } else {
        const error =
          turn.kind === "busy"
            ? "该会话正在处理消息，请稍后查看。"
            : "这条消息已经提交过，请查看历史记录。";
        return res.status(409).json({ error });
      }
    } else if (legacyInput.success) {
      // 保留原聊天 API，以兼容已有调用方。
      runReply = (reportProgress) => reply(legacyInput.data.messages, reportProgress);
    } else {
      return res.status(400).json({ error: "请提供有效的会话和消息。" });
    }
    res.vary("Accept");
    if (req.accepts(["application/json", chatStreamContentType]) !== chatStreamContentType) {
      const answer = await runReply();
      if (res.destroyed) return;
      return res.json({ reply: answer });
    }

    res.vary(chatProgressHeader);

    res.set({
      "Content-Type": chatStreamContentType + "; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    });
    const reportProgress: ReportProgress | undefined =
      req.get(chatProgressHeader) === "1"
        ? (progress) => {
            if (!res.destroyed) res.write(JSON.stringify({ type: "progress", ...progress }) + "\n");
          }
        : undefined;
    let answer: string;
    try {
      answer = await runReply(reportProgress);
    } catch (error) {
      if (!res.headersSent) {
        res.removeHeader("Content-Type");
        throw error;
      }
      console.error(error);
      if (!res.destroyed) {
        res.end(JSON.stringify({ type: "error", text: serviceError }) + "\n");
      }
      return;
    }
    if (res.destroyed) return;

    reportProgress?.({ text: "正在输出结果" });
    try {
      await pipeline(chatFrames(answer), res);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") throw error;
    }
  });

  app.use("/api/tasks", taskRouter(tasks));
  if (followUpRouter) app.use("/api/followups", followUpRouter);
  if (sessions) app.use("/api/sessions", sessionRouter(sessions));
  if (personalRouter) app.use("/api/personal", personalRouter);
  app.use("/api", (_req, res) => res.status(404).json({ error: "接口不存在。" }));
  app.use(handleApiError);

  app.use(express.static(resolve("public")));
  app.get("/assets/chat.js", (_req, res) => res.sendFile(resolve("dist/chat.js")));
  return app;
}

const serviceError = "服务暂时无法处理请求，请稍后重试。";

const handleApiError: ErrorRequestHandler = (error, _req, res, next) => {
  if (res.headersSent) return next(error);
  if (error.type === "entity.parse.failed") {
    return res.status(400).json({ error: "请求需要使用有效的 JSON。" });
  }
  if (error.type === "entity.too.large") {
    return res.status(413).json({ error: "对话太长，请刷新后开始新的对话。" });
  }
  console.error(error);
  res.status(500).json({ error: serviceError });
};
