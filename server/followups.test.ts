import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatMessage } from "../shared/chat.ts";
import type { FollowUp } from "../shared/followup.ts";
import type { SessionSummary } from "../shared/session.ts";
import { createApp } from "./app.ts";
import { openDatabase } from "./database.ts";
import { createFollowUps } from "./followups.ts";
import type { complete } from "./intent.ts";
import { createSessionStore } from "./sessions.ts";
import { createSqliteTaskStore } from "./task-store.ts";

async function start(t: TestContext, filename: string, clock: () => Date, ask: typeof complete) {
  const db = openDatabase(filename);
  const tasks = createSqliteTaskStore(db);
  const sessions = createSessionStore(db);
  const followUps = createFollowUps(db, tasks, sessions, ask, clock);
  const received: ChatMessage[][] = [];
  const app = createApp({
    tasks,
    sessions,
    followUpRouter: followUps.router,
    async reply(messages) {
      received.push(messages);
      return "收到。";
    },
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    followUps.stop();
    await server[Symbol.asyncDispose]();
    db.close();
  }
  t.after(close);
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
  async function http<T>(path: string, method = "GET", body?: unknown, status = 200) {
    const response = await fetch(base + path, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, status);
    return (status === 204 ? undefined : await response.json()) as T;
  }
  const list = () => http<FollowUp[]>("/followups");
  return { db, tasks, sessions, followUps, received, http, list, close };
}

test("待办和定时回访一起保存，重启后到期只生成一条主动消息，并可自然接着聊", async (t) => {
  const directory = await mkdtemp(join(tmpdir(), "xiaoming-followup-"));
  const filename = join(directory, "events.sqlite");
  let now = new Date("2026-12-22T09:00:00+08:00");
  const modelRequests: unknown[] = [];
  const ask: typeof complete = async ({ messages }) => {
    modelRequests.push(JSON.parse(String(messages[1].content)));
    return { calls: [], content: '{"message":"刚才的面试感觉怎么样，愿意聊聊吗？"}' };
  };
  const id = randomUUID();
  try {
    const first = await start(t, filename, () => now, ask);
    try {
      first.tasks.replaceAll(
        [{ id, title: "模拟面试", done: false, time: "12/22" }],
        [{ taskId: id, draft: { at: "2026-12-22T09:01:00+08:00", prompt: "询问面试感觉和结果" } }],
      );
      const [pending] = await first.list();
      assert.equal(pending.status, "pending");
      assert.equal(pending.scheduledAt, "2026-12-22T01:01:00.000Z");
      assert.equal(pending.prompt, "询问面试感觉和结果");
      await first.followUps.runDue();
      assert.equal(modelRequests.length, 0);
    } finally {
      await first.close();
    }
    now = new Date("2026-12-22T09:02:00+08:00");
    const next = await start(t, filename, () => now, ask);
    try {
      await next.followUps.runDue();
      await next.followUps.runDue();
      const [sent] = await next.list();
      assert.equal(sent.status, "sent");
      assert.equal(sent.readAt, null);
      assert.match(sent.message!, /面试感觉/u);
      assert.deepEqual(modelRequests, [
        { taskTitle: "模拟面试", done: false, topic: "询问面试感觉和结果" },
      ]);
      const session = await next.http<SessionSummary>(`/followups/${id}/open`, "POST");
      const reopened = await next.http<SessionSummary>(`/followups/${id}/open`, "POST");
      assert.equal(reopened.id, session.id);
      assert.equal(next.sessions.list().length, 1);
      assert.equal(next.sessions.get(session.id)?.messages[0].role, "assistant");
      assert.equal(next.sessions.get(session.id)?.messages[0].content, sent.message);
      assert.ok((await next.list())[0].readAt);
      await next.http("/chat", "POST", {
        sessionId: session.id,
        turnId: randomUUID(),
        content: "发挥挺好的",
      });
      assert.deepEqual(next.received[0], [
        { role: "assistant", content: sent.message },
        { role: "user", content: "发挥挺好的" },
      ]);
    } finally {
      await next.close();
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("实际定时器因任务完成被提前唤醒，模型收到真实完成状态", async (t) => {
  const calls: unknown[] = [];
  const ask: typeof complete = async ({ messages }) => {
    calls.push(JSON.parse(String(messages[1].content)));
    return { calls: [], content: '{"message":"考试结束后感觉怎么样？"}' };
  };
  const app = await start(t, ":memory:", () => new Date(), ask);
  const task = app.tasks.create("准备考试");
  app.followUps.start();
  app.tasks.update(task.id, { done: true });
  const deadline = Date.now() + 4000;
  while ((await app.list())[0].status !== "sent") {
    if (Date.now() > deadline) throw new Error("完成事件未触发回访");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(calls.length, 1);
  assert.equal((calls[0] as { done: boolean }).done, true);
  assert.match((await app.list())[0].message!, /考试/u);
});

test("取消、删除、明确不回访、改期与模型失败均能安全处理", async (t) => {
  const now = new Date("2026-12-22T22:00:00+08:00");
  const app = await start(
    t,
    ":memory:",
    () => now,
    async () => {
      throw new Error("offline");
    },
  );
  const cancel = app.tasks.create("取消回访", undefined, "12/22");
  const remove = app.tasks.create("删除任务", undefined, "12/22");
  const rename = app.tasks.create("旧标题", undefined, "12/22");
  const suppressed = randomUUID();
  app.tasks.replaceAll(
    [...app.tasks.list(), { id: suppressed, title: "不需要回访", done: false, time: "12/22" }],
    [{ taskId: suppressed, draft: null }],
  );
  assert.equal((await app.list()).length, 3);
  await app.http(`/followups/${cancel.id}/cancel`, "POST");
  app.tasks.remove(remove.id);
  app.tasks.update(rename.id, { title: "新标题", time: "12/24" });
  const [pending] = await app.list();
  assert.equal(pending.taskId, rename.id);
  assert.equal(pending.scheduledAt, "2026-12-24T13:00:00.000Z");
  assert.match(pending.prompt, /新标题/u);
  app.tasks.update(rename.id, { done: true });
  await app.followUps.runDue();
  const [sent] = await app.list();
  assert.equal(sent.status, "sent");
  assert.match(sent.message!, /已经完成了「新标题」/u);
  assert.equal(
    app.db.prepare("SELECT COUNT(*) AS n FROM task_followups WHERE task_id = ?").get(remove.id)?.n,
    0,
  );
});

test("模型生成回访期间删除任务，不产生过期主动消息", async (t) => {
  let release!: () => void;
  let begun!: () => void;
  const busy = new Promise<void>((resolve) => {
    begun = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const app = await start(
    t,
    ":memory:",
    () => new Date(),
    async () => {
      begun();
      await blocked;
      return { calls: [], content: '{"message":"进展怎么样？"}' };
    },
  );
  const task = app.tasks.create("将删除的任务");
  app.tasks.update(task.id, { done: true });
  const running = app.followUps.runDue();
  await busy;
  app.tasks.remove(task.id);
  release();
  await running;
  assert.deepEqual(await app.list(), []);
});
