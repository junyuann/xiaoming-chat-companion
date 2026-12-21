import { z } from "zod";

export const memoryInput = z.strictObject({
  content: z.string().trim().min(1).max(240),
  scope: z.enum(["review", "general"]),
});
export type MemoryInput = z.infer<typeof memoryInput>;
export type Memory = MemoryInput & {
  id: string;
  updatedAt: string;
  origin: "manual" | "automatic";
};
export const memorySettingsInput = z.strictObject({ enabled: z.boolean() });
export type MemorySettings = z.infer<typeof memorySettingsInput> & { pending: number };

export const reviewInput = z.strictObject({
  wentWell: z.string().trim().min(1).max(800),
  gotStuck: z.string().trim().min(1).max(800),
});
export const reviewSuggestion = z.strictObject({
  summary: z.string().trim().min(1).max(500),
  action: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .regex(/^[^\r\n]+$/u),
});
export type ReviewDraft = z.infer<typeof reviewSuggestion> & {
  id: string;
  mode: "model" | "local";
  memories: Memory[];
  sources: string[];
};

export type TraceEvent = {
  kind: "progress" | "memory" | "source" | "tool" | "fallback";
  label: string;
};
export type TraceRun = {
  id: string;
  kind: "chat" | "review" | "confirm" | "memory";
  status: "completed" | "failed";
  startedAt: string;
  durationMs: number;
  events: TraceEvent[];
};
