import { useState } from "react";
import type { SessionSummary } from "../shared/session.ts";

interface Props {
  sessions: SessionSummary[];
  activeId?: string;
  disabled: boolean;
  onCreate: () => void;
  onSelect: (id: string) => void;
  onRename: (id: string, title: string) => Promise<boolean>;
  onDelete: (id: string) => void;
}

export function SessionSidebar({
  sessions,
  activeId,
  disabled,
  onCreate,
  onSelect,
  onRename,
  onDelete,
}: Props) {
  const [editingId, setEditingId] = useState<string>();
  const [title, setTitle] = useState("");

  return (
    <aside className="session-sidebar" id="session-sidebar" aria-label="历史会话">
      <button
        type="button"
        className="session-new"
        disabled={disabled}
        onClick={() => {
          setEditingId(undefined);
          onCreate();
        }}
      >
        <span aria-hidden="true">＋</span> 新建对话
      </button>
      <h2>历史会话</h2>
      <ul className="session-list">
        {sessions.map((session) => (
          <li
            key={session.id}
            className={session.id === activeId ? "session-row selected" : "session-row"}
          >
            {editingId === session.id ? (
              <form
                className="session-rename"
                onSubmit={async (event) => {
                  event.preventDefault();
                  if (title.trim() && (await onRename(session.id, title.trim())))
                    setEditingId(undefined);
                }}
              >
                <input
                  aria-label="会话标题"
                  value={title}
                  onChange={(event) => setTitle(event.target.value)}
                  maxLength={80}
                  autoFocus
                  required
                />
                <div className="session-actions">
                  <button type="submit" disabled={disabled || !title.trim()}>
                    保存
                  </button>
                  <button type="button" disabled={disabled} onClick={() => setEditingId(undefined)}>
                    取消
                  </button>
                </div>
              </form>
            ) : (
              <>
                <button
                  type="button"
                  className="session-select"
                  aria-current={session.id === activeId ? "page" : undefined}
                  disabled={disabled}
                  onClick={() => {
                    setEditingId(undefined);
                    onSelect(session.id);
                  }}
                  title={session.title}
                >
                  <span>{session.title}</span>
                  <time dateTime={session.updatedAt}>
                    {new Date(session.updatedAt).toLocaleDateString("zh-CN", {
                      month: "short",
                      day: "numeric",
                    })}
                  </time>
                </button>
                {session.id === activeId && (
                  <div className="session-actions">
                    <button
                      type="button"
                      disabled={disabled}
                      onClick={() => {
                        setEditingId(session.id);
                        setTitle(session.title);
                      }}
                    >
                      重命名
                    </button>
                    <button type="button" disabled={disabled} onClick={() => onDelete(session.id)}>
                      删除
                    </button>
                  </div>
                )}
              </>
            )}
          </li>
        ))}
      </ul>
    </aside>
  );
}
