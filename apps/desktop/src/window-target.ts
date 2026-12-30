export interface WindowTarget {
  kind: "session" | "worker";
  id: string;
}

// Only pass internal ids through the bridge. Main always chooses the URL and preload.
export function parseTarget(input: unknown): WindowTarget | undefined {
  if (!input || typeof input !== "object") return;
  const { kind, id } = input as Partial<WindowTarget>;
  if ((kind === "session" || kind === "worker") && typeof id === "string" && id.length > 0 && id.length <= 256) {
    return { kind, id };
  }
}
