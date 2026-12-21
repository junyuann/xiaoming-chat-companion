import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { Router } from "express";
import type { ChatMessage } from "../shared/chat.ts";
import {
  sessionTitleSchema,
  type SessionChatRequest,
  type SessionDetail,
  type SessionMessage,
  type SessionSummary,
} from "../shared/session.ts";
import { transaction } from "./database.ts";

const sessionColumns =
  "id, COALESCE(title, '新对话') AS title, created_at AS createdAt, updated_at AS updatedAt";
const messageColumns =
  "id, turn_id AS turnId, role, content, status, created_at AS createdAt, progress";
type MessageRow = Omit<SessionMessage, "progress"> & { progress: string };
type StartedTurn =
  | { kind: "started"; messages: ChatMessage[] }
  | { kind: "replay"; message: SessionMessage }
  | { kind: "missing" | "busy" | "conflict" | "failed" };

function readMessage({ progress, ...message }: MessageRow): SessionMessage {
  return { ...message, progress: JSON.parse(progress) as string[] };
}

export function createSessionStore(database: DatabaseSync) {
  database.exec(`
    CREATE TABLE IF NOT EXISTS chat_sessions (
      id TEXT PRIMARY KEY,
      title TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS chat_messages (
      id INTEGER PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES chat_sessions(id) ON DELETE CASCADE,
      turn_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('pending', 'completed', 'failed')),
      created_at TEXT NOT NULL,
      progress TEXT NOT NULL DEFAULT '[]',
      UNIQUE (session_id, turn_id, role)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS chat_messages_session ON chat_messages(session_id, id);
    CREATE UNIQUE INDEX IF NOT EXISTS chat_messages_pending ON chat_messages(session_id)
      WHERE role = 'user' AND status = 'pending';
    -- 服务中断时仍保留已经收到的用户消息，避免自动重放可能执行过的工具。
    UPDATE chat_messages SET status = 'failed' WHERE status = 'pending';
  `);

  const listSessions = database.prepare(
    `SELECT ${sessionColumns} FROM chat_sessions ORDER BY updated_at DESC, rowid DESC`,
  );
  const findSession = database.prepare(`SELECT ${sessionColumns} FROM chat_sessions WHERE id = ?`);
  const createSession = database.prepare(
    `INSERT INTO chat_sessions (id, title, created_at, updated_at) VALUES (?, ?, ?, ?) RETURNING ${sessionColumns}`,
  );
  const renameSession = database.prepare(
    `UPDATE chat_sessions SET title = ? WHERE id = ? RETURNING ${sessionColumns}`,
  );
  const removeSession = database.prepare("DELETE FROM chat_sessions WHERE id = ?");
  const touchSession = database.prepare(
    "UPDATE chat_sessions SET updated_at = ?, title = COALESCE(title, ?) WHERE id = ?",
  );
  const listMessages = database.prepare(
    `SELECT ${messageColumns} FROM chat_messages WHERE session_id = ? ORDER BY id`,
  );
  const history = database.prepare(
    "SELECT role, content FROM chat_messages WHERE session_id = ? AND status = 'completed' ORDER BY id",
  );
  const findMessage = database.prepare(
    `SELECT ${messageColumns} FROM chat_messages WHERE session_id = ? AND turn_id = ? AND role = ?`,
  );
  const pending = database.prepare(
    "SELECT 1 FROM chat_messages WHERE session_id = ? AND status = 'pending'",
  );
  const insertUser = database.prepare(
    "INSERT INTO chat_messages (session_id, turn_id, role, content, status, created_at) VALUES (?, ?, 'user', ?, 'pending', ?)",
  );
  const insertAssistant = database.prepare(
    "INSERT INTO chat_messages (session_id, turn_id, role, content, status, created_at, progress) VALUES (?, ?, 'assistant', ?, 'completed', ?, ?)",
  );
  const finishUser = database.prepare(
    "UPDATE chat_messages SET status = ?, progress = ? WHERE session_id = ? AND turn_id = ? AND role = 'user' AND status = 'pending'",
  );

  function get(id: string): SessionDetail | undefined {
    const session = findSession.get(id) as SessionSummary | undefined;
    if (!session) return;
    return { ...session, messages: (listMessages.all(id) as MessageRow[]).map(readMessage) };
  }

  return {
    list: () => listSessions.all() as SessionSummary[],
    get,
    create() {
      const now = new Date().toISOString();
      return createSession.get(randomUUID(), null, now, now) as SessionSummary;
    },
    createWithAssistant(id: string, title: string, content: string) {
      return transaction(database, () => {
        const existing = findSession.get(id) as SessionSummary | undefined;
        if (existing) return existing;
        const now = new Date().toISOString();
        const session = createSession.get(id, title, now, now) as SessionSummary;
        insertAssistant.run(id, randomUUID(), content, now, "[]");
        return session;
      });
    },
    rename(id: string, title: string) {
      return renameSession.get(title, id) as SessionSummary | undefined;
    },
    remove(id: string) {
      return transaction(database, () => {
        if (pending.get(id)) return "busy";
        return removeSession.run(id).changes ? "removed" : "missing";
      });
    },
    begin({ sessionId, turnId, content }: SessionChatRequest): StartedTurn {
      return transaction(database, () => {
        if (!findSession.get(sessionId)) return { kind: "missing" };
        const previous = findMessage.get(sessionId, turnId, "user") as MessageRow | undefined;
        if (previous) {
          if (previous.content !== content) return { kind: "conflict" };
          if (previous.status === "pending") return { kind: "busy" };
          if (previous.status === "failed") return { kind: "failed" };
          const assistant = findMessage.get(sessionId, turnId, "assistant") as MessageRow;
          return { kind: "replay", message: readMessage(assistant) };
        }
        if (pending.get(sessionId)) return { kind: "busy" };
        const messages = (history.all(sessionId) as ChatMessage[]).map(({ role, content }) => ({
          role,
          content,
        }));
        const now = new Date().toISOString();
        insertUser.run(sessionId, turnId, content, now);
        const title = Array.from(content.replace(/\s+/gu, " ")).slice(0, 32).join("");
        touchSession.run(now, title, sessionId);
        return { kind: "started", messages: [...messages, { role: "user", content }] };
      });
    },
    complete(sessionId: string, turnId: string, content: string, progress: string[]) {
      transaction(database, () => {
        if (!finishUser.run("completed", "[]", sessionId, turnId).changes)
          throw new Error("找不到正在执行的会话消息。");
        const now = new Date().toISOString();
        insertAssistant.run(sessionId, turnId, content, now, JSON.stringify(progress));
        touchSession.run(now, null, sessionId);
      });
    },
    fail(sessionId: string, turnId: string, progress: string[]) {
      finishUser.run("failed", JSON.stringify(progress), sessionId, turnId);
    },
  };
}

export type SessionStore = ReturnType<typeof createSessionStore>;

export function sessionRouter(store: SessionStore) {
  const router = Router();
  router.get("/", (_req, res) => res.json(store.list()));
  router.post("/", (_req, res) => res.status(201).json(store.create()));
  router.get("/:id", (req, res) => {
    const session = store.get(req.params.id);
    if (!session) return res.status(404).json({ error: "会话已不存在。" });
    res.json(session);
  });
  router.patch("/:id", (req, res) => {
    const input = sessionTitleSchema.safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: "请输入 1 到 80 字的会话标题。" });
    const session = store.rename(req.params.id, input.data.title);
    if (!session) return res.status(404).json({ error: "会话已不存在。" });
    res.json(session);
  });
  router.delete("/:id", (req, res) => {
    const result = store.remove(req.params.id);
    if (result === "busy")
      return res.status(409).json({ error: "该会话仍在处理消息，请稍后删除。" });
    if (result === "missing") return res.status(404).json({ error: "会话已不存在。" });
    res.status(204).end();
  });
  return router;
}
