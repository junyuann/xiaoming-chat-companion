import type { FollowUp } from "../shared/followup.ts";
import type { SessionSummary } from "../shared/session.ts";

async function request<T>(path = "", method = "GET"): Promise<T> {
  const response = await fetch("/api/followups" + path, { method });
  const data = await response.json();
  if (!response.ok)
    throw new Error(typeof data?.error === "string" ? data.error : "回访请求失败。");
  return data as T;
}

export const listFollowUps = () => request<FollowUp[]>();
export const openFollowUp = (id: string) => request<SessionSummary>(`/${id}/open`, "POST");
export const readFollowUp = (id: string) => request(`/${id}/read`, "POST");
export const cancelFollowUp = (id: string) => request(`/${id}/cancel`, "POST");

function dateTime(value: string) {
  return new Date(value).toLocaleString("zh-CN", {
    timeZone: "Asia/Shanghai",
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

interface Actions {
  busy: boolean;
  onOpen: (id: string) => void;
  onRead: (id: string) => void;
}

export function FollowUpCard({ event, busy, onOpen, onRead }: Actions & { event: FollowUp }) {
  return (
    <aside className="followup-card" aria-label="小明主动回访" aria-live="polite">
      <div className="followup-avatar" aria-hidden="true">
        明
      </div>
      <div className="followup-body">
        <strong>小明主动关心你</strong>
        <p>{event.message}</p>
        <div className="panel-actions">
          <button
            type="button"
            className="followup-primary"
            disabled={busy}
            onClick={() => onOpen(event.taskId)}
          >
            回复小明
          </button>
          <button type="button" disabled={busy} onClick={() => onRead(event.taskId)}>
            稍后再聊
          </button>
        </div>
      </div>
    </aside>
  );
}

export function FollowUpPanel({
  events,
  close,
  busy,
  onOpen,
  onRead,
  onCancel,
}: Actions & {
  events: FollowUp[];
  close: () => void;
  onCancel: (id: string) => void;
}) {
  const messages = events.filter(({ status }) => status === "sent");
  const upcoming = events
    .filter(({ status }) => status === "pending")
    .sort((a, b) => a.scheduledAt.localeCompare(b.scheduledAt));
  return (
    <section
      className="personal-panel followup-panel"
      id="personal-panel"
      aria-labelledby="followup-heading"
    >
      <div className="panel-heading">
        <h2 id="followup-heading">主动消息</h2>
        <button type="button" onClick={close}>
          关闭
        </button>
      </div>
      <h3>小明的回访</h3>
      {messages.length === 0 && <p className="panel-note">还没有收到回访消息。</p>}
      <ul className="memory-list">
        {messages.map((event) => (
          <li key={event.taskId}>
            <div>
              <small>
                {event.sentAt && dateTime(event.sentAt)} · {event.readAt ? "已读" : "未读"} ·{" "}
                {event.taskTitle}
              </small>
              <p>{event.message}</p>
            </div>
            <div className="panel-actions">
              <button type="button" disabled={busy} onClick={() => onOpen(event.taskId)}>
                回复小明
              </button>
              {!event.readAt && (
                <button type="button" disabled={busy} onClick={() => onRead(event.taskId)}>
                  标为已读
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <h3>已安排的回访</h3>
      {upcoming.length === 0 && (
        <p className="panel-note">新建待办时，小明会为合适的任务安排一次回访。</p>
      )}
      <ul className="memory-list">
        {upcoming.map((event) => (
          <li key={event.taskId}>
            <div>
              <strong>{event.taskTitle}</strong>
              <p className="panel-note">预计 {dateTime(event.scheduledAt)} · 北京时间</p>
              <p className="panel-note">{event.prompt}</p>
            </div>
            <button type="button" disabled={busy} onClick={() => onCancel(event.taskId)}>
              取消回访
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
