import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { ChatProgress, TaskPriorityLevel, TaskWorkloadLevel } from "../shared/chat.ts";
import { requestReply } from "../src/chat-client.ts";
import { reply } from "./agent.ts";
import { createApp } from "./app.ts";
import { openDatabase } from "./database.ts";
import { createKnowledgeBase } from "./knowledge.ts";
import { createFollowUps } from "./followups.ts";
import { createSessionStore } from "./sessions.ts";
import { createSqliteTaskStore } from "./task-store.ts";

const now = new Date("2026-11-26T16:10:00Z");
const listInvitations =
  "需要我帮你制定任务计划和给出建议吗？\n或者排出今天的任务推荐优先级顺序吗？";
const editInvitation = "优先级由ai根据任务和完成历史判断，需要更改吗";

type ModelRequest = {
  thinking: { type: string };
  messages: { role: string; content: string }[];
  tools?: { function: { name: string } }[];
  tool_choice?: unknown;
  response_format?: unknown;
};

function textResult(content: string) {
  return { content };
}

function plan(...steps: string[]) {
  return textResult(JSON.stringify({ steps }));
}

function toolCall(name: string, args: unknown) {
  return { type: "function", function: { name, arguments: JSON.stringify(args) } };
}

function calls(...tool_calls: ReturnType<typeof toolCall>[]) {
  return { content: null, tool_calls };
}

function priorityRanks(...order: number[]) {
  return calls(toolCall("rank_tasks", { order }));
}

function priorityRatings(...levels: TaskPriorityLevel[]) {
  return calls(
    toolCall("rate_task_priorities", {
      ratings: levels.map((level, index) => ({ number: index + 1, level })),
    }),
  );
}

function workloadRatings(...levels: TaskWorkloadLevel[]) {
  return calls(
    toolCall("rate_task_workloads", {
      ratings: levels.map((level, index) => ({ number: index + 1, level })),
    }),
  );
}

type ModelAnswer = ReturnType<typeof textResult> | ReturnType<typeof calls>;
type Answer = ModelAnswer | ((request: ModelRequest) => ModelAnswer);

async function setup(t: TestContext, ...queued: Answer[]) {
  const dir = await mkdtemp(join(tmpdir(), "task-tools-"));
  const filename = join(dir, "test.sqlite");
  const legacyFilename = join(dir, "tasks.json");
  const database = openDatabase(filename);
  t.after(async () => {
    database.close();
    await rm(dir, { recursive: true, force: true });
  });
  const tasks = createSqliteTaskStore(database);
  const originalKey = process.env.DEEPSEEK_API_KEY;
  process.env.DEEPSEEK_API_KEY = "mock-key";
  t.after(() => {
    if (originalKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = originalKey;
  });

  const originalFetch = globalThis.fetch;
  const requests: ModelRequest[] = [];
  const progress: ChatProgress[] = [];
  t.mock.method(globalThis, "fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (!url.startsWith("https://api.deepseek.com/")) return originalFetch(input, init);
    const request = JSON.parse(String(init?.body)) as ModelRequest;
    requests.push(request);
    const answer = queued.shift();
    assert.ok(answer, "出现了额外的模型请求");
    return Response.json({
      choices: [{ message: typeof answer === "function" ? answer(request) : answer }],
    });
  });

  function ask(content: string) {
    return reply([{ role: "user", content }], tasks, now, (event) => progress.push(event));
  }

  return { ask, tasks, requests, progress, filename, legacyFilename, database };
}

test("save_task 创建任务时把模型的回访时间与话题绑定到同一任务", async (t) => {
  const scheduled = "2026-11-27T00:11:00+08:00";
  const { ask, tasks, database } = await setup(
    t,
    plan("添加模拟面试并在一分钟后回访"),
    (request) => {
      const input = JSON.parse(request.messages[1].content);
      assert.equal(input.dates.now, "2026-11-27T00:10:00.000+08:00");
      return calls(
        toolCall("save_task", {
          title: "模拟面试",
          time: "11/27",
          followUp: { at: scheduled, prompt: "询问面试感受" },
        }),
      );
    },
  );
  const service = createFollowUps(
    database,
    tasks,
    createSessionStore(database),
    undefined,
    () => now,
  );
  t.after(() => service.stop());
  assert.match(await ask("添加模拟面试并在一分钟后回访"), /已添加/u);
  const row = database
    .prepare("SELECT scheduled_at, prompt FROM task_followups WHERE task_id = ?")
    .get(tasks.list()[0].id);
  assert.equal(row?.scheduled_at, new Date(scheduled).toISOString());
  assert.equal(row?.prompt, "询问面试感受");
});

test("历史摘要作为独立参考数据传给拆步及工具选择模型", async (t) => {
  const summary = "用户之前将学习计划的代号设为蓝色雨燕。";
  const { tasks } = await setup(
    t,
    (request) => {
      const input = JSON.parse(request.messages[1].content);
      assert.equal(input.historySummary, summary);
      assert.equal(input.latestUserMessage, "计划的代号是什么？");
      assert.deepEqual(input.history, []);
      return plan("计划的代号是什么？");
    },
    (request) => {
      const input = JSON.parse(request.messages[1].content);
      assert.equal(input.historySummary, summary);
      assert.equal(input.originalRequest, "计划的代号是什么？");
      assert.deepEqual(input.history, []);
      return textResult("蓝色雨燕。");
    },
  );
  assert.equal(
    await reply(
      [{ role: "user", content: "计划的代号是什么？" }],
      tasks,
      now,
      undefined,
      undefined,
      undefined,
      { historySummary: summary },
    ),
    "蓝色雨燕。",
  );
});

test("模型拆分后逐步接收最新清单，子任务可挂载、完成并随列表返回", async (t) => {
  const { ask, tasks, requests, progress, filename } = await setup(
    t,
    plan(
      "创建下午学数学",
      "给下午学数学添加学几何",
      "给下午学数学添加学代数",
      "完成学几何",
      "列清单",
    ),
    calls(toolCall("save_task", { title: "下午学数学" })),
    (request) => {
      const input = JSON.parse(request.messages.at(-1)!.content);
      assert.equal(input.stepNumber, 2);
      assert.equal(input.dates.today, "11/27");
      assert.equal(input.dates.tomorrow, "11/28");
      assert.match(input.previousResults[0].result, /已添加/);
      return calls(toolCall("add_subtask", { parentId: input.tasks[0].id, title: "学几何" }));
    },
    (request) => {
      const input = JSON.parse(request.messages.at(-1)!.content);
      return calls(toolCall("add_subtask", { parentId: input.tasks[0].id, title: "学代数" }));
    },
    (request) => {
      const input = JSON.parse(request.messages.at(-1)!.content);
      return calls(toolCall("save_task", { id: input.tasks[0].subtasks[0].id, done: true }));
    },
    calls(toolCall("list_tasks", {})),
    priorityRatings("中"),
    (request) => {
      assert.deepEqual(request.tool_choice, {
        type: "function",
        function: { name: "rate_task_workloads" },
      });
      assert.deepEqual(JSON.parse(request.messages[1].content).rows, [
        {
          number: 1,
          title: "下午学数学",
          done: false,
          subtasks: [
            { title: "学几何", done: true },
            { title: "学代数", done: false },
          ],
        },
        { number: 2, title: "学几何", done: true, parentTitle: "下午学数学" },
        { number: 3, title: "学代数", done: false, parentTitle: "下午学数学" },
      ]);
      assert.match(request.messages[0].content, /省略它们的编号/u);
      return workloadRatings("大");
    },
  );
  const answer = await ask("今天下午学数学，加学几何和学代数，几何已经学完，看看清单");
  assert.deepEqual(requests[0].response_format, { type: "json_object" });
  assert.equal(requests[0].tools, undefined);
  assert.deepEqual(
    requests[1].tools?.map(({ function: tool }) => tool.name),
    ["save_task", "delete_task", "add_subtask", "list_tasks", "suggest_plan", "rank_tasks"],
  );
  assert.ok(requests.every(({ thinking }) => thinking.type === "disabled"));
  assert.match(
    answer,
    /待办（1 项）\t优先级\t工作量\n• 11\/27 下午学数学（1\/2 个子任务已完成）\t中\t大\n  ✓ 学几何\n  × 学代数\n\n已完成（0 项）/,
  );
  const reopened = openDatabase(filename);
  try {
    assert.deepEqual(createSqliteTaskStore(reopened).list(), tasks.list());
  } finally {
    reopened.close();
  }
  assert.equal(progress.filter((event) => event.mayWrite).length, 4);
  assert.ok(progress.some(({ text }) => text.includes("第 4 步") && text.includes("save_task")));
});

test("一个步骤可以删除多个模型选出的目标，保留其他时段和日期", async (t) => {
  const { ask, tasks, progress } = await setup(
    t,
    plan("删除今天下午的全部任务"),
    calls(toolCall("delete_task", { id: "math" }), toolCall("delete_task", { id: "history" })),
    calls(toolCall("list_tasks", { order: [1, 2] })),
  );
  tasks.replaceAll([
    {
      id: "math",
      title: "下午学数学",
      time: "11/27",
      done: false,
      subtasks: [{ id: "geometry", title: "学几何", done: true }],
    },
    { id: "history", title: "下午学历史", time: "11/27", done: true },
    { id: "morning", title: "上午读书", time: "11/27", done: false },
    { id: "tomorrow", title: "下午学英语", time: "11/28", done: false },
  ]);
  const answer = await ask("in the afternoon, delete my tasks in the afternoon");
  assert.match(answer, /已删除「下午学数学」。\n已删除「下午学历史」。/);
  assert.deepEqual(
    tasks.list().map(({ id }) => id),
    ["morning", "tomorrow"],
  );
  const deletes = progress.filter(({ text }) => text.includes("delete_task"));
  assert.match(deletes[0].text, /1\/2/);
  assert.match(deletes[1].text, /2\/2/);
  assert.equal(progress.filter((event) => event.mayWrite).length, 1);
});

test("按日期删除涵盖当天所有主任务及其子任务", async (t) => {
  const { ask, tasks, requests } = await setup(
    t,
    plan("清空 11/27 的任务"),
    calls(toolCall("delete_task", { all: true, time: "11/27" })),
  );
  tasks.replaceAll([
    {
      id: "a",
      title: "下午学数学",
      time: "11/27",
      done: false,
      subtasks: [{ id: "c", title: "学几何", done: true }],
    },
    { id: "b", title: "买牛奶", time: "11/27", done: true },
    { id: "d", title: "学英语", time: "11/28", done: false },
  ]);
  assert.match(await ask("11/27那天的事情全部取消"), /已删除 11\/27 的 2 项任务及其子任务/);
  assert.deepEqual(
    tasks.list().map(({ id }) => id),
    ["d"],
  );
  assert.equal(requests.length, 2);
});

test("模型错误选择整日删除时保留当天任务", async (t) => {
  const { ask, tasks } = await setup(
    t,
    plan("删除今天的全部任务"),
    calls(toolCall("delete_task", { all: true, time: "11/27" })),
  );
  tasks.create("下午学数学", "math", "11/27");
  assert.match(await ask("删掉今天下午的所有任务"), /有时段或保留范围/);
  assert.equal(tasks.list().length, 1);
});

test("无效的后续工具使同一步回滚，已经提交的前一步保留", async (t) => {
  const { ask, tasks } = await setup(
    t,
    plan("创建学数学", "删除几条任务", "查看清单"),
    calls(toolCall("save_task", { title: "学数学" })),
    calls(toolCall("delete_task", { id: "a" }), toolCall("delete_task", { id: "bad" })),
    calls(toolCall("list_tasks", { order: [1, 2] })),
  );
  tasks.create("学历史", "a", "11/27");
  const answer = await ask("先添加学数学，然后清掉指定任务，再看清单");
  assert.match(answer, /已添加「学数学」/);
  assert.match(answer, /找不到模型选中的任务/);
  assert.match(answer, /还有 1 步尚未执行/);
  assert.deepEqual(
    tasks.list().map(({ title }) => title),
    ["学历史", "学数学"],
  );
});

test("同日重名直接跳过，其他日期可以新建同名任务", async (t) => {
  const { ask, tasks } = await setup(
    t,
    plan("今天学数学", "明天学数学"),
    calls(toolCall("save_task", { title: "学数学" })),
    calls(toolCall("save_task", { title: "学数学", time: "11/28" })),
    calls(toolCall("list_tasks", { order: [1, 2] })),
  );
  tasks.create("学数学", "math", "11/27");
  const answer = await ask("今天和明天都加一个学数学");
  assert.match(answer, /11\/27 已有同名任务/);
  assert.match(answer, /已添加「学数学」（11\/28）/);
  assert.deepEqual(
    tasks.list().map(({ time }) => time),
    ["11/27", "11/28"],
  );
});

test("按北京当天过滤，列表用模型编号排序并分组，旧数据可读取", async (t) => {
  const { ask, tasks } = await setup(
    t,
    plan("列出今天到期的任务"),
    (request) => {
      const { dates } = JSON.parse(request.messages.at(-1)!.content);
      return calls(toolCall("list_tasks", { time: dates.today }));
    },
    (request) => {
      assert.deepEqual(request.tool_choice, { type: "function", function: { name: "list_tasks" } });
      const { rows } = JSON.parse(request.messages.at(-1)!.content);
      assert.deepEqual(rows, [
        { number: 1, title: "明天学英语", time: "11/28" },
        { number: 2, title: "晚上练字", time: "11/27" },
        { number: 3, title: "上午学数学", time: "11/27" },
        { number: 4, title: "整理材料", time: "11/27" },
        { number: 5, title: "旧任务", time: null },
      ]);
      return calls(toolCall("list_tasks", { order: [3, 2, 4, 1, 5] }));
    },
    (request) => {
      assert.deepEqual(request.tool_choice, {
        type: "function",
        function: { name: "rate_task_priorities" },
      });
      const input = JSON.parse(request.messages[1].content);
      assert.deepEqual(input.rows, [
        { number: 1, title: "上午学数学", time: "11/27" },
        { number: 2, title: "晚上练字", time: "11/27" },
        { number: 3, title: "明天学英语", time: "11/28" },
        { number: 4, title: "旧任务", time: null },
      ]);
      assert.equal(input.completionHistory[0].title, "整理材料");
      return calls(
        toolCall("rate_task_priorities", {
          ratings: [
            { number: 4, level: "低" },
            { number: 2, level: "低" },
            { number: 1, level: "高" },
            { number: 3, level: "中" },
          ],
        }),
      );
    },
    workloadRatings("小", "大"),
    plan("查看 11/29 的任务"),
    calls(toolCall("list_tasks", { time: "11/29" })),
    plan("查看已完成任务"),
    calls(toolCall("list_tasks", { done: true })),
    workloadRatings(),
  );
  const legacy = { id: "legacy", title: "旧任务", done: false, priority: 1 };
  tasks.replaceAll([
    { id: "future", title: "明天学英语", time: "11/28", done: false },
    { id: "calligraphy", title: "晚上练字", time: "11/27", done: false },
    { id: "math", title: "上午学数学", time: "11/27", done: false },
    { id: "files", title: "整理材料", time: "11/27", done: true },
    legacy,
  ]);
  const answer = await ask("今天有哪些任务到期？");
  assert.equal(
    answer,
    `待办（2 项）\t优先级\t工作量\n• 11/27 上午学数学\t高\t大\n• 11/27 晚上练字\t低\t小\n\n已完成（1 项）\n• 11/27 整理材料\n${listInvitations}`,
  );
  assert.deepEqual(
    tasks.list().map(({ id }) => id),
    ["math", "calligraphy", "files", "future", "legacy"],
  );
  assert.deepEqual(tasks.list().at(-1), legacy);
  assert.equal(
    await ask("查看 11/29 的任务"),
    `待办（0 项）\n\n已完成（0 项）\n${listInvitations}`,
  );
  assert.equal(
    await ask("看看已完成的任务"),
    `待办（0 项）\n\n已完成（1 项）\n• 11/27 整理材料\n${listInvitations}`,
  );
});

test("推荐优先级只排指定日期的待办，并按用户指定名次重新生成", async (t) => {
  const { ask, database, legacyFilename, tasks, progress } = await setup(
    t,
    plan("排今天的任务优先级"),
    calls(toolCall("rank_tasks", {})),
    (request) => {
      assert.deepEqual(request.tool_choice, { type: "function", function: { name: "rank_tasks" } });
      const { time, rows, completionHistory } = JSON.parse(request.messages[1].content);
      assert.equal(time, "11/27");
      assert.deepEqual(rows, [
        { number: 1, title: "读书" },
        { number: 2, title: "学数学" },
      ]);
      assert.equal(completionHistory[0].title, "复习历史");
      return priorityRanks(2, 1);
    },
    plan("排 11/28 的任务优先级"),
    calls(toolCall("rank_tasks", { time: "11/28" })),
    (request) => {
      const { time, rows } = JSON.parse(request.messages[1].content);
      assert.equal(time, "11/28");
      assert.deepEqual(rows, [
        { number: 1, title: "练琴" },
        { number: 2, title: "学英语" },
      ]);
      return priorityRanks(2, 1);
    },
    plan("把刚才榜单里的练琴调到第 1"),
    calls(toolCall("rank_tasks", { id: "piano", rank: 1 })),
    (request) => {
      const { time, previousRanking, change } = JSON.parse(request.messages[1].content);
      assert.equal(time, "11/28");
      assert.deepEqual(previousRanking, [
        { rank: 1, title: "学英语" },
        { rank: 2, title: "练琴" },
      ]);
      assert.deepEqual(change, { number: 1, rank: 1 });
      return priorityRanks(2, 1);
    },
    (request) => {
      assert.match(request.messages[0].content, /核对指定名次/u);
      return priorityRanks(1, 2);
    },
    plan("排 11/29 的任务优先级"),
    calls(toolCall("rank_tasks", { time: "11/29" })),
  );
  await writeFile(
    legacyFilename,
    JSON.stringify([
      { id: "read", title: "读书", time: "11/27", done: false },
      { id: "piano", title: "练琴", time: "11/28", done: false },
      { id: "history", title: "复习历史", time: "11/27", done: true },
      {
        id: "math",
        title: "学数学",
        time: "11/27",
        done: false,
        subtasks: [{ id: "algebra", title: "练代数", done: false }],
      },
      { id: "english", title: "学英语", time: "11/28", done: false },
    ]),
  );
  createSqliteTaskStore(database, legacyFilename);
  const before = tasks.list();
  assert.equal(
    await ask("排今天的任务优先级"),
    `11/27 任务推荐优先级顺序\n1\t学数学\n2\t读书\n${editInvitation}`,
  );
  const tomorrow = await ask("排 11/28 的任务优先级");
  assert.equal(tomorrow, `11/28 任务推荐优先级顺序\n1\t学英语\n2\t练琴\n${editInvitation}`);
  const updated = await reply(
    [
      { role: "user", content: "排 11/28 的任务优先级" },
      { role: "assistant", content: tomorrow },
      { role: "user", content: "把练琴调到第 1 名" },
    ],
    tasks,
    now,
    (event) => progress.push(event),
  );
  assert.equal(updated, `11/28 任务推荐优先级顺序\n1\t练琴\n2\t学英语\n${editInvitation}`);
  assert.equal(await ask("排 11/29 的任务优先级"), "11/29 没有待办主任务可以推荐优先级。");
  assert.deepEqual(tasks.list(), before);
  assert.ok(progress.every((event) => !event.mayWrite));
});

test("接受计划邀请后，建议工具读取完整清单和持久化的历史完成记录", async (t) => {
  const invitation = "需要我帮你制定任务计划和给出建议吗？";
  const advice = "今天先做英语题，再用代数错题巩固数学。";
  const today = { id: "today", title: "刷英语题", done: false, time: "11/27" };
  const future = { id: "future", title: "物理复盘", done: false, time: "11/28" };
  const { tasks, requests, progress, filename, legacyFilename, database } = await setup(
    t,
    plan("根据清单和完成记录制定学习计划"),
    (request) => {
      const { history, originalRequest } = JSON.parse(request.messages[1].content);
      assert.equal(history.at(-1).content, invitation);
      assert.equal(originalRequest, "好");
      return calls(toolCall("suggest_plan", {}));
    },
    (request) => {
      assert.equal(request.tools, undefined);
      const input = JSON.parse(request.messages[1].content);
      assert.deepEqual(input.tasks, [today, future]);
      assert.deepEqual(input.completionHistory[0], {
        id: "legacy",
        title: "背单词",
        time: "11/24",
      });
      assert.deepEqual(
        input.completionHistory.slice(1).map(({ id }: { id: string }) => id),
        ["math", "algebra"],
      );
      assert.equal(input.completionHistory[2].parentTitle, "复习数学");
      assert.match(input.completionHistory[2].completedOn, /^\d{4}-\d{2}-\d{2}$/u);
      return textResult(advice);
    },
  );
  const algebra = { id: "algebra", title: "练代数", done: false };
  await writeFile(
    legacyFilename,
    JSON.stringify([
      { id: "legacy", title: "背单词", time: "11/24", done: true },
      { id: "math", title: "复习数学", time: "11/26", done: false, subtasks: [algebra] },
      today,
      future,
    ]),
  );
  createSqliteTaskStore(database, legacyFilename);
  tasks.update("math", { done: true, subtasks: [{ ...algebra, done: true }] });
  tasks.update("math", { done: false });
  tasks.remove("math");
  tasks.remove("legacy");
  const reopenedDatabase = openDatabase(filename);
  try {
    const reopenedStore = createSqliteTaskStore(reopenedDatabase);
    const answer = await reply(
      [
        { role: "user", content: "看看今天的清单" },
        { role: "assistant", content: invitation },
        { role: "user", content: "好" },
      ],
      reopenedStore,
      now,
      (event) => progress.push(event),
    );
    assert.equal(answer, advice);
    assert.equal(requests.length, 3);
    assert.deepEqual(reopenedStore.list(), [today, future]);
    assert.ok(progress.every((event) => !event.mayWrite));
  } finally {
    reopenedDatabase.close();
  }
});

test("无效排序回退，已提交的任务保留", async (t) => {
  const { ask, tasks } = await setup(
    t,
    plan("添加下午学习"),
    calls(toolCall("save_task", { title: "下午学习" })),
    calls(toolCall("list_tasks", { order: [1, 1] })),
    plan("查看清单"),
    calls(toolCall("list_tasks", {})),
    calls(toolCall("list_tasks", { order: [2, 1] })),
    calls(
      toolCall("rate_task_priorities", {
        ratings: [
          { number: 1, level: "低" },
          { number: 1, level: "中" },
        ],
      }),
    ),
    workloadRatings("小", "大"),
  );
  tasks.create("晚上跑步", "run", "11/27");
  assert.match(await ask("加个下午学习"), /已添加.+\n本次未能更新清单排序，已按当前顺序显示。$/u);
  assert.deepEqual(
    tasks.list().map(({ title }) => title),
    ["晚上跑步", "下午学习"],
  );
  const answer = await ask("查看清单");
  assert.match(answer, /下午学习\t\t大\n• 11\/27 晚上跑步\t\t小/u);
  assert.doesNotMatch(answer, /未能更新清单排序|未能取得任务工作量/u);
  assert.match(answer, /本次未能取得任务优先级评级/u);
  assert.ok(answer.endsWith(listInvitations));
  assert.deepEqual(
    tasks.list().map(({ title }) => title),
    ["下午学习", "晚上跑步"],
  );
});

test("完成状态和子任务可复用排序，主任务标题或日期变更时重新排序", async (t) => {
  const { ask, tasks, requests } = await setup(
    t,
    plan("查看清单"),
    calls(toolCall("list_tasks", {})),
    calls(toolCall("list_tasks", { order: [2, 1] })),
    priorityRatings("高", "低"),
    workloadRatings("小", "中"),
    plan("完成晚上跑步"),
    calls(toolCall("save_task", { id: "run", done: true })),
    plan("给上午学数学加上学几何"),
    calls(toolCall("add_subtask", { parentId: "math", title: "学几何" })),
    plan("查看清单"),
    calls(toolCall("list_tasks", {})),
    calls(toolCall("list_tasks", { order: [2, 1] })),
    priorityRatings("高"),
    workloadRatings("中"),
    plan("查看清单"),
    calls(toolCall("list_tasks", {})),
    calls(toolCall("list_tasks", { order: [2, 1] })),
    priorityRatings("高"),
    calls(toolCall("rate_task_workloads", { ratings: [{ number: 2, level: "中" }] })),
  );
  tasks.create("晚上跑步", "run", "11/27");
  tasks.create("上午学数学", "math", "11/27");
  const orders = () =>
    requests.filter(({ tools }) => tools?.length === 1 && tools[0].function.name === "list_tasks");

  await ask("查看清单");
  assert.deepEqual(
    tasks.list().map(({ id }) => id),
    ["math", "run"],
  );
  assert.match(await ask("晚上跑步完成了"), /标记为完成/);
  assert.match(await ask("给上午学数学加个学几何"), /添加子任务/);
  assert.equal(orders().length, 1);

  assert.ok(tasks.update("run", { title: "凌晨跑步" }));
  assert.match(await ask("查看清单"), /凌晨跑步/);
  assert.deepEqual(
    tasks.list().map(({ id }) => id),
    ["run", "math"],
  );
  assert.equal(orders().length, 2);

  assert.ok(tasks.update("run", { time: "11/28" }));
  assert.match(await ask("查看清单"), /11\/28 凌晨跑步/);
  assert.deepEqual(
    tasks.list().map(({ id }) => id),
    ["math", "run"],
  );
  assert.equal(orders().length, 3);
});

test("等待工具时并发改名会拒绝旧目标，等待排序时保留最新状态", async (t) => {
  const { ask, tasks } = await setup(
    t,
    plan("删除上午的读书"),
    () => {
      tasks.update("reading", { title: "上午写作" });
      return calls(toolCall("delete_task", { id: "reading" }));
    },
    plan("列清单"),
    calls(toolCall("list_tasks", {})),
    () => {
      tasks.update("reading", { done: true });
      return calls(toolCall("list_tasks", { order: [2, 1] }));
    },
    priorityRatings("低"),
    workloadRatings("小", "中"),
  );
  tasks.create("晚上跑步", "run", "11/27");
  tasks.create("上午读书", "reading", "11/27");
  assert.match(await ask("把上午的读书删掉"), /发生变化/);
  await ask("看看清单");
  assert.deepEqual(
    tasks.list().map(({ title, done }) => [title, done]),
    [
      ["上午写作", true],
      ["晚上跑步", false],
    ],
  );
});

test("歧义时提问，空拆分无法写入", async (t) => {
  const { ask, tasks } = await setup(
    t,
    plan("完成学数学"),
    textResult("你指的是上午学数学，还是下午学数学？"),
    plan(),
    plan(),
  );
  tasks.create("上午学数学", "am", "11/27");
  tasks.create("下午学数学", "pm", "11/27");
  assert.match(await ask("数学学完了"), /你指的是/);
  await assert.rejects(ask("然后看看清单"), /没有返回可执行的步骤/);
  assert.ok(tasks.list().every(({ done }) => !done));
});

test("新智能体通过正式聊天接口逐段返回结果并记录实际工具调用", async (t) => {
  const { tasks, requests } = await setup(
    t,
    plan("添加上午学数学", "添加晚上练字", "查看清单"),
    calls(toolCall("save_task", { title: "上午学数学" })),
    calls(toolCall("save_task", { title: "晚上练字" })),
    calls(toolCall("list_tasks", {})),
    calls(toolCall("list_tasks", { order: [1, 2] })),
    priorityRatings("中", "高"),
    workloadRatings("大", "小"),
    textResult("   "),
    plan("查看任务清单"),
    calls(toolCall("list_tasks", {})),
    priorityRatings("低", "高"),
    workloadRatings("大", "中"),
  );
  const app = createApp({
    tasks,
    reply: (messages, report) => reply(messages, tasks, now, report),
  });
  const server = app.listen(0, "127.0.0.1");
  t.after(() => server[Symbol.asyncDispose]());
  await once(server, "listening");
  const { port } = server.address() as AddressInfo;
  const simulatedFetch = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: RequestInfo | URL, init?: RequestInit) =>
    simulatedFetch(url === "/api/chat" ? `http://127.0.0.1:${port}/api/chat` : url, init),
  );

  const chunks: string[] = [];
  const progress: ChatProgress[] = [];
  const response = await requestReply(
    [{ role: "user", content: "上午学数学晚上练字，帮我都记上然后看一下" }],
    (text) => chunks.push(text),
    (event) => progress.push(event),
  );
  assert.ok(chunks.length > 1);
  assert.equal(chunks.at(-1), response.content);
  assert.match(
    response.content,
    /待办（2 项）\t优先级\t工作量\n• 11\/27 上午学数学\t中\t大\n• 11\/27 晚上练字\t高\t小/u,
  );
  assert.ok(response.content.endsWith(listInvitations));
  assert.ok(progress.some(({ text }) => text.includes("第 1 步") && text.includes("save_task")));
  assert.ok(progress.some(({ text }) => text.includes("第 2 步") && text.includes("save_task")));
  assert.ok(progress.some(({ text }) => text === "正在排列任务清单（list_tasks）"));
  assert.equal(progress.at(-1)?.text, "正在输出结果");

  // 模拟上一条刚结束就发下一条，且服务以空格返回第二轮的第一次拆分。
  const user = { role: "user", content: "上午学数学晚上练字，帮我都记上然后看一下" } as const;
  const followup = { role: "user", content: "查看任务清单" } as const;
  const nextProgress: ChatProgress[] = [];
  const nextResponse = await requestReply([user, response, followup], undefined, (event) =>
    nextProgress.push(event),
  );

  const [initialPlan, retryPlan, choice] = requests.slice(7);
  assert.equal(requests.length, 12);
  for (const request of [initialPlan, retryPlan]) {
    assert.deepEqual(
      request.messages.map(({ role }) => role),
      ["system", "user"],
    );
    assert.deepEqual(JSON.parse(request.messages[1].content), {
      latestUserMessage: followup.content,
      history: [user, { role: response.role, content: response.content }],
    });
    assert.deepEqual(request.response_format, { type: "json_object" });
  }
  assert.notEqual(initialPlan.messages[0].content, retryPlan.messages[0].content);
  assert.equal(choice.tool_choice, "auto");
  assert.ok(nextProgress.some(({ text }) => text.includes("读取任务清单")));
  assert.ok(nextProgress.every(({ text }) => !text.includes("正在排列任务清单")));
  assert.ok(nextProgress.some(({ text }) => text.includes("正在重试拆分指令")));
  assert.equal(
    nextResponse.content,
    `待办（2 项）\t优先级\t工作量\n• 11/27 上午学数学\t低\t大\n• 11/27 晚上练字\t高\t中\n\n已完成（0 项）\n${listInvitations}`,
  );
  assert.equal(tasks.list().length, 2);
});

test("制定计划时检索现有笔记，把命中片段交给模型并展示出处", async (t) => {
  const { tasks, database, progress } = await setup(
    t,
    plan("参考面试复盘，给出项目介绍练习建议"),
    calls(toolCall("suggest_plan", { query: "面试 项目介绍控制时长" })),
    (request) => {
      const { tasks, referenceNotes } = JSON.parse(request.messages[1].content);
      assert.equal(tasks[0].title, "准备技术面试");
      assert.deepEqual(referenceNotes, [
        {
          number: 1,
          source: "面试复盘.md",
          heading: "项目介绍",
          excerpt: "开场太长。练习时把介绍控制在 90 秒。",
        },
      ]);
      return textResult("先录一次 90 秒的项目介绍，再回看并删减铺垫 [1]。");
    },
  );
  const knowledge = createKnowledgeBase(database, {
    id: "test-embedding",
    async embed(texts, purpose) {
      if (purpose === "query") assert.deepEqual(texts, ["面试 项目介绍控制时长"]);
      return texts.map((text) =>
        text.includes("面试") || text.includes("项目介绍") ? [1, 0] : [0, 1],
      );
    },
  });
  await knowledge.importDocument("面试复盘.md", "# 项目介绍\n开场太长。练习时把介绍控制在 90 秒。");
  await knowledge.importDocument("食谱.md", "# 烘焙\n蛋糕需要黄油和面粉。");
  tasks.create("准备技术面试");
  const answer = await reply(
    [{ role: "user", content: "根据面试复盘给个练习计划" }],
    tasks,
    now,
    (event) => progress.push(event),
    knowledge.search,
  );

  assert.match(answer, /90 秒.+\[1\]/u);
  assert.match(answer, /检索到的资料\n\[1\] 面试复盘.md · 项目介绍（第 2–2 行）/u);
  assert.doesNotMatch(answer, /食谱/u);
  assert.ok(progress.some(({ text }) => text.includes("检索本地知识库")));
});
