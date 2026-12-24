import type { ConnectorsResponse } from "@harness-studio/shared";

/** What is being connected. Without `url` it is a server that was added already and only needs its sign-in. */
export interface ConnectTarget {
  id: string;
  name: string;
  description?: string;
  url?: string;
  transport?: "streamable-http" | "sse";
  /** "open": no account needed. "token": the service has no sign-in page for apps like this one. */
  access?: "open" | "token";
  /** Where the user makes an access token. */
  tokenUrl?: string;
  tokenHelp?: string;
  /** Whether it was there before; if not, leaving halfway removes it again. */
  added?: boolean;
}

/** What the authorization step needs to know about a connector. */
export function connectTarget(c: ConnectorsResponse["connectors"][number]): ConnectTarget {
  const { id, name, description, url, access, tokenUrl, tokenHelp, added } = c;
  return { id, name, description, url, transport: c.transport as "streamable-http" | "sse", added, ...(access !== undefined ? { access } : {}), ...(tokenUrl !== undefined ? { tokenUrl } : {}), ...(tokenHelp !== undefined ? { tokenHelp } : {}) };
}
