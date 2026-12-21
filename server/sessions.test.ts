import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  chatProgressHeader,
  chatStreamContentType,
  type ChatMessage,
  type ReportProgress,
} from "../shared/chat.ts";
import type { SessionDetail, SessionSummary } from "../shared/session.ts";
import { createApp } from "./app.ts";
import { openDatabase } from "./database.ts";
import { createSessionStore } from "./sessions.ts";
import { createSqliteTaskStore } from "./task-store.ts";

async function start(
  t: TestContext,
  filename = ":memory:",
  run?: (messages: ChatMessage[], report?: ReportProgress) => Promise<string>,
) {
  const db = openDatabase(filename);
  const conversations: ChatMessage[][] = [];
  const sessions = createSessionStore(db);
  const app = createApp({
    tasks: createSqliteTaskStore(db),
    sessions,
    async reply(messages, reportProgress) {
      conversations.push(messages);
      if (run) return run(messages, reportProgress);
      reportProgress?.({ text: "正在读取上下文" });
      return "收到";
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    await server[Symbol.asyncDispose]();
    db.close();
  }
  t.after(close);
  async function http<T>(path: string, method = "GET", body?: unknown, status = 200) {
    const res = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(res.status, status);
    return (status === 204 ? undefined : await res.json()) as T;
  }
  const create = () => http<SessionSummary>("/sessions", "POST", undefined, 201);
  const get = (id: string) => http<SessionDetail>("/sessions/" + id);
  const chat = (sessionId: string, content: string, turnId = randomUUID(), status = 200) =>
    http<{ reply: string }>("/chat", "POST", { sessionId, content, turnId }, status);
  return { db, sessions, base, conversations, close, http, create, get, chat };
}

test("会话独立、流式回复与工具进度入库、重启后继续之前的对话", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "xiaoming-sessions-"));
  const filename = join(dir, "test.sqlite");
  try {
    const first = await start(t, filename);
    const a = await first.create();
    const b = await first.create();
    const turnId = randomUUID();
    try {
      const res = await fetch(first.base + "/chat", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: chatStreamContentType,
          [chatProgressHeader]: "1",
        },
        body: JSON.stringify({ sessionId: a.id, content: "讨论学习计划", turnId }),
      });
      assert.equal(res.status, 200);
      const frames = (await res.text())
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      assert.equal(frames.at(-1).type, "done");
      assert.ok(frames.some(({ type, text }) => type === "progress" && text === "正在读取上下文"));
      const saved = await first.get(a.id);
      assert.equal(saved.title, "讨论学习计划");
      assert.deepEqual(
        saved.messages.map(({ role, content, status }) => ({ role, content, status })),
        [
          { role: "user", content: "讨论学习计划", status: "completed" },
          { role: "assistant", content: "收到", status: "completed" },
        ],
      );
      assert.deepEqual(saved.messages[1].progress, ["正在读取上下文"]);
      assert.equal((await first.chat(a.id, "讨论学习计划", turnId)).reply, "收到");
      assert.equal(first.conversations.length, 1);
      await first.chat(a.id, "不同请求", turnId, 409);
      await first.http("/sessions/" + a.id, "PATCH", { title: "我的学习计划" });
      await first.chat(b.id, "聊聊天气");
      assert.deepEqual(first.conversations[1], [{ role: "user", content: "聊聊天气" }]);
    } finally {
      await first.close();
    }
    const next = await start(t, filename);
    try {
      assert.equal((await next.get(a.id)).title, "我的学习计划");
      await next.chat(a.id, "继续刚才的话题");
      assert.deepEqual(next.conversations[0], [
        { role: "user", content: "讨论学习计划" },
        { role: "assistant", content: "收到" },
        { role: "user", content: "继续刚才的话题" },
      ]);
      await next.http("/sessions/" + a.id, "DELETE", undefined, 204);
      await next.http("/sessions/" + a.id, "GET", undefined, 404);
      assert.equal(
        next.db.prepare("SELECT COUNT(*) AS n FROM chat_messages WHERE session_id = ?").get(a.id)
          ?.n,
        0,
      );
      assert.equal((await next.get(b.id)).messages.length, 2);
    } finally {
      await next.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("并发时只执行一次，同一请求断线后可恢复已保存的回复", async (t) => {
  let started!: () => void;
  let release!: () => void;
  const ready = new Promise<void>((resolve) => {
    started = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const app = await start(t, ":memory:", async (_messages, report) => {
    report?.({ text: "工具处理中", mayWrite: true });
    started();
    await blocked;
    return "已完成";
  });
  const a = await app.create();
  const controller = new AbortController();
  const turnId = randomUUID();
  const request = fetch(app.base + "/chat", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: chatStreamContentType,
      [chatProgressHeader]: "1",
    },
    body: JSON.stringify({ sessionId: a.id, content: "执行一次", turnId }),
    signal: controller.signal,
  });
  const response = await request;
  try {
    await ready;
    assert.equal((await app.get(a.id)).messages[0].status, "pending");
    await app.chat(a.id, "其他消息", randomUUID(), 409);
    await app.http("/sessions/" + a.id, "DELETE", undefined, 409);
    controller.abort();
    await response.body?.cancel().catch(() => {});
  } finally {
    release();
  }
  const deadline = Date.now() + 4000;
  while ((await app.get(a.id)).messages.length < 2) {
    if (Date.now() > deadline) throw new Error("断线后未保存回复");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal((await app.chat(a.id, "执行一次", turnId)).reply, "已完成");
  assert.equal(app.conversations.length, 1);
});

test("失败及服务重启留下的消息可见，但不会被重复送入 Agent", async (t) => {
  t.mock.method(console, "error", () => {});
  const app = await start(t, ":memory:", async (messages) => {
    if (messages.at(-1)?.content === "失败操作") throw new Error("模拟模型失败");
    return "成功";
  });
  const a = await app.create();
  const failedId = randomUUID();
  await app.chat(a.id, "失败操作", failedId, 500);
  assert.equal((await app.get(a.id)).messages[0].status, "failed");
  await app.chat(a.id, "失败操作", failedId, 409);
  await app.chat(a.id, "新的请求");
  assert.deepEqual(app.conversations.at(-1), [{ role: "user", content: "新的请求" }]);
  app.sessions.begin({ sessionId: a.id, turnId: randomUUID(), content: "服务中断时的消息" });
  const reopened = createSessionStore(app.db);
  assert.equal(reopened.get(a.id)?.messages.at(-1)?.status, "failed");
});
