import { join } from "node:path";
import { reply } from "./agent.ts";
import { createApp } from "./app.ts";
import { createContextManager } from "./context.ts";
import { openDatabase } from "./database.ts";
import { localEmbedding } from "./embedding.ts";
import { createFollowUps } from "./followups.ts";
import { createKnowledgeBase } from "./knowledge.ts";
import { createPersonalAssistant } from "./personal.ts";
import { createSessionStore } from "./sessions.ts";
import { createSqliteTaskStore } from "./task-store.ts";

const database = openDatabase();
const tasks = createSqliteTaskStore(database, join("data", "tasks.json"));
const knowledge = createKnowledgeBase(database, localEmbedding);
const personal = createPersonalAssistant(
  database,
  tasks,
  knowledge.search,
  undefined,
  localEmbedding,
);
const sessions = createSessionStore(database);
const followUps = createFollowUps(database, tasks, sessions);
const app = createApp({
  tasks,
  sessions,
  followUpRouter: followUps.router,
  contextManager: createContextManager(database),
  personalRouter: personal.router,
  reply: (messages, reportProgress, context) =>
    personal.runChat(messages, reportProgress, (chat, progress, search, preferences) =>
      reply(chat, tasks, undefined, progress, search, preferences, context),
    ),
});
const port = Number(process.env.PORT || 3000);
app.listen(port, "127.0.0.1", () => {
  followUps.start();
  console.log("小明智能体已启动：http://127.0.0.1:" + port);
});
