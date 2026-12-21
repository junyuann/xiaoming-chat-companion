import { Fragment, useEffect, useRef, useState } from "react";
import {
  adviceInvitation,
  priorityInvitation,
  readPriorityList,
  taskPriorityColumn,
  taskPriorityLevels,
  taskWorkloadColumn,
  taskWorkloadLevels,
  type ChatMessage,
} from "../shared/chat.ts";

const examplePrompts = [
  {
    label: "聊聊今天",
    description: "说说近况，从一句话开始",
    prompt: "今天有点累，想找人聊两句。",
  },
  {
    label: "记一件事",
    description: "把明天要做的事放进待办",
    prompt: "帮我记一下，明天下午去取快递。",
  },
  {
    label: "查一份资料",
    description: "看看《每周回顾手册》怎么说",
    prompt: "请查一下知识库里的《每周回顾手册》，每周回顾的三步是什么？",
  },
];
const listActions = [
  { label: "制定待办计划", prompt: "请根据我的待办和完成记录，帮我制定一个可执行的计划。" },
  { label: "推荐今日优先级", prompt: "请排出今天待办的推荐优先级顺序。" },
];

export type ChatEntry = ChatMessage & {
  progress?: string[];
  status?: "pending" | "completed" | "failed";
};

interface ChatHistoryProps {
  messages: ChatEntry[];
  pending: boolean;
  onSelectPrompt: (prompt: string) => void;
}

function PriorityRanking({
  heading,
  list,
  pending,
  onSelectPrompt,
}: {
  heading: string;
  list: NonNullable<ReturnType<typeof readPriorityList>>;
  pending: boolean;
  onSelectPrompt: ChatHistoryProps["onSelectPrompt"];
}) {
  const [selectedRank, setSelectedRank] = useState("");
  const [targetRank, setTargetRank] = useState("");
  const task = list.entries.find(({ rank }) => String(rank) === selectedRank);

  return (
    <section className="priority-list">
      <h2>{heading}</h2>
      <ol role="list">
        {list.entries.map(({ rank, title }) => (
          <li key={rank} className="task-row-pending">
            <span className="task-priority-number" aria-label={"优先级 " + rank}>
              {rank}
            </span>
            <span>{title}</span>
          </li>
        ))}
      </ol>
      {list.complete && list.entries.length > 1 && <p>可按现场进度调整推荐名次。</p>}
      {list.complete && list.entries.length > 1 && (
        <form
          className="priority-edit"
          onSubmit={(event) => {
            event.preventDefault();
            if (pending || !task || !targetRank || targetRank === selectedRank) return;
            onSelectPrompt(
              `请把 ${list.time} 的待办主任务「${task.title}」调到推荐优先级第 ${targetRank} 名。`,
            );
          }}
        >
          <label className="priority-edit-task">
            <span>任务</span>
            <select
              value={selectedRank}
              onChange={(event) => {
                setSelectedRank(event.target.value);
                setTargetRank("");
              }}
              disabled={pending}
              required
            >
              <option value="">选择任务</option>
              {list.entries.map(({ rank, title }) => (
                <option key={rank} value={rank}>
                  第 {rank} 名 · {title}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span>目标名次</span>
            <select
              value={targetRank}
              onChange={(event) => setTargetRank(event.target.value)}
              disabled={pending || !task}
              required
            >
              <option value="">选择名次</option>
              {list.entries.map(({ rank }) => (
                <option key={rank} value={rank} disabled={rank === task?.rank}>
                  第 {rank} 名
                </option>
              ))}
            </select>
          </label>
          <button className="chat-action" type="submit" disabled={pending || !task || !targetRank}>
            调整名次
          </button>
        </form>
      )}
    </section>
  );
}

function renderAssistantContent(
  content: string,
  pending: boolean,
  onSelectPrompt: ChatHistoryProps["onSelectPrompt"],
) {
  let sectionStatus: "pending" | "done" | undefined;
  let sectionHasPriority = false;
  let sectionHasWorkload = false;
  let nextLine = 0;
  const lines = content.split("\n");

  return lines.map((line, index) => {
    if (index < nextLine) return null;
    if (line === adviceInvitation && lines[index + 1] === priorityInvitation) {
      nextLine = index + 2;
      return (
        <Fragment key={index}>
          {index > 0 && "\n"}
          <span className="chat-actions" role="group" aria-label="待办清单操作">
            {listActions.map(({ label, prompt }) => (
              <button
                key={label}
                className="chat-action"
                type="button"
                disabled={pending}
                onClick={() => onSelectPrompt(prompt)}
              >
                {label}
              </button>
            ))}
          </span>
        </Fragment>
      );
    }
    const priorityList = readPriorityList(lines, index);
    if (priorityList) {
      nextLine = priorityList.next;
      sectionStatus = undefined;
      sectionHasPriority = false;
      sectionHasWorkload = false;
      return (
        <Fragment key={index}>
          {index > 0 && "\n"}
          <PriorityRanking
            heading={line}
            list={priorityList}
            pending={pending}
            onSelectPrompt={onSelectPrompt}
          />
        </Fragment>
      );
    }

    const [label, priorityField, workloadField] = line.split("\t", 3);
    const heading = /^(待办|已完成)（\d+ 项）$/u.exec(label);
    const isTask = line.startsWith("• ");
    const subtask = /^ {2}([✓×]) (.*)$/u.exec(label);
    const priorityHeading = heading?.[1] === "待办" && priorityField === taskPriorityColumn;
    const workloadHeading = Boolean(heading) && workloadField === taskWorkloadColumn;
    if (heading) {
      sectionStatus = heading[1] === "待办" ? "pending" : "done";
      sectionHasPriority = priorityHeading;
      sectionHasWorkload = workloadHeading;
    } else if (!isTask && !subtask) {
      sectionStatus = undefined;
      sectionHasPriority = false;
      sectionHasWorkload = false;
    }

    const subtaskStatus = subtask?.[1] === "✓" ? "done" : "pending";
    const rowStatus =
      (isTask || subtask) && sectionStatus && (subtask ? subtaskStatus : sectionStatus);

    const priority =
      isTask && sectionHasPriority
        ? taskPriorityLevels.find((level) => level === priorityField)
        : undefined;
    const workload =
      rowStatus && sectionHasWorkload
        ? taskWorkloadLevels.find((level) => level === workloadField)
        : undefined;
    const hasHeading = priorityHeading || workloadHeading;
    const showColumns = hasHeading || (rowStatus && (sectionHasPriority || sectionHasWorkload));
    const rowClass = rowStatus ? "task-row task-row-" + rowStatus : undefined;
    const task = subtask ? (
      <>
        {"  "}
        <span
          className={"subtask-" + subtaskStatus}
          role="img"
          aria-label={subtaskStatus === "done" ? "已完成" : "待办"}
        >
          {subtask[1]}
        </span>
        {" " + subtask[2]}
      </>
    ) : heading || rowStatus ? (
      label
    ) : (
      line
    );

    return (
      <Fragment key={index}>
        {index > 0 && "\n"}
        <span className={hasHeading ? "task-list-heading" : rowClass}>
          {showColumns ? (
            <span
              className={
                sectionHasWorkload ? "task-list-columns with-workload" : "task-list-columns"
              }
            >
              <span>{task}</span>
              <span className="task-list-cell">
                {priorityHeading
                  ? taskPriorityColumn
                  : priority && (
                      <span
                        className="task-priority-level"
                        data-level={priority}
                        aria-label={"优先级 " + priority}
                      >
                        {priority}
                      </span>
                    )}
              </span>
              {sectionHasWorkload && (
                <span className="task-list-cell">
                  {workloadHeading
                    ? taskWorkloadColumn
                    : workload && (
                        <span
                          className="task-workload-level"
                          data-level={workload}
                          aria-label={"工作量 " + workload}
                        >
                          {workload}
                        </span>
                      )}
                </span>
              )}
            </span>
          ) : (
            task
          )}
        </span>
      </Fragment>
    );
  });
}

export function ChatHistory({ messages, pending, onSelectPrompt }: ChatHistoryProps) {
  const viewport = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (viewport.current) viewport.current.scrollTop = viewport.current.scrollHeight;
  }, [messages, pending]);

  return (
    <div className="scroll" ref={viewport}>
      {messages.length === 0 ? (
        <section className="welcome">
          <h1>你好，今天过得怎么样？</h1>
          <p>想聊聊近况、记一件事，或者查份资料，都可以从这里开始。</p>
          <div className="examples" role="group" aria-label="对话示例">
            {examplePrompts.map(({ label, description, prompt }) => (
              <button key={label} type="button" onClick={() => onSelectPrompt(prompt)}>
                <span className="example-title">{label}</span>
                <span className="example-description">{description}</span>
                <span className="example-arrow" aria-hidden="true">
                  ↗
                </span>
              </button>
            ))}
          </div>
        </section>
      ) : (
        <div className="thread" role="log" aria-label="对话记录" aria-live="polite">
          {messages.map((message, index) => {
            const streaming = pending && index === messages.length - 1;
            const progress = message.progress ?? [];
            const previousSteps = streaming ? progress.slice(0, -1) : progress;
            return (
              <div key={index} className={`message ${message.role}`}>
                <small>{message.role === "user" ? "你" : "小明"}</small>
                {streaming && (
                  <p className="reply-status" role="status">
                    正在回复… {progress.at(-1)}
                  </p>
                )}
                {previousSteps.length > 0 && (
                  <details className="reply-progress" open>
                    <summary>处理过程</summary>
                    <ol>
                      {previousSteps.map((step, index) => (
                        <li key={index}>{step}</li>
                      ))}
                    </ol>
                  </details>
                )}
                {message.content && (
                  <div>
                    {message.role === "assistant"
                      ? renderAssistantContent(message.content, pending, onSelectPrompt)
                      : message.content}
                  </div>
                )}
                {message.status === "failed" && (
                  <p className="message-failed">本轮回复未完成，请根据需要重新发起请求。</p>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
