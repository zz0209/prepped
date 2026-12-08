// Personal access tokens for coding agents (docs/AGENT_INTERFACE.md, server/agent-tokens.ts). Every token reads; `write`
// adds creating, changing and deleting; `paid` adds requests that spend the account's credits.
export const AGENT_SCOPES = ['read', 'write', 'paid'] as const;
export type AgentScope = typeof AGENT_SCOPES[number];

/**
 * Per-meeting and per-group visibility boundary for connected AI agents (docs/MCP_ARCHITECTURE_AND_SECURITY.md).
 * - `full` (default): agents with read/write scopes can search, read records, and manage this meeting/group.
 * - `summary_only`: agents see metadata and structured notes only; raw transcripts, recordings, answers, and attached
 *   documents are withheld.
 * - `hidden`: completely invisible to all connected agents and MCP servers across list, search, and direct ID lookups.
 */
export const AGENT_ACCESS_LEVELS = ['full', 'summary_only', 'hidden'] as const;
export type AgentAccessLevel = typeof AGENT_ACCESS_LEVELS[number];

/**
 * Optional per-connection data boundary policy attached to an agent token (`agent_tokens.policy`).
 * Lets a user keep high freedom for trusted personal agents while confining external/cloud agents to specific groups,
 * meeting types, summary-only views, or local-only connections.
 */
export type AgentTokenPolicy = {
  /** Caps what this token may read even on `full` meetings (`summary_only` strips raw transcripts & documents). */
  maxAccess?: 'full' | 'summary_only';
  /** When non-null, this token may only access meetings belonging to these group IDs (and those groups themselves). */
  allowedGroups?: string[] | null;
  /** When non-null, this token may only access meetings/groups of these modes (e.g. ['interview']). */
  allowedTypes?: string[] | null;
  /** When false, this token is rejected on the online remote `/mcp` endpoint (local desktop / direct LAN only). */
  allowRemote?: boolean;
};

// How long a new token lasts, in days; null never ends.
export const AGENT_TOKEN_DAYS = [30, 90, 365, null] as const;
export type AgentTokenDays = typeof AGENT_TOKEN_DAYS[number];
export const DEFAULT_AGENT_TOKEN_DAYS: AgentTokenDays = 90;

// `prepped_` and 32 random bytes in base64url. The prefix lets secret scanners and the service tell it from a sign-in.
export const AGENT_TOKEN_PREFIX = 'prepped_';
export const AGENT_TOKEN_PATTERN = /^prepped_[A-Za-z0-9_-]{43}$/;
export const AGENT_BEARER_PATTERN = /^Bearer prepped_[A-Za-z0-9_-]{43}$/;

export type AgentTokenSummary = {
  connectionCode: string;
  id: string; name: string; hint: string; scopes: AgentScope[];
  createdAt: string; expiresAt: string | null; lastUsedAt: string | null; lastUsedBy: string | null;
  /** The tool it is for (shared/agent-clients.ts), null when not known. */
  client: string | null;
  /** Optional data boundary policy restricting what this token can see (null/omitted means unrestricted non-hidden). */
  policy?: AgentTokenPolicy | null;
};

export type AgentAccessAuditEntry = {
  connectionCode: string;
  id: string;
  tokenId: string;
  tokenName: string;
  client: string | null;
  action: string;
  resourceKind: 'meeting' | 'group' | 'document' | 'recording' | 'search';
  resourceId: string | null;
  resourceTitle: string | null;
  viaRemote: boolean;
  createdAt: string;
};
