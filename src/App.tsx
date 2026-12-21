import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import type { SessionDetail, SessionSummary } from "../shared/session.ts";
import type { FollowUp } from "../shared/followup.ts";
import { requestReply } from "./chat-client.ts";
import { ChatHistory, type ChatEntry } from "./ChatHistory.tsx";
import { PersonalPanel, personalPanels, type PersonalPanelName } from "./PersonalPanel.tsx";
import {
  createSession,
  deleteSession,
  getSession,
  listSessions,
  renameSession,
} from "./session-client.ts";
import { SessionSidebar } from "./SessionSidebar.tsx";
import {
  FollowUpCard,
  FollowUpPanel,
  cancelFollowUp,
  listFollowUps,
  openFollowUp,
  readFollowUp,
} from "./FollowUpPanel.tsx";

function isSendShortcut(event: KeyboardEvent<HTMLTextAreaElement>) {
  // 中文输入法会用 Enter 确认选词，部分浏览器此时只报告键码 229。
  const composing = event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
  return event.key === "Enter" && !event.shiftKey && !composing;
}

const selectionKey = "xiaoming.active-session";

function errorText(error: unknown) {
  return error instanceof Error ? error.message : "请求失败，请重试。";
}

export default function App() {
  const [messages, setMessages] = useState<ChatEntry[]>([]);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [activeId, setActiveId] = useState<string>();
  const [loading, setLoading] = useState(true);
  const [remotePending, setRemotePending] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(() => window.innerWidth > 700);
  const [draft, setDraft] = useState("");
  const [pending, setPending] = useState(false);
  const [streamingReply, setStreamingReply] = useState("");
  const [pendingProgress, setPendingProgress] = useState<string[]>([]);
  const [error, setError] = useState("");
  const [panel, setPanel] = useState<PersonalPanelName | "followups">();
  const [followUps, setFollowUps] = useState<FollowUp[]>([]);
  const [followUpBusy, setFollowUpBusy] = useState(false);
  const input = useRef<HTMLTextAreaElement>(null);

  function updateSession(session: SessionSummary) {
    setSessions((items) =>
      [session, ...items.filter(({ id }) => id !== session.id)].sort((a, b) =>
        b.updatedAt.localeCompare(a.updatedAt),
      ),
    );
  }

  function showSession({ messages, ...session }: SessionDetail) {
    updateSession(session);
    setActiveId(session.id);
    setMessages(messages);
    setRemotePending(messages.some(({ status }) => status === "pending"));
    try {
      localStorage.setItem(selectionKey, session.id);
    } catch {
      /* 会话数据仍保存在服务端 */
    }
  }

  useEffect(() => {
    async function restore() {
      try {
        const items = await listSessions();
        setSessions(items);
        let selected: string | null = null;
        try {
          selected = localStorage.getItem(selectionKey);
        } catch {
          /* 使用最近会话 */
        }
        const session =
          items.find(({ id }) => id === selected) ?? items[0] ?? (await createSession());
        showSession(await getSession(session.id));
      } catch (cause) {
        setError(errorText(cause));
      } finally {
        setLoading(false);
      }
    }
    void restore();
  }, []);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const events = await listFollowUps();
        if (active) setFollowUps(events);
      } catch {
        /* 网络恢复后继续查询回访消息。 */
      }
      if (active) timer = setTimeout(() => void poll(), 2500);
    }
    void poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, []);

  useEffect(() => {
    if (!activeId || !remotePending || pending || loading) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      try {
        const detail = await getSession(activeId!);
        if (!active) return;
        showSession(detail);
        if (!detail.messages.some(({ status }) => status === "pending")) return;
      } catch {
        // 断线恢复后继续查询已经提交的消息。
      }
      if (active) timer = setTimeout(() => void poll(), 1500);
    }
    timer = setTimeout(() => void poll(), 1500);
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [activeId, remotePending, pending, loading]);

  function closeMobileSidebar() {
    if (window.innerWidth <= 700) setSidebarOpen(false);
  }

  async function changeSession(id?: string) {
    if (loading || pending) return;
    setLoading(true);
    setError("");
    try {
      const sessionId = id ?? (await createSession()).id;
      showSession(await getSession(sessionId));
      setDraft("");
      closeMobileSidebar();
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }

  async function rename(id: string, title: string) {
    if (loading || pending) return false;
    setLoading(true);
    setError("");
    try {
      updateSession(await renameSession(id, title));
      return true;
    } catch (cause) {
      setError(errorText(cause));
      return false;
    } finally {
      setLoading(false);
    }
  }

  async function remove(id: string) {
    if (loading || pending || !window.confirm("删除此会话及其中的聊天记录？")) return;
    setLoading(true);
    setError("");
    try {
      await deleteSession(id);
      const remaining = sessions.filter((session) => session.id !== id);
      setSessions(remaining);
      if (activeId === id) {
        setActiveId(undefined);
        setMessages([]);
        setRemotePending(false);
        setDraft("");
        const next = remaining[0] ?? (await createSession());
        showSession(await getSession(next.id));
      }
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setLoading(false);
    }
  }

  async function followUpAction(action: () => Promise<unknown>) {
    if (followUpBusy || pending || loading) return;
    setFollowUpBusy(true);
    setError("");
    try {
      await action();
      setFollowUps(await listFollowUps());
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setFollowUpBusy(false);
    }
  }

  async function replyToFollowUp(id: string) {
    if (followUpBusy || pending || loading) return;
    setLoading(true);
    setFollowUpBusy(true);
    setError("");
    try {
      const session = await openFollowUp(id);
      showSession(await getSession(session.id));
      setDraft("");
      setPanel(undefined);
      closeMobileSidebar();
      setFollowUps(await listFollowUps());
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setFollowUpBusy(false);
      setLoading(false);
      requestAnimationFrame(() => input.current?.focus());
    }
  }

  async function send(text: string, preserveDraft = false) {
    const content = text.trim();
    if (!content || !activeId || pending || loading || remotePending) return;
    const turnId = crypto.randomUUID();
    const outgoing: ChatEntry[] = [...messages, { role: "user", content }];
    setMessages(outgoing);
    if (!preserveDraft) setDraft("");
    setPending(true);
    setError("");
    let mayHaveRun = false;
    const progress: string[] = [];
    let localAnswer: ChatEntry | undefined;
    try {
      const answer = await requestReply(
        { sessionId: activeId, turnId, content },
        (content) => {
          mayHaveRun = true;
          setStreamingReply(content);
        },
        (item) => {
          if (item.mayWrite) mayHaveRun = true;
          progress.push(item.text);
          setPendingProgress([...progress]);
        },
      );
      localAnswer = { ...answer, progress };
    } catch (cause) {
      if (mayHaveRun) {
        setError("回复途中断开，正在恢复会话记录。");
      } else {
        setError(`发送失败：${errorText(cause)}`);
      }
    } finally {
      try {
        const detail = await getSession(activeId);
        showSession(detail);
        const stored = detail.messages.find(
          (message) => message.turnId === turnId && message.role === "user",
        );
        if (stored?.status === "completed") setError("");
        if (!stored && !localAnswer && !preserveDraft) setDraft(text);
      } catch (cause) {
        if (localAnswer) setMessages([...outgoing, localAnswer]);
        else setError(`暂时无法恢复会话记录：${errorText(cause)}，请刷新后查看。`);
      }
      setStreamingReply("");
      setPendingProgress([]);
      setPending(false);
      requestAnimationFrame(() => input.current?.focus());
    }
  }

  const responding = pending || remotePending;
  const unread = followUps.filter(({ status, readAt }) => status === "sent" && !readAt);
  const followUpActions = {
    busy: followUpBusy || pending || loading,
    onOpen: (id: string) => void replyToFollowUp(id),
    onRead: (id: string) => void followUpAction(() => readFollowUp(id)),
  };
  const visibleMessages: ChatEntry[] = responding
    ? [...messages, { role: "assistant", content: streamingReply, progress: pendingProgress }]
    : messages;
  return (
    <div className="app">
      <header className="workspace-header">
        <button
          type="button"
          className="session-toggle"
          aria-expanded={sidebarOpen}
          aria-controls="session-sidebar"
          onClick={() => setSidebarOpen((open) => !open)}
        >
          会话
        </button>
        <strong>小明</strong>
        <span>日常对话助手</span>
        <nav className="personal-nav" aria-label="个人助手功能">
          <button
            type="button"
            className={unread.length ? "followup-unread" : undefined}
            aria-expanded={panel === "followups"}
            aria-controls={panel === "followups" ? "personal-panel" : undefined}
            onClick={() => setPanel((active) => (active === "followups" ? undefined : "followups"))}
          >
            主动消息{unread.length ? ` ${unread.length}` : ""}
          </button>
          {(Object.keys(personalPanels) as PersonalPanelName[]).map((name) => (
            <button
              key={name}
              type="button"
              aria-expanded={panel === name}
              aria-controls={panel === name ? "personal-panel" : undefined}
              onClick={() => setPanel((active) => (active === name ? undefined : name))}
            >
              {personalPanels[name]}
            </button>
          ))}
        </nav>
      </header>
      <div className="workspace-body">
        {sidebarOpen && (
          <SessionSidebar
            sessions={sessions}
            activeId={activeId}
            disabled={loading || pending}
            onCreate={() => void changeSession()}
            onSelect={(id) => void changeSession(id)}
            onRename={rename}
            onDelete={(id) => void remove(id)}
          />
        )}
        <main>
          {panel === "followups" ? (
            <FollowUpPanel
              events={followUps}
              close={() => setPanel(undefined)}
              {...followUpActions}
              onCancel={(id) => void followUpAction(() => cancelFollowUp(id))}
            />
          ) : panel ? (
            <PersonalPanel panel={panel} close={() => setPanel(undefined)} />
          ) : null}
          {panel !== "followups" && unread[0] && (
            <FollowUpCard event={unread[0]} {...followUpActions} />
          )}
          <ChatHistory
            messages={visibleMessages}
            pending={responding}
            onSelectPrompt={(prompt) => void send(prompt, true)}
          />
          <div className="compose">
            {error && (
              <p className="error" role="alert">
                {error}
              </p>
            )}
            <form
              onSubmit={(event) => {
                event.preventDefault();
                void send(draft);
              }}
            >
              <textarea
                aria-label="发消息给小明"
                ref={input}
                placeholder="想聊什么？也可以请小明记一件事"
                rows={2}
                value={draft}
                readOnly={responding || loading}
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (isSendShortcut(event)) {
                    event.preventDefault();
                    void send(draft);
                  }
                }}
              />
              <button
                className="send"
                type="submit"
                disabled={responding || loading || !activeId || !draft.trim()}
              >
                发送
              </button>
            </form>
            <small>Enter 发送 · Shift + Enter 换行</small>
          </div>
        </main>
      </div>
    </div>
  );
}
