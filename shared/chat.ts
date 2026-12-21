import { z } from "zod";

const messageSchema = z.object({
  role: z.enum(["user", "assistant"]),
  content: z.string().trim().min(1),
});

export type ChatMessage = z.infer<typeof messageSchema>;

export const chatResponseSchema = z.object({ reply: z.string() });
export const adviceInvitation = "需要我帮你制定任务计划和给出建议吗？";
export const priorityInvitation = "或者排出今天的任务推荐优先级顺序吗？";
export const taskPriorityColumn = "优先级";
export const taskPriorityLevels = ["低", "中", "高"] as const;
export type TaskPriorityLevel = (typeof taskPriorityLevels)[number];
export const taskWorkloadColumn = "工作量";
export const taskWorkloadLevels = ["小", "中", "大"] as const;
export type TaskWorkloadLevel = (typeof taskWorkloadLevels)[number];
export const priorityListTitle = "任务推荐优先级顺序";
export const priorityEditInvitation = "优先级由ai根据任务和完成历史判断，需要更改吗";

export function readPriorityList(lines: string[], start: number) {
  const [time] = lines[start].split(" ", 1);
  if (!/^\d{1,2}\/\d{1,2}$/u.test(time) || lines[start] !== `${time} ${priorityListTitle}`) return;

  const entries: { rank: number; title: string }[] = [];
  let next = start + 1;
  for (; next < lines.length; next++) {
    const entry = /^([1-9]\d*)\t(.*)$/u.exec(lines[next]);
    if (!entry) break;
    entries.push({ rank: Number(entry[1]), title: entry[2] });
  }
  const complete = lines[next] === priorityEditInvitation;
  return { time, entries, complete, next: complete ? next + 1 : next };
}

export const chatStreamContentType = "application/x-ndjson";
export const chatProgressHeader = "X-Chat-Progress";

const chatProgressSchema = z.object({
  text: z.string(),
  mayWrite: z.literal(true).optional(),
});
export type ChatProgress = z.infer<typeof chatProgressSchema>;
export type ReportProgress = (progress: ChatProgress) => void;

export const chatStreamFrameSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("text"), text: z.string() }),
  chatProgressSchema.extend({ type: z.literal("progress") }),
  z.object({ type: z.literal("error"), text: z.string() }),
  z.object({ type: z.literal("done") }),
]);

export const chatRequestSchema = z.object({
  messages: z
    .array(messageSchema)
    .min(1)
    .refine((messages) => messages.at(-1)?.role === "user"),
});
