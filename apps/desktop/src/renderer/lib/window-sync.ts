import type { RequestType } from "@daemon/protocol/messages.js";

// Streaming events already fan out through the daemon. Some mutations only return
// a private acknowledgement. Tell peers which snapshot to refetch, never send
// request payloads (settings can contain credentials) or replay the mutation.
export function changedResource(type: RequestType) {
  switch (type) {
    case "session.create": case "session.open": case "session.fork":
    case "session.pin": case "session.archive": case "session.delete":
    case "session.setSpeed": return "sessions";
    case "fleet.spawn": case "worker.fork": case "worker.archive":
    case "worker.setModel": case "worker.setPermissionMode": case "worker.setSpeed": return "fleet";
    case "repos.register": case "repos.update": case "repos.remove": return "repos";
    case "settings.set": case "mcp.regenerate_token": return "settings";
    default: return undefined;
  }
}

export type SharedResource = NonNullable<ReturnType<typeof changedResource>>;
