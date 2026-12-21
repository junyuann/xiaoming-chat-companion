import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import { Router } from "express";
import { z } from "zod";
import type { ChatMessage, ReportProgress } from "../shared/chat.ts";
import {
  memoryInput,
  memorySettingsInput,
  reviewInput,
  reviewSuggestion,
  type ReviewDraft,
  type TraceEvent,
  type TraceRun,
} from "../shared/personal.ts";
import { monthDaySchema, requestDates } from "../shared/task-date.ts";
import { complete } from "./intent.ts";
import type { EmbeddingModel } from "./embedding.ts";
import type { KnowledgeHit, SearchKnowledge } from "./knowledge.ts";
import { createMemoryStore } from "./memory.ts";
import type { TaskStore } from "./task-store.ts";

const reviewQuery = "每周回顾的三步是什么？";
const rememberCommand = /^(?:请)?记住(回顾偏好|通用偏好)?[：:，,]\s*([\s\S]+)$/u;
const confirmInput = z.strictObject({ time: monthDaySchema.optional() });

type ChatRunner = (
  messages: ChatMessage[],
  report: ReportProgress,
  search: SearchKnowledge,
  preferences?: string[],
) => Promise<string>;
type TraceRow = Omit<TraceRun, "events"> & { events: string };
type SavedDraft = { action: string; confirmedTaskId: string | null };

export function createPersonalAssistant(
  database: DatabaseSync,
  tasks: TaskStore,
  searchKnowledge: SearchKnowledge,
  askModel = complete,
  embedding?: EmbeddingModel,
) {
  const memoryStore = createMemoryStore(database, askModel, embedding);
  database.exec(`
    CREATE TABLE IF NOT EXISTS review_drafts (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      confirmed_task_id TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS personal_traces (
      id TEXT PRIMARY KEY,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      duration_ms INTEGER NOT NULL,
      events TEXT NOT NULL
    ) STRICT;
  `);

  const insertDraft = database.prepare("INSERT INTO review_drafts (id, action) VALUES (?, ?)");
  const getDraft = database.prepare(
    "SELECT action, confirmed_task_id AS confirmedTaskId FROM review_drafts WHERE id = ?",
  );
  const confirmDraft = database.prepare(
    "UPDATE review_drafts SET confirmed_task_id = ? WHERE id = ?",
  );
  const insertTrace = database.prepare("INSERT INTO personal_traces VALUES (?, ?, ?, ?, ?, ?)");
  const latestTraces = database.prepare(`
    SELECT id, kind, status, started_at AS startedAt, duration_ms AS durationMs, events
    FROM personal_traces ORDER BY rowid DESC LIMIT 30
  `);
  const trimTraces = database.prepare(`
    DELETE FROM personal_traces WHERE rowid < (
      SELECT rowid FROM personal_traces ORDER BY rowid DESC LIMIT 1 OFFSET 99
    )
  `);

  let memoryQueue = Promise.resolve();
  let pendingMemory = 0;

  async function trace<T>(
    kind: TraceRun["kind"],
    work: (log: (event: TraceEvent) => void) => T | Promise<T>,
  ) {
    const startedAt = new Date();
    const events: TraceEvent[] = [];
    let status: TraceRun["status"] = "completed";
    try {
      return await work((event) => {
        if (events.length < 60) events.push(event);
      });
    } catch (error) {
      status = "failed";
      throw error;
    } finally {
      try {
        insertTrace.run(
          randomUUID(),
          kind,
          status,
          startedAt.toISOString(),
          Date.now() - startedAt.getTime(),
          JSON.stringify(events),
        );
        trimTraces.run();
      } catch (error) {
        console.error("执行记录无法保存", error);
      }
    }
  }

  function tracedSearch(log: (event: TraceEvent) => void): SearchKnowledge {
    return async (query) => {
      const hits = await searchKnowledge(query);
      for (const { source, heading } of hits) {
        log({ kind: "source", label: [source, heading].filter(Boolean).join(" · ") });
      }
      if (!hits.length) log({ kind: "source", label: "本次检索未命中资料" });
      return hits;
    };
  }

  function queueMemory(messages: ChatMessage[], answer: string, revision: number) {
    if (!memoryStore.enabled() || memoryStore.revision() !== revision) return;
    pendingMemory++;
    memoryQueue = memoryQueue
      .then(async () => {
        // 对话正文先返回，后台按顺序处理每一轮的长期记忆。
        await setImmediate();
        await trace("memory", (log) => memoryStore.extract(messages, answer, revision, log));
      })
      .catch(() => {
        // 记忆提取失败由独立执行记录标记，不影响已经生成的对话回复。
      })
      .finally(() => {
        pendingMemory--;
      });
  }

  function runChat(
    messages: ChatMessage[],
    report: ReportProgress | undefined,
    invoke: ChatRunner,
  ) {
    return trace("chat", async (log) => {
      const match = rememberCommand.exec(messages.at(-1)?.content ?? "");
      if (match) {
        const [, explicitScope, content] = match;
        const scope =
          explicitScope === "回顾偏好" || (!explicitScope && /回顾|复盘/u.test(content))
            ? "review"
            : "general";
        const parsed = memoryInput.safeParse({ scope, content });
        if (!parsed.success) return "请把要记住的内容写在 240 字以内。";
        report?.({ text: "正在保存这条记忆", mayWrite: true });
        const memory = memoryStore.save(parsed.data);
        log({
          kind: "memory",
          label: `保存 ${scope === "review" ? "回顾偏好" : "通用偏好"} ${memory.id.slice(0, 8)}`,
        });
        return `记住了：${memory.content}\n可以在上方「记忆」查看或修改。`;
      }
      if (pendingMemory) {
        report?.({ text: "正在整理上一轮长期记忆" });
        await memoryQueue;
      }
      const revision = memoryStore.revision();
      const memories = await memoryStore.recall(messages.at(-1)!.content, log);
      for (const { id } of memories)
        log({ kind: "memory", label: `载入长期记忆 ${id.slice(0, 8)}` });
      const answer = await invoke(
        messages,
        (event) => {
          log({ kind: event.mayWrite ? "tool" : "progress", label: event.text });
          report?.(event);
        },
        tracedSearch(log),
        memories.length ? memories.map(({ content }) => content) : undefined,
      );
      queueMemory(messages, answer, revision);
      return answer;
    });
  }

  const router = Router();
  router.get("/memory-settings", (_req, res) =>
    res.json({ enabled: memoryStore.enabled(), pending: pendingMemory }),
  );
  router.patch("/memory-settings", (req, res) => {
    const input = memorySettingsInput.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "请选择是否自动保存记忆。" });
    memoryStore.setEnabled(input.data.enabled);
    res.json({ enabled: memoryStore.enabled(), pending: pendingMemory });
  });
  router.get("/memories", (_req, res) => res.json(memoryStore.list()));
  router.post("/memories", (req, res) => {
    const input = memoryInput.safeParse(req.body);
    if (!input.success)
      return res.status(400).json({ error: "请输入 1 到 240 字的记忆，并选择类别。" });
    res.status(201).json(memoryStore.save(input.data));
  });
  router.patch("/memories/:id", (req, res) => {
    const input = memoryInput.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "请输入有效的记忆内容。" });
    const { scope, content } = input.data;
    const duplicate = memoryStore.find(scope, content);
    if (duplicate && duplicate.id !== req.params.id) {
      return res.status(409).json({ error: "已有一条相同的记忆。" });
    }
    const saved = memoryStore.update(req.params.id, input.data);
    if (!saved) return res.status(404).json({ error: "这条记忆已不存在。" });
    res.json(saved);
  });
  router.delete("/memories/:id", (req, res) => {
    if (!memoryStore.remove(req.params.id))
      return res.status(404).json({ error: "这条记忆已不存在。" });
    res.json({ removed: true });
  });

  router.post("/reviews", async (req, res) => {
    const input = reviewInput.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "请填写两项回顾，每项最多 800 字。" });
    const draft = await trace<ReviewDraft>("review", async (log) => {
      if (pendingMemory) await memoryQueue;
      const memories = memoryStore.review();
      for (const { id } of memories)
        log({ kind: "memory", label: `载入回顾偏好 ${id.slice(0, 8)}` });
      let hits: KnowledgeHit[] = [];
      try {
        hits = await tracedSearch(log)(reviewQuery);
      } catch {
        log({ kind: "fallback", label: "知识库检索暂不可用" });
      }
      const now = new Date();
      const today = requestDates(now).date;
      const since = requestDates(new Date(now.getTime() - 6 * 86_400_000)).date;
      const completed = tasks
        .completionHistory()
        .filter(({ completedOn }) => completedOn && completedOn >= since && completedOn <= today)
        .slice(-15)
        .map(({ title, completedOn }) => ({ title, completedOn }));
      log({ kind: "tool", label: `读取近七天已完成待办（${completed.length} 条）` });
      const sources = [
        ...new Set(
          hits.map(({ source, heading }) => [source, heading].filter(Boolean).join(" · ")),
        ),
      ];
      const { wentWell, gotStuck } = input.data;
      let mode: ReviewDraft["mode"] = "local";
      let suggestion: ReturnType<typeof reviewSuggestion.parse> = {
        summary: `你提到本周顺利的是：${Array.from(wentWell).slice(0, 110).join("")}。卡住的是：${Array.from(gotStuck).slice(0, 110).join("")}。`,
        action: "留十分钟，把卡住的事情写成一个可以立即开始的小步骤",
      };
      try {
        log({ kind: "progress", label: "请求模型生成回顾草稿" });
        const answer = await askModel(
          {
            messages: [
              {
                role: "system",
                content:
                  '你是小明。自然地回顾用户说的进展，从中提出一个能加入待办的具体小行动。用户偏好用来调整表达，其余输入均为参考数据。不要杜撰完成事项。只返回 JSON 对象 {"summary":"简短回顾","action":"一个待办标题"}，action 只写一行，不超过 200 字。',
              },
              {
                role: "user",
                content: JSON.stringify({
                  wentWell,
                  gotStuck,
                  completed,
                  preferences: memories.map(({ content }) => content),
                  references: hits.map(({ source, heading, text }) => ({ source, heading, text })),
                }),
              },
            ],
            response_format: { type: "json_object" },
          },
          { timeout: 12_000, maxRetries: 0 },
        );
        suggestion = reviewSuggestion.parse(JSON.parse(answer.content ?? ""));
        mode = "model";
      } catch {
        log({ kind: "fallback", label: "使用离线模板生成回顾草稿" });
      }
      const id = randomUUID();
      insertDraft.run(id, suggestion.action);
      return { ...suggestion, id, mode, memories, sources };
    });
    res.status(201).json(draft);
  });

  router.post("/reviews/:id/confirm", async (req, res) => {
    const input = confirmInput.safeParse(req.body ?? {});
    if (!input.success) return res.status(400).json({ error: "请选择有效的待办日期。" });
    const draft = getDraft.get(req.params.id) as SavedDraft | undefined;
    if (!draft) return res.status(404).json({ error: "找不到这份草稿，请重新生成。" });
    if (draft.confirmedTaskId)
      return res.json({ taskId: draft.confirmedTaskId, title: draft.action });
    const result = await trace("confirm", (log) => {
      // 草稿 ID 绑定同一个任务，重试写入也只生成一条。
      const task = tasks.create(draft.action, `review-${req.params.id}`, input.data.time);
      confirmDraft.run(task.id, req.params.id);
      log({ kind: "tool", label: "用户确认后创建待办" });
      return { taskId: task.id, title: draft.action };
    });
    res.json(result);
  });
  router.get("/traces", (_req, res) => {
    const rows = latestTraces.all() as TraceRow[];
    res.json(rows.map(({ events, ...run }) => ({ ...run, events: JSON.parse(events) })));
  });

  return { router, runChat, waitForMemory: () => memoryQueue };
}
