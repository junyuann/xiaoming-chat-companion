import type { SessionDetail, SessionSummary } from "../shared/session.ts";

async function sessionRequest<T>(path = "", method = "GET", body?: unknown): Promise<T> {
  const response = await fetch("/api/sessions" + path, {
    method,
    ...(body === undefined
      ? {}
      : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  if (response.status === 204) return undefined as T;
  const data = await response.json();
  if (!response.ok)
    throw new Error(typeof data?.error === "string" ? data.error : "会话请求失败。");
  return data as T;
}

export const listSessions = () => sessionRequest<SessionSummary[]>();
export const createSession = () => sessionRequest<SessionSummary>("", "POST");
export const getSession = (id: string) => sessionRequest<SessionDetail>("/" + id);
export const renameSession = (id: string, title: string) =>
  sessionRequest<SessionSummary>("/" + id, "PATCH", { title });
export const deleteSession = (id: string) => sessionRequest<void>("/" + id, "DELETE");
