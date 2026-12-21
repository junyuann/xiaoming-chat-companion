import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import type { ChatMessage } from "../shared/chat.ts";
import { createApp } from "./app.ts";
import { createContextManager, type AgentContext } from "./context.ts";
import { openDatabase } from "./database.ts";
import type { complete } from "./intent.ts";
import { createSessionStore, type SessionStore } from "./sessions.ts";
import { createSqliteTaskStore } from "./task-store.ts";

function turn(
  sessions: SessionStore,
  sessionId: string,
  user: string,
  assistant: string,
  progress: string[] = [],
) {
  const turnId = randomUUID();
  assert.equal(sessions.begin({ sessionId, turnId, content: user }).kind, "started");
  sessions.complete(sessionId, turnId, assistant, progress);
}

const latest: ChatMessage = { role: "user", content: "继续刚才的话题" };
const longList = [
  "待办（20 项）",
  ...Array.from(
    { length: 20 },
    (_, index) => `• 12/22 阅读和整理第 ${index + 1} 章学习资料，撰写对应的读书笔记`,
  ),
  "",
  "已完成（0 项）",
  "已添加「备用任务」。",
].join("\n");

test("低压只缩短较早的清单工具结果，保留最近对话及原始记录", async () => {
  const db = openDatabase(":memory:");
  try {
    const sessions = createSessionStore(db);
    const session = sessions.create();
    const manager = createContextManager(
      db,
      async () => {
        throw new Error("低压无需调用模型");
      },
      { lowTokens: 100, mediumTokens: 100_000, recentTurns: 1 },
    );
    turn(sessions, session.id, "查看清单", longList, [
      "第 1 步 · 正在读取任务清单（list_tasks · 1/1）",
    ]);
    turn(sessions, session.id, "普通聊天中的排版示例", longList);
    turn(sessions, session.id, "最近完整清单", longList, [
      "第 1 步 · 正在读取任务清单（list_tasks · 1/1）",
    ]);
    const progress: string[] = [];
    const prepared = await manager.prepare(session.id, latest, ({ text }) => progress.push(text));
    const oldOutput = prepared.messages[1].content;
    assert.ok(oldOutput.length < longList.length);
    assert.match(oldOutput, /待办（20 项）/u);
    assert.match(oldOutput, /早期清单快照/u);
    assert.match(oldOutput, /已添加「备用任务」/u);
    assert.equal(prepared.messages[3].content, longList);
    assert.equal(prepared.messages[5].content, longList);
    assert.equal(sessions.get(session.id)?.messages[1].content, longList);
    assert.match(progress.join("\n"), /低压压缩.*Token \d+ → \d+/u);
    assert.equal(prepared.context.historySummary, undefined);
  } finally {
    db.close();
  }
});

test("中压持久化摘要，再次压缩仅合并新增的较早完整轮次", async () => {
  const db = openDatabase(":memory:");
  try {
    const sessions = createSessionStore(db);
    const a = sessions.create();
    const b = sessions.create();
    const inputs: { previousSummary: string; messages: ChatMessage[] }[] = [];
    const ask: typeof complete = async ({ messages }) => {
      const input = JSON.parse(String(messages[1].content));
      inputs.push(input);
      return {
        content: JSON.stringify({
          summary:
            inputs.length === 1
              ? "用户把计划命名为蓝色雨燕。"
              : "用户把计划命名为蓝色雨燕，并继续讨论学习。",
        }),
        calls: [],
      };
    };
    const limits = { lowTokens: 100, mediumTokens: 200, recentTurns: 1 };
    const manager = createContextManager(db, ask, limits);
    turn(sessions, a.id, "计划代号蓝色雨燕", "前期细节".repeat(80));
    turn(
      sessions,
      a.id,
      "优先级安排",
      "12/22 任务推荐优先级顺序\n1\t复习\n优先级由ai根据任务和完成历史判断，需要更改吗",
    );
    turn(sessions, a.id, "近期学习", "近期讨论".repeat(80));
    const first = await manager.prepare(a.id, latest, () => {});
    assert.equal(first.context.historySummary, "用户把计划命名为蓝色雨燕。");
    assert.equal(first.messages.length, 3);
    assert.deepEqual(first.messages[0], { role: "user", content: "近期学习" });
    assert.ok(first.context.archivedReplies?.[0].includes("任务推荐优先级顺序"));
    assert.equal(inputs[0].messages.length, 4);
    const saved = db
      .prepare(
        "SELECT through_message_id AS cursor FROM chat_context_summaries WHERE session_id = ?",
      )
      .get(a.id);
    assert.equal(saved?.cursor, sessions.get(a.id)?.messages[3].id);
    const reopened = createContextManager(db, ask, limits);
    const restored = await reopened.prepare(a.id, latest, () => {});
    assert.equal(restored.context.historySummary, first.context.historySummary);
    assert.equal(inputs.length, 1);
    turn(sessions, a.id, latest.content, "后来的细节".repeat(80));
    const second = await reopened.prepare(a.id, { role: "user", content: "下一轮" }, () => {});
    assert.equal(inputs.length, 2);
    assert.equal(inputs[1].previousSummary, first.context.historySummary);
    assert.equal(inputs[1].messages.length, 2);
    assert.equal(inputs[1].messages[0].content, "近期学习");
    assert.match(second.context.historySummary!, /继续讨论学习/u);
    assert.equal(sessions.get(a.id)?.messages.length, 8);
    const isolated = await manager.prepare(b.id, latest, () => {});
    assert.deepEqual(isolated.messages, [latest]);
    assert.equal(isolated.context.historySummary, undefined);
    assert.equal(sessions.remove(a.id), "removed");
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chat_context_summaries").get()?.n, 0);
  } finally {
    db.close();
  }
});

test("摘要失败时保留原历史和既有摘要游标", async () => {
  const db = openDatabase(":memory:");
  try {
    const sessions = createSessionStore(db);
    const a = sessions.create();
    const manager = createContextManager(
      db,
      async () => {
        throw new Error("offline");
      },
      { lowTokens: 100, mediumTokens: 200, recentTurns: 1 },
    );
    turn(sessions, a.id, "早期信息", "早期细节".repeat(100));
    turn(sessions, a.id, "现在讨论", "近期细节".repeat(100));
    const progress: string[] = [];
    const result = await manager.prepare(a.id, latest, ({ text }) => progress.push(text));
    assert.equal(result.messages.length, 5);
    assert.equal(result.messages[1].content, "早期细节".repeat(100));
    assert.equal(result.context.historySummary, undefined);
    assert.equal(db.prepare("SELECT COUNT(*) AS n FROM chat_context_summaries").get()?.n, 0);
    assert.match(progress.join("\n"), /摘要暂不可用/u);
  } finally {
    db.close();
  }
});

test("正式会话接口将压缩摘要和近期消息送入 Agent，记录压缩过程", async (t) => {
  const db = openDatabase(":memory:");
  const sessions = createSessionStore(db);
  const session = sessions.create();
  turn(sessions, session.id, "早期目标", "详情".repeat(300));
  turn(sessions, session.id, "近期话题", "确认");
  const manager = createContextManager(
    db,
    async () => ({ content: '{"summary":"用户明确早期目标。"}', calls: [] }),
    { lowTokens: 100, mediumTokens: 200, recentTurns: 1 },
  );
  let received: { messages: ChatMessage[]; context?: AgentContext } | undefined;
  const app = createApp({
    tasks: createSqliteTaskStore(db),
    sessions,
    contextManager: manager,
    async reply(messages, _report, context) {
      received = { messages, context };
      return "接着聊";
    },
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(async () => {
    await server[Symbol.asyncDispose]();
    db.close();
  });
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  const res = await fetch(base + "/chat", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ sessionId: session.id, turnId: randomUUID(), content: "继续" }),
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).reply, "接着聊");
  assert.equal(received?.context?.historySummary, "用户明确早期目标。");
  assert.deepEqual(received?.messages, [
    { role: "user", content: "近期话题" },
    { role: "assistant", content: "确认" },
    { role: "user", content: "继续" },
  ]);
  const saved = sessions.get(session.id)!;
  assert.equal(saved.messages.length, 6);
  assert.match(saved.messages.at(-1)!.progress.join("\n"), /中压压缩完成/u);
});
