import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { openDatabase } from "./database.ts";
import { createSqliteTaskStore } from "./task-store.ts";

test("旧 JSON 的任务、扩展字段和完成记录只迁移一次", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "todo-sqlite-"));
  t.after(() => rm(folder, { recursive: true, force: true }));
  const filename = join(folder, "todo.sqlite");
  const legacyFilename = join(folder, "tasks.json");
  const first = {
    id: "main",
    title: "准备面试",
    time: "11/27",
    done: true,
    subtasks: [{ id: "child", title: "准备自我介绍", done: true }],
    custom: "keep",
  };
  const second = { id: "unordered", title: "旧任务", done: false };
  const history = { id: "older", title: "做过模拟面试", completedOn: "2026-11-26" };
  const backup = JSON.stringify({ tasks: [first, second], completionHistory: [history] });
  await writeFile(legacyFilename, backup);
  const database = openDatabase(filename);
  try {
    const store = createSqliteTaskStore(database, legacyFilename);
    assert.deepEqual(store.list(), [first, second]);
    assert.deepEqual(store.completionHistory(), [history]);
    store.replaceAll([]);
  } finally {
    database.close();
  }
  const reopened = openDatabase(filename);
  try {
    const store = createSqliteTaskStore(reopened, legacyFilename);
    assert.deepEqual(store.list(), []);
    assert.deepEqual(store.completionHistory(), [history]);
    assert.equal(await readFile(legacyFilename, "utf8"), backup);
  } finally {
    reopened.close();
  }
});
