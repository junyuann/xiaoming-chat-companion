import { useEffect, useState, type FormEvent } from "react";
import type {
  Memory,
  MemoryInput,
  MemorySettings,
  ReviewDraft,
  TraceRun,
} from "../shared/personal.ts";

export const personalPanels = {
  memory: "记忆",
  review: "每周回顾",
  traces: "执行记录",
} as const;
export type PersonalPanelName = keyof typeof personalPanels;

async function personalRequest<T>(path: string, method = "GET", body?: unknown): Promise<T> {
  const response = await fetch("/api/personal/" + path, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  const data = await response.json();
  if (!response.ok)
    throw new Error(typeof data?.error === "string" ? data.error : "请求暂时失败。");
  return data as T;
}

function errorText(error: unknown) {
  return error instanceof Error ? error.message : "请求暂时失败。";
}

function MemoryPanel() {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [settings, setSettings] = useState<MemorySettings>();
  const [content, setContent] = useState("");
  const [scope, setScope] = useState<MemoryInput["scope"]>("review");
  const [editingId, setEditingId] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");

  useEffect(() => {
    Promise.all([
      personalRequest<Memory[]>("memories"),
      personalRequest<MemorySettings>("memory-settings"),
    ])
      .then(([items, state]) => {
        setMemories(items);
        setSettings(state);
      })
      .catch((cause: unknown) => setError(errorText(cause)))
      .finally(() => setBusy(false));
  }, []);

  useEffect(() => {
    if (busy) return;
    let active = true;
    const timer = setInterval(() => {
      void Promise.all([
        personalRequest<Memory[]>("memories"),
        personalRequest<MemorySettings>("memory-settings"),
      ])
        .then(([items, state]) => {
          if (active) {
            setMemories(items);
            setSettings(state);
          }
        })
        .catch(() => {});
    }, 1500);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [busy]);

  async function toggleAutomatic(enabled: boolean) {
    setBusy(true);
    setError("");
    try {
      setSettings(await personalRequest<MemorySettings>("memory-settings", "PATCH", { enabled }));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  function reset() {
    setEditingId(undefined);
    setContent("");
  }

  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!content.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const saved = await personalRequest<Memory>(
        editingId ? "memories/" + editingId : "memories",
        editingId ? "PATCH" : "POST",
        { content, scope },
      );
      setMemories((items) => [saved, ...items.filter(({ id }) => id !== saved.id)]);
      reset();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function remove(id: string) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await personalRequest("memories/" + id, "DELETE");
      setMemories((items) => items.filter((item) => item.id !== id));
      if (editingId === id) reset();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <div className="panel-actions">
        <label className="memory-toggle">
          <input
            type="checkbox"
            checked={settings?.enabled ?? false}
            disabled={busy || !settings}
            onChange={(event) => void toggleAutomatic(event.target.checked)}
          />
          自动记忆
        </label>
        {!!settings?.pending && (
          <span className="panel-note" role="status">
            正在整理记忆（{settings.pending} 轮）
          </span>
        )}
      </div>
      <p className="panel-note">
        开启后，小明会在对话结束后提取长期有用的信息，保存在本地。你可以随时编辑、删除或关闭自动提取，也可以主动说「记住，我喜欢简短的回答」。
      </p>
      <form className="panel-form" onSubmit={(event) => void save(event)}>
        <label>
          {editingId ? "修改记忆" : "想让小明记住什么"}
          <input
            value={content}
            onChange={(event) => setContent(event.target.value)}
            maxLength={240}
            required
          />
        </label>
        <label>
          类别
          <select
            value={scope}
            onChange={(event) => setScope(event.target.value === "review" ? "review" : "general")}
          >
            <option value="review">回顾偏好</option>
            <option value="general">通用偏好</option>
          </select>
        </label>
        <div className="panel-actions">
          <button type="submit" className="panel-primary" disabled={busy || !content.trim()}>
            {editingId ? "保存修改" : "保存记忆"}
          </button>
          {editingId && (
            <button type="button" onClick={reset} disabled={busy}>
              取消
            </button>
          )}
        </div>
      </form>
      {error && (
        <p role="alert" className="panel-error">
          {error}
        </p>
      )}
      {memories.length ? (
        <ul className="memory-list">
          {memories.map((memory) => (
            <li key={memory.id}>
              <div>
                <small>
                  {memory.scope === "review" ? "回顾偏好" : "通用记忆"} ·{" "}
                  {memory.origin === "automatic" ? "自动提取" : "手动保存"}
                </small>
                <p>{memory.content}</p>
              </div>
              <div className="panel-actions">
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    setEditingId(memory.id);
                    setScope(memory.scope);
                    setContent(memory.content);
                  }}
                >
                  编辑
                </button>
                <button type="button" disabled={busy} onClick={() => void remove(memory.id)}>
                  删除
                </button>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        !busy && <p className="panel-note">还没有记忆。</p>
      )}
    </>
  );
}

function ReviewPanel() {
  const [wentWell, setWentWell] = useState("");
  const [gotStuck, setGotStuck] = useState("");
  const [draft, setDraft] = useState<ReviewDraft>();
  const [confirmed, setConfirmed] = useState(false);
  const [taskDate, setTaskDate] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  async function generate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || !wentWell.trim() || !gotStuck.trim()) return;
    setBusy(true);
    setError("");
    setDraft(undefined);
    setConfirmed(false);
    setTaskDate("");
    try {
      setDraft(await personalRequest<ReviewDraft>("reviews", "POST", { wentWell, gotStuck }));
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  async function confirm() {
    if (!draft || busy || confirmed) return;
    setBusy(true);
    setError("");
    try {
      const [, month, day] = taskDate.split("-");
      await personalRequest("reviews/" + draft.id + "/confirm", "POST", {
        time: month && day ? `${Number(month)}/${Number(day)}` : undefined,
      });
      setConfirmed(true);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <form className="panel-form" onSubmit={(event) => void generate(event)}>
        <label>
          这周哪件事比较顺利？
          <textarea
            value={wentWell}
            onChange={(event) => setWentWell(event.target.value)}
            maxLength={800}
            rows={2}
            required
          />
        </label>
        <label>
          哪件事卡住了？
          <textarea
            value={gotStuck}
            onChange={(event) => setGotStuck(event.target.value)}
            maxLength={800}
            rows={2}
            required
          />
        </label>
        <div className="panel-actions">
          <button
            type="submit"
            className="panel-primary"
            disabled={busy || !wentWell.trim() || !gotStuck.trim()}
          >
            生成回顾
          </button>
          {busy && <span role="status">正在处理…</span>}
        </div>
      </form>
      {error && (
        <p role="alert" className="panel-error">
          {error}
        </p>
      )}
      {draft && (
        <section className="review-draft" aria-label="回顾草稿">
          <small>{draft.mode === "model" ? "小明的回顾" : "离线回顾"}</small>
          <p>{draft.summary}</p>
          {draft.memories.length > 0 && (
            <details>
              <summary>本次读取的回顾偏好</summary>
              <ul>
                {draft.memories.map(({ id, content }) => (
                  <li key={id}>{content}</li>
                ))}
              </ul>
            </details>
          )}
          {draft.sources.length > 0 && (
            <details>
              <summary>检索到的资料</summary>
              <ul>
                {draft.sources.map((source) => (
                  <li key={source}>{source}</li>
                ))}
              </ul>
            </details>
          )}
          <strong>下周的小行动</strong>
          <p>{draft.action}</p>
          <label className="review-date">
            待办日期（可选）
            <input
              type="date"
              value={taskDate}
              onChange={(event) => setTaskDate(event.target.value)}
              disabled={busy || confirmed}
            />
          </label>
          <button
            type="button"
            className="panel-primary"
            onClick={() => void confirm()}
            disabled={busy || confirmed}
          >
            {confirmed ? "已加入待办" : "加入待办"}
          </button>
          {confirmed && (
            <p className="panel-note" role="status">
              已保存。你可以在聊天里查看待办清单。
            </p>
          )}
        </section>
      )}
    </>
  );
}

const runLabels: Record<TraceRun["kind"], string> = {
  chat: "对话",
  review: "回顾草稿",
  confirm: "确认待办",
  memory: "长期记忆整理",
};
const eventLabels = {
  progress: "进度",
  memory: "记忆",
  source: "资料",
  tool: "工具",
  fallback: "降级",
};

function TracePanel() {
  const [runs, setRuns] = useState<TraceRun[]>([]);
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState("");

  function refresh() {
    setBusy(true);
    setError("");
    personalRequest<TraceRun[]>("traces")
      .then(setRuns)
      .catch((cause: unknown) => setError(errorText(cause)))
      .finally(() => setBusy(false));
  }
  useEffect(refresh, []);

  return (
    <>
      <div className="panel-actions">
        <p className="panel-note">查看最近 30 次运行的工具、记忆和资料来源。</p>
        <button type="button" onClick={refresh} disabled={busy}>
          刷新
        </button>
      </div>
      {error && (
        <p role="alert" className="panel-error">
          {error}
        </p>
      )}
      {busy && <p role="status">正在读取执行记录…</p>}
      {!busy && runs.length === 0 && <p className="panel-note">还没有执行记录。</p>}
      <div className="trace-list">
        {runs.map((run) => (
          <details key={run.id}>
            <summary>
              {runLabels[run.kind]} · {run.status === "completed" ? "已结束" : "失败"} ·{" "}
              {run.durationMs} 毫秒
              <time dateTime={run.startedAt}>
                {new Date(run.startedAt).toLocaleString("zh-CN", { hour12: false })}
              </time>
            </summary>
            <ol>
              {run.events.map((event, index) => (
                <li key={index}>
                  {eventLabels[event.kind]} · {event.label}
                </li>
              ))}
            </ol>
          </details>
        ))}
      </div>
    </>
  );
}

export function PersonalPanel({ panel, close }: { panel: PersonalPanelName; close: () => void }) {
  return (
    <section className="personal-panel" id="personal-panel" aria-labelledby="personal-heading">
      <div className="panel-heading">
        <h2 id="personal-heading">{personalPanels[panel]}</h2>
        <button type="button" onClick={close} aria-label="关闭面板">
          关闭
        </button>
      </div>
      {panel === "memory" && <MemoryPanel />}
      {panel === "review" && <ReviewPanel />}
      {panel === "traces" && <TracePanel />}
    </section>
  );
}
