import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { chatStreamContentType, type ChatMessage, type ReportProgress } from "../shared/chat.ts";
import { requestReply } from "../src/chat-client.ts";
import { requestDates } from "../shared/task-date.ts";
import { createApp } from "./app.ts";
import { openDatabase } from "./database.ts";
import { createSqliteTaskStore } from "./task-store.ts";

function storedTasks(filename: string) {
  const database = openDatabase(filename);
  try {
    return createSqliteTaskStore(database).list();
  } finally {
    database.close();
  }
}

async function startTestApp(
  t: TestContext,
  answer: string | ((reportProgress?: ReportProgress) => Promise<string>) = "收到",
  legacyTasks?: unknown,
) {
  const directory = await mkdtemp(join(tmpdir(), "todo-agent-"));
  const filename = join(directory, "test.sqlite");
  const legacyFilename = join(directory, "tasks.json");
  if (legacyTasks !== undefined) await writeFile(legacyFilename, JSON.stringify(legacyTasks));
  const database = openDatabase(filename);
  t.after(async () => {
    database.close();
    await rm(directory, { recursive: true, force: true });
  });
  const conversations: ChatMessage[][] = [];
  const app = createApp({
    tasks: createSqliteTaskStore(database, legacyFilename),
    async reply(messages, reportProgress) {
      conversations.push(messages);
      return typeof answer === "function" ? answer(reportProgress) : answer;
    },
  });

  const server = app.listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;

  async function request(method: string, path: string, body?: unknown) {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    return {
      status: response.status,
      body: response.status === 204 ? null : await response.json(),
    };
  }

  return { request, conversations, filename, chatUrl: `http://127.0.0.1:${port}/api/chat` };
}

test("任务 API 可以创建、列出、修改和删除任务", async (t) => {
  const { request } = await startTestApp(t);
  const collection = "/api/tasks";
  assert.deepEqual(await request("GET", collection), { status: 200, body: [] });

  const before = requestDates(new Date()).today;
  const created = await request("POST", collection, { title: " 买牛奶 " });
  assert.equal(created.status, 201);
  const task = created.body;
  assert.equal(typeof task.id, "string");
  assert.ok([before, requestDates(new Date()).today].includes(task.time));
  assert.deepEqual(task, { id: task.id, title: "买牛奶", done: false, time: task.time });

  const item = collection + "/" + task.id;
  const completed = await request("PATCH", item, { done: true });
  assert.deepEqual(completed, { status: 200, body: { ...task, done: true } });
  const renamed = await request("PATCH", item, { title: "买面包" });
  assert.deepEqual(renamed, {
    status: 200,
    body: { ...task, title: "买面包", done: true },
  });
  assert.deepEqual((await request("GET", collection)).body, [renamed.body]);

  assert.deepEqual(await request("DELETE", item), { status: 204, body: null });
  assert.deepEqual((await request("GET", collection)).body, []);
});

test("指定任务日期可保存、改期并重新读取，无效日期不会写入", async (t) => {
  const { request, filename } = await startTestApp(t);
  const path = "/api/tasks";
  const created = await request("POST", path, { title: "学数学", time: "7/29" });
  assert.equal(created.status, 201);
  assert.equal(created.body.time, "7/29");
  const item = path + "/" + created.body.id;
  const moved = await request("PATCH", item, { time: "8/1" });
  assert.deepEqual(moved, { status: 200, body: { ...created.body, time: "8/1" } });
  assert.equal((await request("POST", path, { title: "学物理", time: "4/31" })).status, 400);
  assert.equal((await request("PATCH", item, { time: "13/1" })).status, 400);
  assert.deepEqual(storedTasks(filename), [moved.body]);
});

test("任务 API 拒绝无效输入并区分不存在的任务", async (t) => {
  const { request } = await startTestApp(t);
  assert.equal((await request("POST", "/api/tasks", { title: " " })).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", {})).status, 400);
  assert.equal((await request("PATCH", "/api/tasks/missing", { done: true })).status, 404);
  assert.equal((await request("DELETE", "/api/tasks/missing")).status, 404);
});

test("更新已有 JSON 清单时保留其他任务和扩展字段", async (t) => {
  const first = { id: "a", title: "买牛奶", done: false, priority: 1 };
  const second = { id: "b", title: "取快递", done: false };
  const { request, filename } = await startTestApp(t, "收到", [first, second]);

  assert.equal((await request("PATCH", "/api/tasks/a", { done: true })).status, 200);
  assert.deepEqual(storedTasks(filename), [{ ...first, done: true }, second]);
});

test("聊天 API 只将有效的完整对话传给智能体，并返回其回复", async (t) => {
  const { request, conversations } = await startTestApp(t);
  const messages = [
    { role: "user", content: "你好" },
    { role: "assistant", content: "你好！" },
    { role: "user", content: "今天有哪些待办？" },
  ];
  const valid = await request("POST", "/api/chat", { messages });
  assert.deepEqual(valid, { status: 200, body: { reply: "收到" } });

  const invalid = await request("POST", "/api/chat", {
    messages: messages.slice(0, 2),
  });
  assert.equal(invalid.status, 400);
  assert.deepEqual(conversations, [messages]);
});

test("流式回复逐段送达，并能继续发送下一轮对话", async (t) => {
  const firstReply = "已添加「学数学」。";
  const { chatUrl, conversations } = await startTestApp(t, firstReply);
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: RequestInfo | URL, options?: RequestInit) => {
    assert.equal(url, "/api/chat");
    return realFetch(chatUrl, options);
  });

  const user: ChatMessage = { role: "user", content: "添加学数学" };
  const received: string[] = [];
  const answer = await requestReply([user], (text) => received.push(text));
  assert.ok(received.length > 1);
  assert.ok(received[0].length < firstReply.length);
  assert.equal(received.at(-1), firstReply);
  assert.deepEqual(answer, { role: "assistant", content: firstReply });
  const followup: ChatMessage = { role: "user", content: "查看清单" };
  await requestReply([user, answer, followup]);
  assert.deepEqual(conversations[1], [user, answer, followup]);
});

test("流式回复中断时保留已收到的文本，且拒绝将其作为完整回复", async (t) => {
  const encoder = new TextEncoder();
  const first = encoder.encode(JSON.stringify({ type: "text", text: "学数学 📚" }) + "\n");
  const response = new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        // 连同 UTF-8 字符一起跨网络分片，验证解码能还原中文和 emoji。
        controller.enqueue(first.slice(0, 25));
        controller.enqueue(first.slice(25));
        controller.close();
      },
    }),
    { headers: { "Content-Type": chatStreamContentType } },
  );
  t.mock.method(globalThis, "fetch", async () => response);

  const received: string[] = [];
  await assert.rejects(
    requestReply([{ role: "user", content: "看看清单" }], (text) => received.push(text)),
    /回复在传输完成前断开/,
  );
  assert.deepEqual(received, ["学数学 📚"]);
});

test("等待模型的进度先抵达，随后返回步骤和流式正文", async (t) => {
  let releaseModel!: () => void;
  const modelGate = new Promise<void>((resolve) => {
    releaseModel = resolve;
  });
  let sawWaiting!: () => void;
  const waitingReceived = new Promise<void>((resolve) => {
    sawWaiting = resolve;
  });
  const { chatUrl } = await startTestApp(t, async (reportProgress) => {
    reportProgress?.({ text: "正在等待模型返回结果" });
    await modelGate;
    reportProgress?.({ text: "正在排列任务清单" });
    return "待办清单";
  });
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (_url: RequestInfo | URL, options?: RequestInit) =>
    realFetch(chatUrl, { ...options, signal: AbortSignal.timeout(3000) }),
  );

  const steps: string[] = [];
  const chunks: string[] = [];
  const answer = requestReply(
    [{ role: "user", content: "看看清单" }],
    (text) => chunks.push(text),
    (progress) => {
      steps.push(progress.text);
      if (progress.text === "正在等待模型返回结果") sawWaiting();
    },
  );
  try {
    await Promise.race([waitingReceived, answer.then(() => assert.fail("正文先于进度完成"))]);
    assert.deepEqual(steps, ["正在等待模型返回结果"]);
    assert.deepEqual(chunks, []);
  } finally {
    releaseModel();
  }
  assert.equal((await answer).content, "待办清单");
  assert.deepEqual(steps, ["正在等待模型返回结果", "正在排列任务清单", "正在输出结果"]);
  assert.equal(chunks.at(-1), "待办清单");
});

test("开始发送进度后发生错误时，仍能显示服务错误", async (t) => {
  const { chatUrl } = await startTestApp(t, async (reportProgress) => {
    reportProgress?.({ text: "正在等待模型返回结果" });
    throw new Error("offline test model failure");
  });
  t.mock.method(console, "error", () => {});
  const realFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (_url: RequestInfo | URL, options?: RequestInit) =>
    realFetch(chatUrl, options),
  );
  const steps: string[] = [];
  await assert.rejects(
    requestReply([{ role: "user", content: "看看清单" }], undefined, (item) =>
      steps.push(item.text),
    ),
    /服务暂时无法处理请求/,
  );
  assert.deepEqual(steps, ["正在等待模型返回结果"]);
});
