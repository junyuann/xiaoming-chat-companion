import { z } from "zod";

export const followUpDraftSchema = z.strictObject({
  at: z.iso.datetime({ offset: true }),
  prompt: z.string().trim().min(1).max(200),
});
export type FollowUpDraft = z.infer<typeof followUpDraftSchema>;
export type TaskFollowUpPlan = { taskId: string; draft: FollowUpDraft | null };

export type FollowUp = {
  taskId: string;
  taskTitle: string;
  done: boolean;
  scheduledAt: string;
  prompt: string;
  status: "pending" | "sent";
  message: string | null;
  sentAt: string | null;
  readAt: string | null;
};
