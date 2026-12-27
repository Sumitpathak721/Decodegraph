import type { GraphLocation } from "../shared.js";

export async function request<T>(path: string, body?: object, signal?: AbortSignal): Promise<T> {
  const response = await fetch(`/api/${path}`, {
    method: body ? "POST" : "GET", headers: { "X-DecodeGraph": "1", "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined, signal,
  });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "Request failed");
  return data;
}

export function locationOf({ section, flowId, stepId }: GraphLocation): GraphLocation {
  return { section, flowId, stepId };
}
