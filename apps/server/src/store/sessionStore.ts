import {
  type AgentRole,
  type Capability,
  type ChatMessage,
  type ConnectorDescriptor,
  DEFAULT_SESSION_ACCESS_POLICY,
  type MemoryBinding,
  type PinnedArtifact,
  type Session,
  type SessionAccessPolicy,
  type SessionConfigMeta,
  type SubagentStatus,
  type UpdateSessionRequest,
  type UserIdentity,
} from "@tangent/shared/contracts.ts";

/** The access policy a new session is written with. */
export function initialAccessPolicy(
  input: CreateSessionParams,
): SessionAccessPolicy {
  return input.accessPolicy ?? DEFAULT_SESSION_ACCESS_POLICY;
}

/**
 * Folds an {@link UpdateSessionRequest} over the stored session, leaving an
 * omitted field untouched. Shared by both store implementations so the merge
 * rules (and their `tags` handling) live in one place.
 */
export function applySessionUpdate(
  existing: Session,
  input: UpdateSessionRequest,
): Session {
  return {
    ...existing,
    name: input.name?.trim() || existing.name,
    archived: input.archived ?? existing.archived,
    accessPolicy: input.accessPolicy ?? existing.accessPolicy,
    tags: input.tags ?? existing.tags,
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Persisted lifecycle status of a session agent — the same set as the wire
 * {@link SubagentStatus}, deliberately. Nothing is collapsed on the way to the
 * database any more: "finished its task" and "was terminated" are different
 * facts, and discarding one of them at every restart is what made a
 * participant's lifecycle unreadable as history.
 */
export type SessionAgentStatus = SubagentStatus;

/**
 * Input accepted by {@link SessionStore.createSession}: the public wire request
 * plus the server-resolved {@link UserIdentity} (from the creator's Oktasso JWT),
 * which is never part of the client-supplied body.
 */
export interface CreateSessionParams {
  name?: string;
  user?: UserIdentity;
  /**
   * Session-scoped environment variables injected into every locally-spawned
   * agent process. Persisted server-side only, never exposed on the wire
   * {@link Session}.
   */
  env?: Record<string, string>;
  /** Selector tags (e.g. `projectId:<GUID>`) to route selector-scoped hosts. */
  tags?: string[];
  /** The session's resolved memory binding (bundle default or create override). */
  memory?: MemoryBinding;
  /**
   * Who may access the session from the moment it exists. Defaults to
   * {@link DEFAULT_SESSION_ACCESS_POLICY}.
   */
  accessPolicy?: SessionAccessPolicy;
}

/**
 * A persisted agent in a session's roster (the orchestrating Prime plus every
 * sub-agent it spawned), durable across restarts. Distinct from the wire
 * {@link import("@tangent/shared/contracts.ts").SubagentInfo} so it can also carry
 * Prime and server-side fields (purpose, model, thinking depth).
 */
export interface SessionAgent {
  id: string;
  sessionId: string;
  role: AgentRole;
  name: string;
  /**
   * The capabilities this participant holds, derived from `role`. Prime carries
   * `orchestrator`; a sub-agent carries none. Authority reads this rather than
   * comparing the id to a reserved constant.
   */
  capabilities: Capability[];
  /** The agent's task/description, when known. */
  purpose?: string;
  status: SessionAgentStatus;
  model?: string;
  thinkingDepth?: string;
  /** Template the agent was spawned from, if any. */
  template?: string;
  /** Tool allowlist the sub-agent was spawned with (for a faithful revive). */
  tools?: string[];
  /** The sub-agent's resolved appended system prompt (for a faithful revive). */
  systemPrompt?: string;
  /** Whether the sub-agent's replies auto-relay back to Prime. Defaults true. */
  autoRelayToPrime?: boolean;
  /**
   * Set once a user dismissed this finished sub-agent; the roster stops listing
   * it, but the row stays so its transcript keeps its attributions.
   */
  dismissedAt?: string;
  /** The connector that runs the agent. */
  connector: ConnectorDescriptor;
  /**
   * The Conversation this agent posts into as its home thread. A fresh id for an
   * agent created after 2.4 (so a Conversation id no longer names an agent); the
   * agent's own id for a legacy row, whose JSONL log is named that way and stays
   * valid because the `conversations` table maps it. Resolved from that table on
   * read, falling back to {@link SessionAgent.id}.
   */
  homeConversationId: string;
  createdAt: string;
}

/** Fields accepted when recording (upserting) a session agent. */
export interface RecordAgentInput {
  id: string;
  role: AgentRole;
  name: string;
  purpose?: string;
  /** Defaults to `"active"`. */
  status?: SessionAgentStatus;
  model?: string;
  thinkingDepth?: string;
  template?: string;
  /** Tool allowlist the sub-agent was spawned with (for a faithful revive). */
  tools?: string[];
  /** The sub-agent's resolved appended system prompt (for a faithful revive). */
  systemPrompt?: string;
  /** Whether the sub-agent's replies auto-relay back to Prime. Defaults true. */
  autoRelayToPrime?: boolean;
  /** The connector running the agent; omitted leaves the stored one in place. */
  connector?: ConnectorDescriptor;
  /**
   * The Conversation id to mint for this agent's home thread. Supplied by a
   * spawner that mints the id up front (so its roster update and the subscribe
   * that follows carry it); omitted for Prime and legacy revives, where the
   * store resolves-or-mints the mapping itself.
   */
  homeConversationId?: string;
}

/**
 * Storage abstraction for sessions and their chat history.
 *
 * Metadata (sessions, pinned assets, the agent roster) lives in SQLite; chat
 * history lives as per-conversation JSONL files on disk. Everything depends on
 * this interface so the implementation can be swapped without touching the
 * routes or socket handlers.
 */
export interface SessionStore {
  listSessions(): Promise<Session[]>;
  getSession(id: string): Promise<Session | undefined>;
  createSession(input: CreateSessionParams): Promise<Session>;
  updateSession(
    id: string,
    input: UpdateSessionRequest,
  ): Promise<Session | undefined>;
  /** Records the Configuration Bundle a session was created from. */
  attachConfig(
    id: string,
    config: SessionConfigMeta,
  ): Promise<Session | undefined>;
  /**
   * The session's server-only environment variables, injected into agent
   * spawns. Separate from {@link getSession} because they are never part of the
   * wire {@link Session}.
   */
  getSessionEnv(id: string): Promise<Record<string, string> | undefined>;
  /**
   * The session's resolved {@link MemoryBinding}, or `undefined` when none was
   * set (the memory resolver then falls back to the SimpleMD-only default).
   * Server-only, like {@link getSessionEnv}.
   */
  getSessionMemory(id: string): Promise<MemoryBinding | undefined>;
  /** Persists (or, with `undefined`, clears) the session's memory binding. */
  setSessionMemory(
    id: string,
    memory: MemoryBinding | undefined,
  ): Promise<void>;
  /**
   * A session's selector tags, read synchronously so the remote gateway's
   * hot-path routing can match a selector-scoped host without awaiting. Returns
   * an empty array for an unknown session or one with no tags.
   */
  selectorsOf(id: string): string[];
  deleteSession(id: string): Promise<boolean>;

  getMessages(sessionId: string): Promise<ChatMessage[]>;
  /**
   * One Conversation's messages, in `seq` order. The per-Conversation read the
   * room-per-Conversation transport uses to seed a single thread's history on
   * subscribe, rather than merging the whole session's transcript.
   */
  getConversationMessages(
    sessionId: string,
    conversationId: string,
  ): Promise<ChatMessage[]>;
  appendMessage(message: ChatMessage): Promise<void>;
  /**
   * Allocates the next `seq` in a Conversation. The single allocator: {@link
   * appendMessage} persists whatever it is handed, and `ChatMessage.seq` is
   * required, so no writer can skip this. Monotonic but not gap-free — a
   * streamed turn reserves its `seq` before its content exists, and a stream
   * that fails leaves the number spent.
   */
  nextSeq(sessionId: string, conversationId: string): Promise<number>;

  /** Returns the session's pinned artifacts, oldest first. */
  getArtifacts(sessionId: string): Promise<PinnedArtifact[]>;
  /**
   * Pins an artifact (deduped by `path`) and returns the updated list. Re-pinning
   * an existing `path` refreshes its title without creating a duplicate.
   */
  pinArtifact(
    sessionId: string,
    artifact: { path: string; title: string },
  ): Promise<PinnedArtifact[]>;
  /** Unpins an artifact by `path` and returns the updated list. */
  unpinArtifact(sessionId: string, path: string): Promise<PinnedArtifact[]>;

  /**
   * Records (upserts) an agent in a session's roster, keyed by `(sessionId,
   * id)`. Re-recording a known agent refreshes its mutable fields.
   */
  recordAgent(
    sessionId: string,
    agent: RecordAgentInput,
  ): Promise<SessionAgent>;
  /** Flips an agent's status (e.g. `active` -> `killed`). No-op if unknown. */
  setAgentStatus(
    sessionId: string,
    agentId: string,
    status: SessionAgentStatus,
  ): Promise<void>;
  /** Stamps an agent's `dismissedAt`. No-op if unknown. */
  dismissAgent(sessionId: string, agentId: string): Promise<void>;
  /** Lists a session's agents (Prime first), oldest first. */
  listAgents(sessionId: string): Promise<SessionAgent[]>;
  /**
   * Marks every `active` sub-agent row `detached`, returning how many changed.
   * Run once at boot: no process outlives the server, so such a row is a claim
   * about a participant that no longer exists. Terminal rows are history and
   * Prime rows belong to {@link
   * import("../pi/piAgentManager.ts").PiAgentManager.ensure}, so both are left
   * alone.
   */
  detachActiveSubagents(): Promise<number>;
  /**
   * Resyncs every agent row's presence from its status, returning how many
   * changed. Corrects rows persisted before terminal statuses stopped reading as
   * `connected`: a `completed` / `killed` / `error`ed agent kept for its
   * transcript attributions must no longer show as present. Run at boot, after
   * {@link detachActiveSubagents}, so an active-but-dead row has already been
   * detached before its presence is reconciled.
   */
  syncAgentPresence(): Promise<number>;
  /**
   * Every sub-agent row hosted by one remote environment, across sessions, so a
   * reconnecting environment can have its roster replayed. Rows written before
   * the connector columns existed carry no environment id and never match.
   */
  listAgentsForEnvironment(environmentId: string): Promise<SessionAgent[]>;

  /** Records that `userKey` viewed `sessionId` at `at` (ISO-8601), upserting. */
  markViewed(sessionId: string, userKey: string, at: string): Promise<void>;
  /** Returns `sessionId -> lastViewedAt` for everything `userKey` has opened. */
  getLastViewedMap(userKey: string): Promise<Map<string, string>>;
}
