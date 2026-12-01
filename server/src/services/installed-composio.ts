/**
 * A Composio MCP server that a person added as their own connection has no
 * catalog identity. These helpers recognise it so that connection search does
 * not ask for, or set up, a Composio route the agent already has.
 */

import type { ToolConnection } from "@paperclipai/shared";
import { remoteEndpoint } from "./tool-access/connection-methods.js";

export const COMPOSIO_EXECUTE_TOOL = "COMPOSIO_MULTI_EXECUTE_TOOL";

// Tool names alone can be chosen by any MCP server, so the host must match too.
// The URL is resolved the same way the runtime resolves the endpoint it calls.
export function isComposioServer(connection: ToolConnection): boolean {
  if (connection.transport !== "mcp_remote") return false;
  let url: URL;
  try {
    url = new URL(remoteEndpoint(connection.config ?? {}));
  } catch {
    // A connection without a callable endpoint is not a Composio server.
    return false;
  }
  return url.protocol === "https:" && (url.hostname === "composio.dev" || url.hostname.endsWith(".composio.dev"));
}

// A human decision always wins: an open question, a skip, a decline or another
// provider keep the existing behaviour. Only an agent's own withdrawal is ignored.
export function choiceAllowsInstalledComposio(
  latest: { status: string; resolvedByUserId: string | null; resolvedByAgentId: string | null } | undefined,
  answer: string | null,
  composioService: string,
): boolean {
  if (!latest || latest.status === "expired") return true;
  if (latest.status === "cancelled") return !latest.resolvedByUserId && Boolean(latest.resolvedByAgentId);
  return answer === composioService;
}

export function installedComposioInstruction(
  connectionName: string,
  targetName: string,
) {
  return (
    `${targetName} is reached through the installed connection ${JSON.stringify(connectionName)}. ` +
    `Use its Composio tools directly, such as ${COMPOSIO_EXECUTE_TOOL}. ` +
    "Do not ask a provider question and do not call connection_request: no setup or reconnect is needed. " +
    `Access to ${targetName} inside Composio is not verified yet: check it with a read call. If it is not authorized there, tell a person the exact error; do not try to connect it yourself.`
  );
}
