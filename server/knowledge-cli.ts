import { readFile } from "node:fs/promises";
import { extname, resolve } from "node:path";
import { openDatabase } from "./database.ts";
import { localEmbedding } from "./embedding.ts";
import { createKnowledgeBase } from "./knowledge.ts";

const [command, ...inputs] = process.argv.slice(2);
if (!inputs.length || (command !== "import" && command !== "search")) {
  console.error(
    '用法：npm run knowledge:import -- "笔记.md" 或 npm run knowledge:search -- "搜索问题"',
  );
  process.exitCode = 1;
} else {
  const database = openDatabase();
  try {
    const knowledge = createKnowledgeBase(database, localEmbedding);
    if (command === "import") {
      for (const input of inputs) {
        const filename = resolve(input);
        if (![".md", ".txt"].includes(extname(filename).toLowerCase())) {
          throw new Error("请导入 Markdown 或 TXT 文件。");
        }
        const { source, chunks, changed } = await knowledge.importDocument(
          filename,
          await readFile(filename, "utf8"),
        );
        console.log(
          source + " · " + chunks + " 个片段 · " + (changed ? "已建立索引" : "沿用已有索引"),
        );
      }
    } else {
      const hits = await knowledge.search(inputs.join(" "));
      if (hits.length) console.log(JSON.stringify(hits, null, 2));
      else console.log("知识库没有找到相关片段。");
    }
  } catch (error) {
    console.error(error);
    process.exitCode = 1;
  } finally {
    database.close();
  }
}
