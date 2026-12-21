import { randomUUID } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { TaskFollowUpPlan } from "../shared/followup.ts";
import { monthDaySchema, requestDates } from "../shared/task-date.ts";
import { transaction } from "./database.ts";

const storedSubtask = z.looseObject({
  id: z.string(),
  title: z.string(),
  done: z.boolean(),
});
const storedTask = storedSubtask.extend({
  subtasks: z.array(storedSubtask).optional(),
  time: monthDaySchema.optional(),
});
const taskList = z.array(storedTask);
const completionRecord = z.object({
  id: z.string(),
  title: z.string(),
  parentTitle: z.string().optional(),
  time: monthDaySchema.optional(),
  completedOn: z.iso.date().optional(),
});
const legacyState = z.object({ tasks: taskList, completionHistory: z.array(completionRecord) });
export type Task = z.infer<typeof storedTask>;
type CompletionRecord = z.infer<typeof completionRecord>;
type TaskChanges = Partial<Pick<Task, "title" | "done" | "time" | "subtasks">>;
type TaskChangeListener = (previous: Task[], current: Task[], plans: TaskFollowUpPlan[]) => void;

type TaskRow = {
  id: string;
  title: string;
  done: number;
  time: string | null;
  subtasks: string | null;
  extra: string;
};

type CompletionRow = {
  id: string;
  title: string;
  time: string | null;
  parent_title: string | null;
  completed_on: string | null;
};

export interface TaskStore {
  list(): Task[];
  completionHistory(): CompletionRecord[];
  replaceAll(tasks: Task[], plans?: TaskFollowUpPlan[]): void;
  create(title: string, id?: string, time?: string): Task;
  update(id: string, changes: TaskChanges): Task | undefined;
  remove(id: string): boolean;
  onChange(listener: TaskChangeListener): () => void;
}

function completedTasks(tasks: Task[]): CompletionRecord[] {
  return tasks.flatMap(({ id, title, time, done, subtasks }) => [
    ...(done ? [{ id, title, time }] : []),
    ...(subtasks ?? [])
      .filter((subtask) => subtask.done)
      .map((subtask) => ({ id: subtask.id, title: subtask.title, parentTitle: title, time })),
  ]);
}

function readLegacy(filename: string) {
  const raw: unknown = JSON.parse(readFileSync(filename, "utf8"));
  if (!Array.isArray(raw)) return legacyState.parse(raw);

  const tasks = taskList.parse(raw);
  return { tasks, completionHistory: completedTasks(tasks) };
}

export function createSqliteTaskStore(database: DatabaseSync, legacyFilename?: string): TaskStore {
  database.exec(`
    CREATE TABLE IF NOT EXISTS tasks (
      id TEXT PRIMARY KEY,
      position INTEGER NOT NULL,
      title TEXT NOT NULL,
      done INTEGER NOT NULL CHECK (done IN (0, 1)),
      time TEXT,
      subtasks TEXT CHECK (subtasks IS NULL OR json_valid(subtasks)),
      extra TEXT NOT NULL CHECK (json_valid(extra))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS completion_history (
      seq INTEGER PRIMARY KEY,
      id TEXT NOT NULL,
      title TEXT NOT NULL,
      time TEXT,
      parent_title TEXT,
      completed_on TEXT
    ) STRICT;
    CREATE TABLE IF NOT EXISTS task_store_migrations (name TEXT PRIMARY KEY) STRICT;
  `);

  const selectTasks = database.prepare(
    "SELECT id, title, done, time, subtasks, extra FROM tasks ORDER BY position",
  );
  const selectHistory = database.prepare(
    "SELECT id, title, time, parent_title, completed_on FROM completion_history ORDER BY seq",
  );
  const saveTask = database.prepare(`
    INSERT INTO tasks (id, position, title, done, time, subtasks, extra)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET position = excluded.position, title = excluded.title,
      done = excluded.done, time = excluded.time, subtasks = excluded.subtasks, extra = excluded.extra
  `);
  const removeTask = database.prepare("DELETE FROM tasks WHERE id = ?");
  const addCompletion = database.prepare(`
    INSERT INTO completion_history (id, title, time, parent_title, completed_on)
    VALUES (?, ?, ?, ?, ?)
  `);
  const listeners = new Set<TaskChangeListener>();

  function list() {
    return (selectTasks.all() as TaskRow[]).map(
      ({ id, title, done, time, subtasks, extra }): Task => ({
        ...JSON.parse(extra),
        id,
        title,
        done: done === 1,
        ...(time === null ? {} : { time }),
        ...(subtasks === null ? {} : { subtasks: JSON.parse(subtasks) }),
      }),
    );
  }

  function saveRows(previous: Task[], tasks: Task[]) {
    const ids = tasks.flatMap(({ id, subtasks }) => [
      id,
      ...(subtasks ?? []).map((item) => item.id),
    ]);
    if (new Set(ids).size !== ids.length) throw new Error("清单内存在重复的任务 ID。");

    const nextIds = new Set(tasks.map(({ id }) => id));
    const previousById = new Map(previous.map((task, position) => [task.id, { task, position }]));
    for (const { id } of previous) {
      if (!nextIds.has(id)) removeTask.run(id);
    }
    tasks.forEach((task, position) => {
      const old = previousById.get(task.id);
      if (old?.position === position && JSON.stringify(old.task) === JSON.stringify(task)) return;
      const { id, title, done, time, subtasks, ...extra } = task;
      saveTask.run(
        id,
        position,
        title,
        Number(done),
        time ?? null,
        subtasks === undefined ? null : JSON.stringify(subtasks),
        JSON.stringify(extra),
      );
    });
  }

  function record({ id, title, time, parentTitle, completedOn }: CompletionRecord) {
    addCompletion.run(id, title, time ?? null, parentTitle ?? null, completedOn ?? null);
  }

  function save(previous: Task[], tasks: Task[], plans: TaskFollowUpPlan[] = []) {
    saveRows(previous, tasks);
    const previouslyDone = new Set(completedTasks(previous).map(({ id }) => id));
    const completedOn = requestDates(new Date()).date;
    for (const task of completedTasks(tasks)) {
      if (!previouslyDone.has(task.id)) record({ ...task, completedOn });
    }
    // 事件在同一 SQLite 事务内写入，任务创建和回访安排一同提交。
    for (const listener of listeners) listener(previous, tasks, plans);
  }

  if (legacyFilename) {
    transaction(database, () => {
      const migration = "tasks.json/v1";
      if (database.prepare("SELECT 1 FROM task_store_migrations WHERE name = ?").get(migration))
        return;
      if (
        existsSync(legacyFilename) &&
        !database.prepare("SELECT 1 FROM tasks LIMIT 1").get() &&
        !database.prepare("SELECT 1 FROM completion_history LIMIT 1").get()
      ) {
        const legacy = readLegacy(legacyFilename);
        saveRows([], legacy.tasks);
        legacy.completionHistory.forEach(record);
      }
      database.prepare("INSERT INTO task_store_migrations (name) VALUES (?)").run(migration);
    });
  }

  return {
    list,
    completionHistory: () =>
      (selectHistory.all() as CompletionRow[]).map(
        ({ id, title, time, parent_title, completed_on }) => ({
          id,
          title,
          ...(time === null ? {} : { time }),
          ...(parent_title === null ? {} : { parentTitle: parent_title }),
          ...(completed_on === null ? {} : { completedOn: completed_on }),
        }),
      ),
    replaceAll: (tasks, plans) => transaction(database, () => save(list(), tasks, plans)),
    onChange(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    create(title, id = randomUUID(), time = requestDates(new Date()).today) {
      return transaction(database, () => {
        const tasks = list();
        const existing = tasks.find((task) => task.id === id);
        if (existing) return existing;
        const task = { id, title, done: false, time };
        save(tasks, [...tasks, task]);
        return task;
      });
    },

    update(id, changes) {
      return transaction(database, () => {
        const tasks = list();
        const position = tasks.findIndex((task) => task.id === id);
        if (position < 0) return undefined;
        const updated = { ...tasks[position], ...changes };
        save(tasks, tasks.with(position, updated));
        return updated;
      });
    },

    remove(id) {
      return transaction(database, () => {
        const tasks = list();
        const remaining = tasks.filter((task) => task.id !== id);
        if (remaining.length === tasks.length) return false;
        save(tasks, remaining);
        return true;
      });
    },
  };
}
