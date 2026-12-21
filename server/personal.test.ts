import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { Memory, MemorySettings, ReviewDraft, TraceRun } from "../shared/personal.ts";
import { createApp } from "./app.ts";
import { openDatabase } from "./database.ts";
import type { EmbeddingModel } from "./embedding.ts";
import type { complete } from "./intent.ts";
import { createPersonalAssistant } from "./personal.ts";
import { createSqliteTaskStore } from "./task-store.ts";

const reportInput = { wentWell: "按时交了报告", gotStuck: "没整理读书笔记" };
const handbook = {
  source: "每周回顾手册.md",
  heading: "每周回顾手册（PDF 第 1 页）",
  text: "选择一件顺利的事，找一件卡住的事，安排一个下周的小行动。",
  startLine: 2,
  endLine: 2,
  score: 0.8,
};

async function start(
  t: TestContext,
  filename = ":memory:",
  offline = false,
  options: { memoryAsk?: typeof complete; embedding?: EmbeddingModel } = {},
) {
  const db = openDatabase(filename);
  const tasks = createSqliteTaskStore(db);
  const requests: unknown[] = [];
  const ordinaryPreferences: (string[] | undefined)[] = [];
  const ask: typeof complete = async ({ messages }) => {
    if (offline) throw new Error("offline");
    const input = JSON.parse(String(messages[1].content));
    if ("latestUserMessage" in input || "items" in input) {
      return (
        options.memoryAsk?.({ messages }) ?? { content: JSON.stringify({ facts: [] }), calls: [] }
      );
    }
    requests.push(input);
    return {
      content: JSON.stringify({ summary: "这周按时交了报告。", action: "用十分钟整理一页笔记" }),
      calls: [],
    };
  };
  const personal = createPersonalAssistant(
    db,
    tasks,
    async () => [handbook],
    ask,
    options.embedding,
  );
  const app = createApp({
    tasks,
    personalRouter: personal.router,
    reply: (messages, report) =>
      personal.runChat(messages, report, async (_messages, progress, search, preferences) => {
        ordinaryPreferences.push(preferences);
        progress({ text: "正在调用 suggest_plan" });
        await search("每周回顾");
        return "收到。";
      }),
  });
  const server = app.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as AddressInfo;
  let closed = false;
  async function close() {
    if (closed) return;
    closed = true;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await personal.waitForMemory();
    db.close();
  }
  t.after(close);

  async function http<T>(path: string, method = "GET", body?: unknown, status = 200) {
    const res = await fetch(`http://127.0.0.1:${address.port}/api/${path}`, {
      method,
      ...(body === undefined
        ? {}
        : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    assert.equal(res.status, status);
    return res.json() as Promise<T>;
  }
  const personalApi = <T>(path: string, method?: string, body?: unknown, status?: number) =>
    http<T>("personal/" + path, method, body, status);
  const chat = (content: string) =>
    http<{ reply: string }>("chat", "POST", { messages: [{ role: "user", content }] });
  return {
    tasks,
    db,
    requests,
    ordinaryPreferences,
    personalApi,
    chat,
    close,
    waitForMemory: personal.waitForMemory,
  };
}

test("跨会话保存回顾偏好，修改和删除后草稿使用最新记忆", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "xiaoming-personal-"));
  const db = join(dir, "personal.sqlite");
  try {
    const first = await start(t, db);
    try {
      assert.match((await first.chat("记住，我做周回顾时喜欢简短一点。")).reply, /记住了/u);
      assert.equal(first.ordinaryPreferences.length, 0);
    } finally {
      await first.close();
    }
    const next = await start(t, db);
    try {
      const [memory] = await next.personalApi<Memory[]>("memories");
      assert.equal(memory.scope, "review");
      assert.match(memory.content, /简短/u);
      await next.personalApi("memories/" + memory.id, "PATCH", {
        content: "回顾时请给一个具体例子。",
        scope: "review",
      });
      const draft = await next.personalApi<ReviewDraft>("reviews", "POST", reportInput, 201);
      assert.deepEqual(
        draft.memories.map(({ content }) => content),
        ["回顾时请给一个具体例子。"],
      );
      assert.match(JSON.stringify(next.requests[0]), /一个具体例子/u);
      await next.personalApi("memories/" + memory.id, "DELETE");
      const refreshed = await next.personalApi<ReviewDraft>("reviews", "POST", reportInput, 201);
      assert.deepEqual(refreshed.memories, []);
      assert.doesNotMatch(JSON.stringify(next.requests[1]), /一个具体例子/u);
      const traces = await next.personalApi<TraceRun[]>("traces");
      assert.ok(
        traces.some((run) =>
          run.events.some(
            ({ kind, label }) => kind === "source" && label.includes(handbook.source),
          ),
        ),
      );
      assert.ok(traces.some((run) => run.events.some(({ kind }) => kind === "memory")));
      assert.doesNotMatch(JSON.stringify(traces), /一个具体例子/u);
    } finally {
      await next.close();
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("回顾草稿与任务写入分离，重复确认只创建一条指定日期的待办", async (t) => {
  const { tasks, personalApi } = await start(t);
  const draft = await personalApi<ReviewDraft>("reviews", "POST", reportInput, 201);
  assert.equal(draft.mode, "model");
  assert.equal(tasks.list().length, 0);
  const confirm = () =>
    personalApi<{ taskId: string }>(`reviews/${draft.id}/confirm`, "POST", { time: "12/20" });
  const [first, second] = await Promise.all([confirm(), confirm()]);
  assert.equal(first.taskId, second.taskId);
  assert.deepEqual(
    tasks.list().map(({ title, time }) => ({ title, time })),
    [{ title: draft.action, time: "12/20" }],
  );
  const traces = await personalApi<TraceRun[]>("traces");
  assert.equal(traces.filter(({ kind }) => kind === "confirm").length, 1);
  assert.match(JSON.stringify(traces[0]), /用户确认后创建待办/u);
});

test("通用偏好传给普通对话，模型不可用时回顾保留确认步骤", async (t) => {
  const { chat, tasks, personalApi, ordinaryPreferences } = await start(t, ":memory:", true);
  await chat("记住通用偏好：回答简短一点");
  await chat("今天事情挺多。");
  assert.deepEqual(ordinaryPreferences, [["回答简短一点"]]);
  const draft = await personalApi<ReviewDraft>("reviews", "POST", reportInput, 201);
  assert.equal(draft.mode, "local");
  assert.deepEqual(draft.memories, []);
  assert.equal(tasks.list().length, 0);
  await personalApi(`reviews/${draft.id}/confirm`, "POST", { time: "2/31" }, 400);
  assert.equal(tasks.list().length, 0);
  const traces = await personalApi<TraceRun[]>("traces");
  assert.match(JSON.stringify(traces), /离线模板/u);
});

const testEmbedding: EmbeddingModel = {
  id: "test-memory",
  async embed(texts) {
    return texts.map((text) => (/咖啡|茶|饮品/u.test(text) ? [1, 0] : [0, 1]));
  },
};

const fact = (content: string, evidence: string) => ({ scope: "general", content, evidence });

test("自动提取、向量入库、重复跳过、更新偏好并跨会话召回", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "xiaoming-memory-"));
  const filename = join(dir, "memory.sqlite");
  let compared = 0;
  const memoryAsk: typeof complete = async ({ messages }) => {
    const input = JSON.parse(String(messages[1].content));
    if (input.items) {
      compared++;
      const [item] = input.items;
      return {
        content: JSON.stringify({
          decisions: [
            { number: 1, action: "update", id: item.candidates[0].id, content: "用户现在喜欢茶。" },
          ],
        }),
        calls: [],
      };
    }
    const latest = input.latestUserMessage;
    const facts =
      latest === "我平时喜欢咖啡"
        ? [fact("用户喜欢咖啡。", latest)]
        : latest === "我现在更喜欢茶了"
          ? [fact("用户现在喜欢茶。", latest)]
          : latest === "你好"
            ? [fact("用户喜欢篮球。", "助手说喜欢篮球")]
            : [];
    return { content: JSON.stringify({ facts }), calls: [] };
  };
  try {
    const first = await start(t, filename, false, { memoryAsk, embedding: testEmbedding });
    try {
      assert.equal((await first.chat("我平时喜欢咖啡")).reply, "收到。");
      await first.waitForMemory();
      const [saved] = await first.personalApi<Memory[]>("memories");
      assert.equal(saved.origin, "automatic");
      assert.equal(saved.content, "用户喜欢咖啡。");
      assert.equal(
        first.db.prepare("SELECT COUNT(*) AS n FROM personal_memory_vectors").get()?.n,
        1,
      );
      await first.chat("我平时喜欢咖啡");
      await first.waitForMemory();
      assert.equal(compared, 0);
      await first.chat("你好");
      await first.waitForMemory();
      assert.equal((await first.personalApi<Memory[]>("memories")).length, 1);
      await first.chat("我现在更喜欢茶了");
      await first.waitForMemory();
      const [updated] = await first.personalApi<Memory[]>("memories");
      assert.equal(updated.id, saved.id);
      assert.equal(updated.content, "用户现在喜欢茶。");
      assert.equal(compared, 1);
    } finally {
      await first.close();
    }
    const next = await start(t, filename, false, { memoryAsk, embedding: testEmbedding });
    try {
      await next.chat("我喜欢什么饮品？");
      await next.waitForMemory();
      assert.deepEqual(next.ordinaryPreferences.at(-1), ["用户现在喜欢茶。"]);
      const [saved] = await next.personalApi<Memory[]>("memories");
      await next.personalApi("memories/" + saved.id, "DELETE");
      assert.equal(
        next.db.prepare("SELECT COUNT(*) AS n FROM personal_memory_vectors").get()?.n,
        0,
      );
      await next.chat("我喜欢什么饮品？");
      assert.equal(next.ordinaryPreferences.at(-1), undefined);
    } finally {
      await next.close();
    }
  } finally {
    await rm(dir, { force: true, recursive: true });
  }
});

test("自动记忆在后台执行，关闭开关会取消尚未写入的记忆", async (t) => {
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  let requested!: () => void;
  const started = new Promise<void>((resolve) => {
    requested = resolve;
  });
  const memoryAsk: typeof complete = async () => {
    requested();
    await blocked;
    return {
      content: JSON.stringify({ facts: [fact("用户喜欢咖啡。", "我平时喜欢咖啡")] }),
      calls: [],
    };
  };
  const app = await start(t, ":memory:", false, { memoryAsk, embedding: testEmbedding });
  try {
    assert.equal((await app.chat("我平时喜欢咖啡")).reply, "收到。");
    await started;
    const state = await app.personalApi<MemorySettings>("memory-settings");
    assert.deepEqual(state, { enabled: true, pending: 1 });
    await app.personalApi("memory-settings", "PATCH", { enabled: false });
  } finally {
    release();
  }
  await app.waitForMemory();
  assert.deepEqual(await app.personalApi<Memory[]>("memories"), []);
  await app.chat("我平时喜欢咖啡");
  await app.waitForMemory();
  assert.deepEqual(await app.personalApi<Memory[]>("memories"), []);
  await app.chat("记住通用偏好：回答简短一点");
  assert.equal((await app.personalApi<Memory[]>("memories"))[0].origin, "manual");
});
