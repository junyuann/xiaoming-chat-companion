import assert from "node:assert/strict";
import { test } from "node:test";
import { openDatabase } from "./database.ts";
import { createKnowledgeBase } from "./knowledge.ts";

test("检索返回相关片段及行号，更新成功后才替换索引", async (t) => {
  const database = openDatabase(":memory:");
  t.after(() => database.close());
  let calls = 0;
  let rejectEmbedding = false;
  const knowledge = createKnowledgeBase(database, {
    id: "test-model",
    async embed(texts) {
      calls++;
      if (rejectEmbedding) throw new Error("模型不可用");
      return texts.map((text) =>
        text.includes("面试") ? [1, 0, 0] : text.includes("食谱") ? [0, 1, 0] : [0, 0, 1],
      );
    },
  });
  assert.deepEqual(await knowledge.search("面试"), []);
  assert.equal(calls, 0);
  const file = "notes.md";
  const original = "# 面试复盘\n\n开场控制在 90 秒。";
  assert.deepEqual(await knowledge.importDocument(file, original), {
    source: file,
    chunks: 1,
    changed: true,
  });
  assert.equal((await knowledge.importDocument(file, original)).changed, false);
  assert.equal(calls, 1);
  await knowledge.importDocument("food.md", "# 食谱\n\n加入黄油。");
  assert.deepEqual(await knowledge.search("面试介绍"), [
    {
      source: file,
      heading: "面试复盘",
      text: "开场控制在 90 秒。",
      startLine: 3,
      endLine: 3,
      score: 1,
    },
  ]);
  assert.deepEqual(await knowledge.search("天气"), []);

  rejectEmbedding = true;
  const updated = "# 面试复盘\n\n开场调整到 60 秒。";
  await assert.rejects(knowledge.importDocument(file, updated), /模型不可用/u);
  rejectEmbedding = false;
  assert.equal((await knowledge.search("面试介绍"))[0].text, "开场控制在 90 秒。");

  assert.equal((await knowledge.importDocument(file, updated)).changed, true);
  const hits = await knowledge.search("面试介绍");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].text, "开场调整到 60 秒。");
});
