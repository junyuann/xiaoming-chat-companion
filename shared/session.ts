import { z } from "zod";
import type { ChatMessage } from "./chat.ts";

export const sessionChatRequestSchema = z.strictObject({
  sessionId: z.uuid(),
  turnId: z.uuid(),
  content: z.string().trim().min(1),
});
export type SessionChatRequest = z.infer<typeof sessionChatRequestSchema>;

export const sessionTitleSchema = z.strictObject({ title: z.string().trim().min(1).max(80) });

export type SessionSummary = {
  id: string;
  title: string;
  createdAt: string;
  updatedAt: string;
};

export type SessionMessage = ChatMessage & {
  id: number;
  turnId: string;
  status: "pending" | "completed" | "failed";
  createdAt: string;
  progress: string[];
};

export type SessionDetail = SessionSummary & { messages: SessionMessage[] };
