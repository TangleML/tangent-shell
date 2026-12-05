import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  type AgentActivity,
  capabilitiesForRole,
  type MessageDelivery,
  RESTORABLE_STATUSES,
  type Run,
  type RunId,
  type RunIngress,
  type SessionRunStatus,
  type SessionStatusPayload,
  type SubagentInfo,
  type SubagentStatus,
  type ThinkingLevel,
  type UserIdentity,
} from "@tangent/shared/contracts.ts";

import {
  INTERNAL_URL,
  PI_BIN,
  PI_DEBUG,
  PI_MODEL,
  PI_PROVIDER,
  PI_PROXY_URL,
  PI_THINKING,
  UPLOADS_DIRNAME,
} from "../config.ts";
import { piCredential } from "../connectors/credentials.ts";
import type {
  MemoryResolver,
  MemorySpawnPlan,
  ResolvedMemory,
} from "../memory/resolver.ts";
import {
  catalogSpawnEnv,
  resolveCatalogModel,
  resolveCatalogThinking,
  withoutCatalogCredentials,
} from "../modelCatalog.ts";
import type {
  RunRegistry,
  SettledStatus,
  Settlement,
} from "../runs/runRegistry.ts";
import type { SessionAgent } from "../store/sessionStore.ts";
import type { UsageStore } from "../store/usageStore.ts";
import {
  type AgentConfig,
  getPrimeAgentConfig,
  parseThinkingLevel,
  type ResolvedSessionConfig,
  resolveSubagentConfig,
  SESSION_RECALL_TOOLS,
  type SubagentSpawnRequest,
} from "./agentConfig.ts";
import { loadInstalledConfig } from "./config/bundleLoader.ts";
import type { HostResourcePreamble } from "./hostResourcePreamble.ts";
import {
  type LaunchDebugInput,
  type LaunchPromptPart,
  type LaunchResourceGroup,
  writeLaunchDebug,
} from "./launchDebug.ts";
import { sessionRecallPreamble } from "./sessionRecallPreamble.ts";
import {
  type AgentDescriptor,
  type AgentEvent,
  type AgentProcess,
  type AssistantDelta,
  type ConversationEventSink,
  type OutgoingPrompt,
  type PiStdoutEvent,
  PRIME_AGENT_ID,
  type PromptPlacement,
  type PromptSubmission,
  type SentPrompt,
  type SessionAgents,
} from "./types.ts";
import {
  assistantTextFromMessage,
  attachJsonlReader,
  isAssistantRole,
  MEMORY_EXTENSION,
  ORCHESTRATOR_EXTENSION,
  parsePiEvent,
  PROXY_PROVIDER_EXTENSION,
  readDelta,
  REMOTE_TOOLS_EXTENSION,
  RESOURCES_EXTENSION,
  SESSION_EXTENSION,
  SESSION_RECALL_EXTENSION,
  toDescriptor,
  toolActivityLabel,
  toSubagentInfo,
  TRIGGERS_EXTENSION,
  usageFromMessage,
} from "./utils.ts";

// Re-exported so existing consumers (sockets, routes, index) keep importing
// these from `piAgentManager.ts` even though they now live in `types.ts`.
export { PRIME_AGENT_ID };
export type {
  AgentDescriptor,
  AgentEvent,
  AgentEventHandler,
  AgentMessageHandler,
  ConversationEventSink,
  SubagentUpdateHandler,
} from "./types.ts";

/** How many sessions with no agent running are remembered as having ended. */
export const MAX_REMEMBERED_ENDS = 500;
/**
 * Supervisor retry budget for auto-respawning a crashed Pi process. At most
 * {@link MAX_RESTARTS} respawns are attempted within a rolling
 * {@link RESTART_WINDOW_MS} window (a healthy process that survives past the
 * window resets the count); each attempt waits the matching
 * {@link RESTART_BACKOFF_MS} entry (the last value repeats for further attempts).
 */
const MAX_RESTARTS = 3;
const RESTART_WINDOW_MS = 60_000;
const RESTART_BACKOFF_MS = [1_000, 2_000, 4_000];
const UNKNOWN_PROVIDER_ERROR = /Unknown provider "/;

const RESUME_NOTICE =
  "[Tangent: your process was restarted, so this session's earlier messages are " +
  "not in your context. Before you respond, recover them with `read_memory` and " +
  '`read_room`, as described under "Resuming a session".]';

/** Shared arguments passed to each per-event-type handler in the dispatch table. */
interface EventContext {
  sessionId: string;
  agent: AgentProcess;
  descriptor: AgentDescriptor;
  event: PiStdoutEvent;
}

/**
 * Bundle-supplied capabilities applied to every agent in a session via repeated
 * Pi flags: `--skill`, `--prompt-template`, and extra `--extension`.
 */
interface SpawnExtras {
  skillPaths: string[];
  workflowPaths: string[];
  extensionPaths: string[];
}

/**
 * Joins an agent's base appended system prompt with extra spawn-time preambles
 * (e.g. the current user and the per-session memory), so every agent starts each
 * session aware of that standing context. Empty preambles are dropped.
 */
/** The spawn env's capability list: the role's capabilities, comma-separated. */
function capabilities(role: AgentDescriptor["role"]): string {
  return capabilitiesForRole(role).join(",");
}

/** How a session's latest Run ended, as the lobby reports it. */
interface LastEnd {
  endedAt: string;
  /** A Run failed in this stretch of work. */
  failed: boolean;
  /** Nothing else in the session was still running when it ended. */
  stretchOver: boolean;
}

/** Whether two lobby statuses would tell a list view the same thing. */
function sameStatus(a: SessionStatusPayload, b: SessionStatusPayload): boolean {
  return (
    a.status === b.status && a.failed === b.failed && a.endedAt === b.endedAt
  );
}

function appendPreambles(config: AgentConfig, preambles: string[]): string {
  const extras = preambles.map((preamble) => preamble.trim()).filter(Boolean);
  if (extras.length === 0) return config.appendSystemPrompt;
  return [config.appendSystemPrompt, ...extras].join("\n\n");
}

/**
 * Builds the `## Current user` preamble appended to every agent's system prompt
 * so it knows who it's helping. Returns an empty string for unauthenticated
 * sessions so {@link appendPreambles} drops it.
 */
function buildUserPreamble(user: UserIdentity | undefined): string {
  if (!user) return "";

  const fullName = [user.first_name, user.last_name]
    .filter(Boolean)
    .join(" ")
    .trim();
  const who = fullName ? `${fullName} (${user.email})` : user.email;

  const lines = ["## Current user", "", `You are assisting ${who}.`];
  if (user.first_name) {
    lines.push(
      `Address them by their first name (${user.first_name}) when it reads naturally.`,
    );
  }
  lines.push(
    `Use their email (${user.email}) as the user id when constructing Tangle API requests (filters, annotations, attribution).`,
    "Do not ask the user to identify themselves.",
  );
  return lines.join("\n");
}

/**
 * Result of {@link PiAgentManager.spawnSubagent}: the wire {@link SubagentInfo}
 * plus the resolved spawn details a caller needs to persist for a faithful
 * revive (the full tool allowlist, the appended system prompt, and whether the
 * sub-agent's replies auto-relay back to Prime).
 */
export interface SpawnedSubagent {
  info: SubagentInfo;
  /** Resolved tool allowlist the process was spawned with. */
  tools: string[];
  /** Resolved appended system prompt the process was spawned with. */
  systemPrompt: string;
  /** Whether the sub-agent's finalized replies auto-relay back to Prime. */
  autoRelayToPrime: boolean;
}

/** A sub-agent a bundle reload respawned, with the spawn details to re-persist. */
export interface ReloadedSubagent {
  info: SubagentInfo;
  tools: string[];
  systemPrompt: string;
}

/** What {@link PiAgentManager.reloadSession} did to a session's live agents. */
export interface SessionReload {
  primeRestarted: boolean;
  respawned: ReloadedSubagent[];
  /** Template sub-agents stopped because the new bundle dropped their template. */
  stopped: { id: string; name: string; template?: string }[];
}

/** A session's bundle-reload window (see {@link PiAgentManager.beginMaintenance}). */
interface Maintenance {
  held: SendToAgentOptions[];
  done: Promise<void>;
  release: () => void;
}

/** Raised for work refused while a session's bundle is being reloaded. */
export class SessionMaintenanceError extends Error {
  constructor(sessionId: string) {
    super(`Session ${sessionId} is reloading its bundle; retry shortly.`);
    this.name = "SessionMaintenanceError";
  }
}

/** One message to deliver to one agent's stdin. */
export interface SendToAgentOptions {
  sessionId: string;
  agentId: string;
  text: string;
  /** Whether a mid-run message steers or queues. Defaults to `auto`. */
  delivery?: MessageDelivery;
  /** What the message counts as if it opens a Run. Defaults to `reaction`. */
  ingress?: RunIngress;
  /** The human whose message this is, when it came from a person; stamped on the
   * Run this opens so remote tools route to their host. */
  audienceParticipantId?: string;
  /** The Message this delivers; its placement is reported under this id. */
  messageId?: string;
}

/** A session's selector tags, read synchronously at spawn. */
export type SessionSelectors = (sessionId: string) => string[];

/**
 * Who a spawn is for: the session (also handed to Pi as its session id, so
 * pi-memory stamps entries with it) and whether the agent gets the
 * cross-session recall tools.
 */
interface SpawnGrant {
  sessionId: string;
  recall: boolean;
}

/** A requested model/thinking change; either field may be omitted to keep it. */
export interface AgentModelSelection {
  model?: string;
  thinkingDepth?: ThinkingLevel;
}

/**
 * Returns a copy of `config` with the selection's model/thinking applied. An
 * `undefined` field leaves the existing value untouched, so a change can target
 * just the model or just the thinking depth.
 */
function withModelSelection(
  config: AgentConfig,
  selection: AgentModelSelection | undefined,
): AgentConfig {
  if (!selection) return config;
  return {
    ...config,
    model: selection.model ?? config.model,
    thinkingDepth: selection.thinkingDepth ?? config.thinkingDepth,
  };
}

/**
 * The new bundle default with any user model/thinking override carried over: a
 * field that differs from what the previous bundle resolved to was chosen by
 * the user, so it survives; an untouched one follows the new bundle.
 */
function carryOverrides(
  current: AgentConfig,
  previousDefault: AgentConfig,
  nextDefault: AgentConfig,
): AgentConfig {
  return withModelSelection(nextDefault, {
    model: current.model !== previousDefault.model ? current.model : undefined,
    thinkingDepth:
      current.thinkingDepth !== previousDefault.thinkingDepth
        ? current.thinkingDepth
        : undefined,
  });
}

/** A template sub-agent's config as a session config's templates resolve it. */
function templateConfig(
  agent: AgentProcess,
  config: ResolvedSessionConfig | undefined,
): AgentConfig {
  return resolveSubagentConfig(
    {
      name: agent.name,
      template: agent.template,
      autoRelayToPrime: agent.autoRelayToPrime,
    },
    { templates: config?.templates, defaults: config?.subagentDefaults },
  );
}

/** Effective provider/model/thinking for a spawn, with server-default fallback. */
interface ModelArgs {
  provider: string;
  model: string;
  thinking: string;
}

/**
 * Splits a selected model id into provider + model. A `provider/id` value
 * carries its own provider; a bare id keeps the server default provider, and an
 * empty/unset value falls back to the server default model.
 */
function splitModel(selected: string | undefined): {
  provider: string;
  model: string;
} {
  if (selected && selected.includes("/")) {
    const slash = selected.indexOf("/");
    return {
      provider: selected.slice(0, slash),
      model: selected.slice(slash + 1),
    };
  }
  return { provider: PI_PROVIDER, model: selected || PI_MODEL };
}

/**
 * Resolves an agent's effective `--provider`/`--model`/`--thinking`, falling
 * back to the server defaults ({@link PI_MODEL} / {@link PI_THINKING}).
 */
function resolveModelArgs(config: AgentConfig): ModelArgs {
  const selected = config.model?.trim();
  const { provider, model } = splitModel(resolveCatalogModel(selected));
  return {
    provider,
    model,
    thinking: resolveCatalogThinking(
      selected,
      config.thinkingDepth ?? PI_THINKING,
    ),
  };
}

/**
 * Built-in extensions loaded into every Pi process, in order. The orchestrator
 * gives Prime its sub-agent tools; the proxy-provider registers Pi's providers
 * against the LLM proxy (required without an auto-discovered `~/.pi/agent`
 * config); memory registers read/remember; resources registers read_resources;
 * triggers gives Prime its create/list/enable/disable/delete trigger tools;
 * session gives Prime rename_session; remote-tools gives every agent the
 * list_remote_tools/call_remote_tool dispatcher plus list_environments.
 */
const BUILTIN_EXTENSIONS = [
  ORCHESTRATOR_EXTENSION,
  PROXY_PROVIDER_EXTENSION,
  MEMORY_EXTENSION,
  RESOURCES_EXTENSION,
  TRIGGERS_EXTENSION,
  SESSION_EXTENSION,
  REMOTE_TOOLS_EXTENSION,
];

/** A no-op spawn plan, used when a session resolved no pluggable-memory extras. */
const EMPTY_MEMORY_PLAN: MemorySpawnPlan = {
  env: {},
  extensionPaths: [],
  allowlistTools: [],
  deniedTools: [],
};

/**
 * The deduped `--tools` allowlist. Memory tools are granted at spawn from the
 * resolved memory (not baked into the static allowlist), so a pi-memory-bound
 * session gets that backend's tools in addition to the always-on SimpleMD tools.
 * Memory tools the role may not use are dropped even when a spawn request or
 * template lists them, and the recall tools are present only when `recall`
 * grants them.
 */
function spawnToolList(
  config: AgentConfig,
  memory: MemorySpawnPlan,
  recall: boolean,
): string[] {
  const denied = new Set(memory.deniedTools);
  const tools = new Set([
    ...config.tools.filter((name) => !denied.has(name)),
    ...memory.allowlistTools,
    ...(recall ? SESSION_RECALL_TOOLS : []),
  ]);
  if (!recall) {
    for (const name of SESSION_RECALL_TOOLS) tools.delete(name);
  }
  return [...tools];
}

/**
 * The repeated resource flags for a spawn: the always-on built-in extensions,
 * the bundle's skills/workflows/extensions (shared by every agent in the
 * session), and the resolved memory's extra extensions (e.g. the pi-memory pkg).
 */
function resourceFlagArgs(
  extras: SpawnExtras,
  memory: MemorySpawnPlan,
): string[] {
  const flagged: Array<[string, string[]]> = [
    ["--skill", extras.skillPaths],
    ["--prompt-template", extras.workflowPaths],
    ["--extension", extras.extensionPaths],
    ["--extension", memory.extensionPaths],
  ];
  const args: string[] = [];
  for (const extension of BUILTIN_EXTENSIONS)
    args.push("--extension", extension);
  for (const [flag, paths] of flagged) {
    for (const value of paths) args.push(flag, value);
  }
  return args;
}

/**
 * Builds the `pi --mode rpc` CLI args for an agent process. The appended system
 * prompt is passed as a file path (not inline text): it embeds the unbounded
 * memory and host-resource preambles, and an oversized inline argument trips the
 * kernel's `E2BIG` limit. Pi reads `--append-system-prompt` file contents when
 * the value is an existing path. Omitted when there is nothing to append.
 */
function buildPiArgs(
  config: AgentConfig,
  extras: SpawnExtras,
  appendPromptSource: string | undefined,
  memoryPlan: MemorySpawnPlan | undefined,
  grant: SpawnGrant,
): string[] {
  const { provider, model, thinking } = resolveModelArgs(config);
  const memory = memoryPlan ?? EMPTY_MEMORY_PLAN;
  const tools = spawnToolList(config, memory, grant.recall);
  const args = [
    "--mode",
    "rpc",
    "--no-session",
    "--session-id",
    grant.sessionId,
    // Disable Pi's skill auto-discovery (~/.pi/agent/skills, project .pi/skills)
    // so only bundle-provided --skill paths load. Matches the container where
    // HOME=/tmp leaves nothing to discover.
    "--no-skills",
    "--provider",
    provider,
    "--model",
    model,
    "--thinking",
    thinking,
    "--tools",
    tools.join(","),
  ];

  if (appendPromptSource)
    args.push("--append-system-prompt", appendPromptSource);

  args.push(...resourceFlagArgs(extras, memory));
  if (grant.recall) args.push("--extension", SESSION_RECALL_EXTENSION);
  return args;
}

/**
 * Whether a native provider key is set, meaning the proxy-provider extension
 * runs in direct mode and targets a provider's public API rather than a gateway.
 */
function hasDirectProviderKey(): boolean {
  return Boolean(
    process.env.OPENAI_API_KEY ||
    process.env.ANTHROPIC_API_KEY ||
    process.env.GEMINI_API_KEY ||
    process.env.GOOGLE_API_KEY ||
    process.env.GROQ_API_KEY ||
    process.env.XAI_API_KEY,
  );
}

/**
 * Warns once-per-spawn when Pi has no usable LLM credentials. In direct mode the
 * gateway env vars are irrelevant, so their absence is not worth warning about.
 */
function warnMissingProxyEnv(): void {
  if (hasDirectProviderKey()) return;

  if (!process.env.PI_PROXY_API_KEY) {
    console.warn(
      "[pi] No LLM credentials found: set a provider key (e.g. OPENAI_API_KEY or " +
        "ANTHROPIC_API_KEY) to use a provider directly, or PI_PROXY_API_KEY to use " +
        "an LLM gateway. Without one, Pi cannot reach a model.",
    );
  }
  if (!process.env.PI_PROXY_URL) {
    console.warn(
      "[pi] PI_PROXY_URL is not set. Set it to point Pi at an LLM gateway, " +
        "or set a provider key for direct access.",
    );
  }
}

/**
 * Resolves the config a (re)spawn should use: a caller-supplied config wins
 * (fresh install), then the session's already-captured config, and finally —
 * on a revive where neither is present — the bundle re-resolved from the
 * installed `.tangent/` tree on disk. `undefined` (a plain session) lets the
 * caller fall back to the global default.
 */
function resolveEffectiveConfig(
  config: ResolvedSessionConfig | undefined,
  existing: SessionAgents | undefined,
  rootPath: string,
): ResolvedSessionConfig | undefined {
  if (config) return config;
  if (existing?.config) return existing.config;
  try {
    return loadInstalledConfig(rootPath);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    console.warn(
      `[pi] failed to load installed bundle config for "${rootPath}"; using default config. ${message}`,
    );
    return undefined;
  }
}

/**
 * Backfills a session record's standing fields on a later (re)spawn: the
 * persisted user, bundle config, or env captured once and never overwritten, so
 * a revive that recovers them fills a record that predates them.
 */
function backfillSessionRecord(
  record: SessionAgents,
  values: {
    config: ResolvedSessionConfig | undefined;
    user: UserIdentity | undefined;
    env: Record<string, string> | undefined;
  },
): void {
  record.user ??= values.user;
  record.config ??= values.config;
  record.env ??= values.env;
}

/**
 * Caller-supplied inputs for a Prime spawn (see {@link PiAgentManager.ensure}).
 * Concurrent `ensure` calls for one session share the first caller's options.
 */
export interface PrimeSpawnOptions {
  config?: ResolvedSessionConfig;
  primeOverride?: AgentModelSelection;
  user?: UserIdentity;
  /** Prime's home Conversation; defaults to Prime's own id. */
  homeConversationId?: string;
  env?: Record<string, string>;
}

/**
 * A persisted roster row is eligible for revive when it is a sub-agent (Prime is
 * handled by {@link PiAgentManager.ensure}) that is not terminal and isn't
 * already live in the in-memory roster, so a reconnect won't double-spawn it.
 * `detached` is the ordinary pre-revive state — the boot reconciliation puts
 * every stale row there — so excluding it would stop revive working at all.
 *
 * Which transport a row belongs to is not asked here: {@link
 * import("../connectors/connectorRegistry.ts").ConnectorRegistry.revive} routes
 * each row to its own connector, so only rows this manager owns arrive.
 */
function canReviveSubagent(
  session: SessionAgents,
  agent: SessionAgent,
): boolean {
  if (agent.role !== "subagent") return false;
  if (!RESTORABLE_STATUSES.includes(agent.status)) return false;
  return !session.agents.has(agent.id);
}

/**
 * Process-sensitive env keys a session may never set: these alter how the
 * spawned binary (or its interpreters) load code or resolve paths, so letting a
 * caller inject them is effectively remote code execution on the host.
 */
const UNSAFE_ENV_KEYS = new Set([
  "PATH",
  "NODE_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "BASH_ENV",
  "ENV",
  "IFS",
  "PYTHONPATH",
  "PYTHONSTARTUP",
]);

/**
 * Drops keys a session must not control before its env is merged into a spawn:
 * the process-sensitive {@link UNSAFE_ENV_KEYS} and anything in the reserved
 * `TANGENT_*` identity namespace. Safe, host-supplied vars pass through.
 */
function sanitizeSessionEnv(
  env: Record<string, string> | undefined,
): Record<string, string> {
  if (!env) return {};
  return Object.fromEntries(
    Object.entries(env).filter(
      ([key]) => !UNSAFE_ENV_KEYS.has(key) && !key.startsWith("TANGENT_"),
    ),
  );
}

/** Per-spawn values a session env placeholder may expand to. */
interface PlaceholderContext {
  rootPath: string;
}

/**
 * Session env placeholders. Each entry maps a `{{name}}` token to a resolver
 * over the per-spawn {@link PlaceholderContext}. Add a new placeholder by adding
 * one entry; the expansion logic and call sites need no change.
 */
const ENV_PLACEHOLDERS: Record<string, (ctx: PlaceholderContext) => string> = {
  workspacePath: (ctx) => ctx.rootPath,
  uploadsPath: (ctx) => path.join(ctx.rootPath, UPLOADS_DIRNAME),
};

/**
 * Expands `{{name}}` placeholders in sanitized env values against the spawn
 * context. Each registered token is globally replaced (repeated tokens in one
 * value all expand); unknown `{{...}}` tokens and keys are left untouched.
 */
function expandEnvPlaceholders(
  env: Record<string, string>,
  ctx: PlaceholderContext,
): Record<string, string> {
  const entries = Object.entries(ENV_PLACEHOLDERS);
  return Object.fromEntries(
    Object.entries(env).map(([key, value]) => {
      const expanded = entries.reduce(
        (acc, [name, resolve]) => acc.split(`{{${name}}}`).join(resolve(ctx)),
        value,
      );
      return [key, expanded];
    }),
  );
}

/** Drops pi-memory's `PI_MEMORY_*` knobs from an inherited env. */
function withoutMemoryEnv<T extends string | undefined>(
  env: Record<string, T>,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(env).filter(([key]) => !key.startsWith("PI_MEMORY_")),
  );
}

/**
 * The environment a spawned Pi process inherits, tagging it with its session.
 * The session-scoped `env` is sanitized ({@link sanitizeSessionEnv} strips
 * process-sensitive keys like `PATH`/`NODE_OPTIONS` and the reserved `TANGENT_*`
 * namespace), has its `{{...}}` placeholders expanded ({@link
 * expandEnvPlaceholders}), and is spread first, so the reserved identity and
 * credential keys that follow always win. A host can add safe vars but never
 * clobber the internal ones or hijack process loading. When the resolved memory
 * pins env, memory-owned keys inherited from the server or the session are
 * dropped so only the binding configures the store.
 */
function spawnEnv(
  grant: SpawnGrant,
  descriptor: AgentDescriptor,
  ctx: PlaceholderContext,
  sessionEnv?: Record<string, string>,
  memoryEnv?: Record<string, string>,
): NodeJS.ProcessEnv {
  const pinsMemory = Object.keys(memoryEnv ?? {}).length > 0;
  const session = expandEnvPlaceholders(sanitizeSessionEnv(sessionEnv), ctx);
  return {
    ...withoutCatalogCredentials(
      pinsMemory ? withoutMemoryEnv(process.env) : process.env,
    ),
    ...(pinsMemory ? withoutMemoryEnv(session) : session),
    ...(memoryEnv ?? {}),
    ...catalogSpawnEnv(),
    TANGENT_SESSION_ID: grant.sessionId,
    TANGENT_AGENT_ID: descriptor.agentId,
    TANGENT_AGENT_ROLE: descriptor.role,
    // Gates the extension's orchestration-tool grant on capability, not role.
    TANGENT_AGENT_CAPABILITIES: capabilities(descriptor.role),
    TANGENT_SESSION_RECALL: grant.recall ? "1" : "0",
    TANGENT_INTERNAL_URL: INTERNAL_URL,
    ...piCredential.spawnEnv(),
  };
}

/**
 * Resolves a sub-agent spawn request against the session's bundle into the
 * effective {@link AgentConfig} and reaction mode (request wins, then the
 * config's own value, then the spawn-time default of relaying to Prime).
 */
function resolveSpawnConfig(
  session: SessionAgents,
  request: SubagentSpawnRequest,
): { config: AgentConfig; autoRelayToPrime: boolean } {
  const config = resolveSubagentConfig(request, {
    templates: session.config?.templates,
    defaults: session.config?.subagentDefaults,
  });
  const autoRelayToPrime =
    request.autoRelayToPrime ?? config.autoRelayToPrime ?? true;
  return { config, autoRelayToPrime };
}

/** Extracts the per-agent {@link SpawnExtras} from a session's bundle config. */
function spawnExtras(config: ResolvedSessionConfig | undefined): SpawnExtras {
  if (!config) {
    return { skillPaths: [], workflowPaths: [], extensionPaths: [] };
  }
  return {
    skillPaths: config.skillPaths,
    workflowPaths: config.workflowPaths,
    extensionPaths: config.extensionPaths,
  };
}

/** Directory holding a session's per-agent append-system-prompt files, kept
 * outside the session workspace (and cleaned up on dispose). */
function promptDir(sessionId: string): string {
  return path.join(tmpdir(), "tangent", "pi-prompts", sessionId);
}

/** Deterministic append-system-prompt file path for an agent, overwritten on
 * every (re)spawn so it never leaks across the agent's lifetime. */
function promptFilePath(sessionId: string, agentId: string): string {
  return path.join(promptDir(sessionId), `${agentId}.md`);
}

/**
 * Materializes an agent's appended system prompt to a file and returns the path
 * to hand to `--append-system-prompt`, so the unbounded prompt is read from disk
 * instead of passed as an argv string that can trip `E2BIG`. Returns `undefined`
 * when there is nothing to append, and falls back to the inline text if the file
 * write fails (preserving the prompt at the cost of the old size risk).
 */
function materializeAppendPrompt(
  sessionId: string,
  agentId: string,
  text: string,
): string | undefined {
  if (!text) return undefined;
  const file = promptFilePath(sessionId, agentId);
  try {
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, text);
    return file;
  } catch (err) {
    console.error(
      `[pi:${sessionId}:${agentId}] failed to write append-system-prompt file; passing inline:`,
      err,
    );
    return text;
  }
}

/** Logs the resolved spawn configuration (with the proxy key masked). */
function logSpawn(
  grant: SpawnGrant,
  descriptor: AgentDescriptor,
  cwd: string,
  config: AgentConfig,
  extras: SpawnExtras,
  appendPromptFile: string | null,
  appendPromptBytes: number,
  memoryPlan: MemorySpawnPlan | undefined,
): void {
  const { provider, model, thinking } = resolveModelArgs(config);
  const memory = memoryPlan ?? EMPTY_MEMORY_PLAN;
  const tools = spawnToolList(config, memory, grant.recall);
  console.log(
    `[pi:${grant.sessionId}:${descriptor.agentId}] spawning`,
    JSON.stringify({
      bin: PI_BIN,
      role: descriptor.role,
      cwd,
      provider,
      model,
      thinking,
      proxyUrl: PI_PROXY_URL ?? null,
      hasProxyApiKey: Boolean(process.env.PI_PROXY_API_KEY),
      tools: tools.join(","),
      skills: extras.skillPaths,
      workflows: extras.workflowPaths,
      extensions: [...extras.extensionPaths, ...memory.extensionPaths],
      memoryEnv: Object.keys(memory.env),
      appendPromptFile,
      appendPromptBytes,
    }),
  );
}

/** The argv and env one Pi child is launched with. */
interface PiLaunch {
  args: string[];
  env: NodeJS.ProcessEnv;
}

/** Everything one spawn resolves before launching its Pi child. */
interface SpawnSpec {
  grant: SpawnGrant;
  descriptor: AgentDescriptor & { template?: string };
  session: SessionAgents;
  config: AgentConfig;
  supervision: { restartCount: number } | undefined;
  extras: SpawnExtras;
  memoryPlan: MemorySpawnPlan | undefined;
  promptParts: LaunchPromptPart[];
  promptText: string;
  promptFile: string | null;
}

/** Materializes the appended prompt and builds the child's argv and env. */
function buildLaunch(spec: SpawnSpec): PiLaunch {
  const { grant, descriptor, session, memoryPlan } = spec;
  const appendPromptSource = materializeAppendPrompt(
    grant.sessionId,
    descriptor.agentId,
    spec.promptText,
  );
  return {
    args: buildPiArgs(
      spec.config,
      spec.extras,
      appendPromptSource,
      memoryPlan,
      grant,
    ),
    env: spawnEnv(
      grant,
      descriptor,
      { rootPath: session.rootPath },
      session.env,
      memoryPlan?.env,
    ),
  };
}

/** The identity and model fields of an agent's {@link LaunchDebugInput}. */
function launchBasics({
  grant,
  descriptor,
  session,
  config,
  supervision,
}: SpawnSpec): Pick<
  LaunchDebugInput,
  | "sessionId"
  | "agentId"
  | "name"
  | "role"
  | "template"
  | "restartCount"
  | "cwd"
  | "bin"
  | "model"
> {
  return {
    sessionId: grant.sessionId,
    agentId: descriptor.agentId,
    name: descriptor.name,
    role: descriptor.role,
    template: descriptor.template,
    restartCount: supervision?.restartCount ?? 0,
    cwd: session.rootPath,
    bin: PI_BIN,
    model: resolveModelArgs(config),
  };
}

function launchTools({ config, grant, memoryPlan }: SpawnSpec): string[] {
  return spawnToolList(config, memoryPlan ?? EMPTY_MEMORY_PLAN, grant.recall);
}

/** The denied tools and memory sources of an agent's {@link LaunchDebugInput}. */
function launchMemory({
  descriptor,
  session,
  memoryPlan,
}: SpawnSpec): Pick<LaunchDebugInput, "deniedTools" | "memorySources"> {
  return {
    deniedTools: memoryPlan?.deniedTools ?? [],
    memorySources: session.resolvedMemory?.sources(descriptor.role) ?? [],
  };
}

/** The spawn's resource paths, grouped by where they come from. */
function launchResources({
  extras,
  memoryPlan,
  grant,
}: SpawnSpec): LaunchResourceGroup[] {
  return [
    { label: "Built-in extensions", paths: BUILTIN_EXTENSIONS },
    { label: "Bundle skills", paths: extras.skillPaths },
    { label: "Bundle workflows", paths: extras.workflowPaths },
    { label: "Bundle extensions", paths: extras.extensionPaths },
    { label: "Memory extensions", paths: memoryPlan?.extensionPaths ?? [] },
    {
      label: "Session recall",
      paths: grant.recall ? [SESSION_RECALL_EXTENSION] : [],
    },
  ];
}

/** Writes the spawn's launch details and always logs where they landed. */
function logLaunchDebug(spec: SpawnSpec, launch: PiLaunch): void {
  const file = writeLaunchDebug({
    ...launchBasics(spec),
    ...launchMemory(spec),
    tools: launchTools(spec),
    args: launch.args,
    env: launch.env,
    baseEnv: process.env,
    resources: launchResources(spec),
    promptParts: [
      { label: "Base prompt", text: spec.config.appendSystemPrompt },
      ...spec.promptParts,
    ],
    promptText: spec.promptText,
    promptFile: spec.promptFile,
  });
  if (!file) return;
  const { sessionId } = spec.grant;
  console.log(
    `[pi:${sessionId}:${spec.descriptor.agentId}] launch details: ${file}`,
  );
}

/**
 * Logs a single stdout RPC line. Raw lines are emitted only under PI_DEBUG;
 * error-shaped events are always surfaced (the key signal when an agent fails
 * to generate a response), and otherwise the event type is logged.
 */
function logStdoutLine(
  sessionId: string,
  agentId: string,
  line: string,
  event: PiStdoutEvent | null,
): void {
  const tag = `[pi:${sessionId}:${agentId}]`;
  if (PI_DEBUG) console.log(`${tag} stdout ${line}`);
  if (!event) return;

  const isError = typeof event.type === "string" && /error/i.test(event.type);
  if (isError) {
    console.error(`${tag} error event: ${line}`);
  } else if (!PI_DEBUG) {
    console.log(`${tag} event ${event.type}`);
  }
}

/** Coerces an unknown Pi `queue_update` field into a string array, dropping
 * non-string entries so a malformed line can't crash the relay. */
function toStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string");
}

/**
 * How a Run settles when its participant is killed: a graceful, Prime-initiated
 * finish completed the work; anything else stopped it short.
 */
function settledForKill(completed: boolean): SettledStatus {
  return completed ? "completed" : "cancelled";
}

/**
 * Maps a delivery mode to Pi's `streamingBehavior`, which applies only to a
 * message that lands mid-run: only an explicit steer nudges before the next LLM
 * call; everything else (including `"auto"`) queues as a follow-up so nothing
 * is dropped.
 */
function streamingBehavior(
  delivery: MessageDelivery,
): SentPrompt["streamingBehavior"] {
  return delivery === "steer" ? "steer" : "followUp";
}

const DISPOSITIONS = ["started", "queued", "handled"] as const;

/** What Pi says it did with a prompt, from its response. */
function readDisposition(
  data: unknown,
): (typeof DISPOSITIONS)[number] | undefined {
  if (typeof data !== "object" || data === null || !("disposition" in data)) {
    return undefined;
  }
  const { disposition } = data;
  return DISPOSITIONS.find((known) => known === disposition);
}

/**
 * Forgets the prompts Pi queued, or is about to, as it clears its queue, so
 * their answers are ignored. Returns them so their Messages can be reported
 * dropped.
 */
function forgetQueuedPrompts(agent: AgentProcess): SentPrompt[] {
  const forgotten: SentPrompt[] = [];
  for (const [id, { prompt }] of agent.sent) {
    if (prompt.runId) continue;
    agent.sent.delete(id);
    forgotten.push(prompt);
  }
  return forgotten;
}

/**
 * Writes `clear_queue` then `abort`. Pi keeps its queue across an abort and
 * would fold it into the next prompt's run, so it is cleared too. Returns the
 * prompts the cleared queue dropped.
 */
function writeAbort(agent: AgentProcess): SentPrompt[] {
  agent.aborted = true;
  agent.pendingAbortId = randomUUID();
  const forgotten = forgetQueuedPrompts(agent);
  for (const command of [
    { id: randomUUID(), type: "clear_queue" },
    { id: agent.pendingAbortId, type: "abort" },
  ]) {
    agent.child.stdin.write(`${JSON.stringify(command)}\n`);
  }
  return forgotten;
}

/** Removes and returns the prompt a Pi `response` answers. */
function takeSent(agent: AgentProcess, id: unknown): SentPrompt | undefined {
  if (typeof id !== "string") return undefined;
  const sent = agent.sent.get(id);
  agent.sent.delete(id);
  return sent?.prompt;
}

/** Builds a fresh roster entry around a just-spawned child, defaulting the
 * supervision counters and reaction mode. */
function buildAgentProcess(
  descriptor: AgentDescriptor & {
    template?: string;
    autoRelayToPrime?: boolean;
  },
  config: AgentConfig,
  child: ChildProcessWithoutNullStreams,
  supervision?: { restartCount: number; lastRestartAt: number | null },
): AgentProcess {
  return {
    agentId: descriptor.agentId,
    role: descriptor.role,
    name: descriptor.name,
    template: descriptor.template,
    homeConversationId: descriptor.homeConversationId,
    status: "active",
    createdAt: new Date().toISOString(),
    config,
    child,
    busy: false,
    sent: new Map(),
    heldPrompts: [],
    aborted: false,
    pendingAbortId: null,
    modelFailed: false,
    currentMessageId: null,
    startEmitted: false,
    accum: "",
    thinkingAccum: "",
    lastFinalContent: "",
    autoRelayToPrime: descriptor.autoRelayToPrime ?? true,
    lastActivity: null,
    intentionalKill: false,
    unknownProvider: false,
    restartCount: supervision?.restartCount ?? 0,
    lastRestartAt: supervision?.lastRestartAt ?? null,
    resumeNoticePending: false,
  };
}

/**
 * Records whether an assistant message's model call failed, and with what. Only
 * the latest message counts, so a call Pi retried and got through doesn't fail
 * the run.
 */
function recordModelOutcome(
  agent: AgentProcess,
  message: PiStdoutEvent["message"],
): void {
  agent.modelFailed = message?.stopReason === "error";
  agent.modelError = agent.modelFailed ? message?.errorMessage : undefined;
}

/**
 * Manages a roster of long-lived `pi --mode rpc` child processes per session:
 * one Prime agent plus the sub-agents Prime spawns at runtime.
 *
 * Every process runs inside the session's scoped root folder and loads the
 * orchestrator extension, which gives Prime tools to spawn/message/kill
 * sub-agents (and every agent a tool to read the shared room transcript). Those
 * tools call back into this server's internal API, so the manager stays the
 * single authority over process lifecycle. Streaming events are parsed from
 * stdout and relayed to the chat layer, tagged with the producing agent.
 */
export class PiAgentManager {
  private readonly sessions = new Map<string, SessionAgents>();
  private readonly handlers: ConversationEventSink;
  private readonly memory: MemoryResolver;
  /**
   * The Runs this manager's agents work under. Pi is the authority on its own
   * run boundaries (a run ends at `agent_settled`, however many turns it took),
   * so the manager opens and settles them rather than having them inferred
   * from the event stream.
   */
  private readonly runs: RunRegistry;
  /**
   * Sink for per-message token/cost accounting, written as each assistant turn
   * finalizes. The authority that feeds the usage route's rollups.
   */
  private readonly usage: UsageStore;
  /**
   * Spawn-time projection of each session's host resources, appended to every
   * agent's preamble. Optional so a bare manager (e.g. a test) skips it.
   */
  private readonly hostResources?: HostResourcePreamble;
  /**
   * Reads a session's selector tags, which gate Prime's cross-session recall
   * tools. Optional so a bare manager (e.g. a test) spawns with recall off.
   */
  private readonly selectorsOf?: SessionSelectors;
  /**
   * Process launcher, injectable so tests can supply a fake child without
   * spawning a real `pi` binary. Defaults to Node's {@link spawn}.
   */
  private readonly spawnProcess: typeof spawn;
  /**
   * Last lobby status emitted per session, so {@link notifyStatus} only fires
   * the handler when it actually changes (busy flags toggle frequently).
   */
  private readonly lastEmitted = new Map<string, SessionStatusPayload>();
  /** How each session's latest Run ended, whichever connector ran it. */
  private readonly lastEnd = new Map<string, LastEnd>();
  /** Sessions being torn down, whose settling Runs the lobby shouldn't hear of. */
  private readonly disposing = new Set<string>();
  private onDisposed?: (sessionId: string) => void;
  /** Told where each Message-carrying prompt landed. */
  private onPromptPlaced?: (placement: PromptPlacement) => void;
  /** Told of every prompt written to a process. */
  private onPromptSubmitted?: (submission: PromptSubmission) => void;
  /** Prime spawns awaiting memory resolution, so concurrent {@link ensure}
   * calls share one; cleared by {@link dispose} to cancel a pending spawn. */
  private readonly ensuring = new Map<string, Promise<void>>();
  /**
   * Sessions under a bundle reload: messages are held for the replacement
   * processes, Prime spawns wait, and new sub-agents are refused, so no work
   * starts on a process that is about to be killed or a bundle mid-swap.
   */
  private readonly maintenance = new Map<string, Maintenance>();
  private hasTranscript: (sessionId: string) => Promise<boolean> = async () =>
    false;

  constructor(
    handlers: ConversationEventSink,
    memory: MemoryResolver,
    runs: RunRegistry,
    usage: UsageStore,
    hostResources?: HostResourcePreamble,
    selectorsOf?: SessionSelectors,
    spawnProcess: typeof spawn = spawn,
  ) {
    this.spawnProcess = spawnProcess;
    this.handlers = handlers;
    this.memory = memory;
    this.runs = runs;
    this.usage = usage;
    this.hostResources = hostResources;
    this.selectorsOf = selectorsOf;
  }

  /**
   * Relays an agent event, attributed to the Run its participant is working
   * under. The single stamping point, so no emit site can forget attribution.
   */
  private emit(
    sessionId: string,
    descriptor: AgentDescriptor,
    event: AgentEvent,
  ): void {
    const runId = this.runs.current(sessionId, descriptor.agentId)?.id;
    this.handlers.onAgentEvent(sessionId, descriptor, { ...event, runId });
  }

  /**
   * Computes a session's live run status from its process roster: `idle` when
   * no Pi process is running, `busy` when any agent is mid-run, else `active`.
   */
  computeStatus(sessionId: string): SessionRunStatus {
    const session = this.sessions.get(sessionId);
    if (!session || session.agents.size === 0) return "idle";
    for (const agent of session.agents.values()) {
      if (agent.busy) return "busy";
    }
    return "active";
  }

  private statusPayload(sessionId: string): SessionStatusPayload {
    const status = this.computeStatus(sessionId);
    const payload: SessionStatusPayload = { sessionId, status };
    const end = this.lastEnd.get(sessionId);
    if (!end) return payload;
    if (status !== "busy") payload.endedAt = end.endedAt;
    // Work starting again from a standstill makes an earlier failure old news.
    if (end.failed && (status !== "busy" || !end.stretchOver)) {
      payload.failed = true;
    }
    return payload;
  }

  /**
   * Snapshot of every non-idle session's status, plus any that stopped working
   * since the server started, for seeding a socket that just subscribed to the
   * lobby. Sessions absent from the result are `idle`.
   */
  getStatuses(): SessionStatusPayload[] {
    const sessionIds = new Set([
      ...this.sessions.keys(),
      ...this.lastEnd.keys(),
    ]);
    return [...sessionIds]
      .map((sessionId) => this.statusPayload(sessionId))
      .filter(({ status, endedAt }) => status !== "idle" || endedAt);
  }

  /**
   * Records how a settled Run ended, whichever connector ran it, so the lobby
   * can mark the session finished or failed. A failure stands until the
   * session starts working again from a standstill, so one agent failing while
   * another is still busy isn't lost. A Run superseded by its participant's
   * next one ended no work, so it isn't recorded.
   */
  recordSettled(run: Run, { superseded }: Settlement): void {
    const { sessionId } = run;
    if (superseded || this.disposing.has(sessionId)) return;
    this.lastEnd.set(sessionId, this.endingWith(run));
    this.notifyStatus(sessionId);
    this.forgetOldEnds();
  }

  /** Forgets the longest-ended sessions with no agent running, past the cap. */
  private forgetOldEnds(): void {
    if (this.lastEnd.size <= MAX_REMEMBERED_ENDS) return;
    const idle = [...this.lastEnd]
      .filter(([sessionId]) => this.computeStatus(sessionId) === "idle")
      .sort(([, a], [, b]) => a.endedAt.localeCompare(b.endedAt));
    for (const [sessionId] of idle.slice(0, -MAX_REMEMBERED_ENDS)) {
      this.lastEnd.delete(sessionId);
      this.lastEmitted.delete(sessionId);
    }
  }

  private endingWith(run: Run): LastEnd {
    const { sessionId } = run;
    const previous = this.lastEnd.get(sessionId);
    const failedBefore = previous?.failed === true && !previous.stretchOver;
    return {
      endedAt: run.endedAt ?? new Date().toISOString(),
      failed: run.status === "failed" || failedBefore,
      stretchOver: this.runs.listForSession(sessionId).length === 0,
    };
  }

  /**
   * Recomputes a session's status and relays it to the lobby only when it
   * changed since the last emit. Called after every busy/lifecycle transition.
   */
  private notifyStatus(sessionId: string): void {
    const payload = this.statusPayload(sessionId);
    const last = this.lastEmitted.get(sessionId) ?? {
      sessionId,
      status: "idle",
    };
    if (sameStatus(last, payload)) return;
    if (payload.status === "idle" && !payload.endedAt) {
      this.lastEmitted.delete(sessionId);
    } else {
      this.lastEmitted.set(sessionId, payload);
    }
    this.handlers.onSessionStatus(payload);
  }

  /** The session's full memory resolution, or SimpleMD-only if it can't load. */
  private async resolveSessionMemory(
    sessionId: string,
    rootPath: string,
  ): Promise<ResolvedMemory> {
    try {
      return await this.memory.resolve(sessionId, rootPath);
    } catch (err) {
      console.warn(
        `[pi:${sessionId}] failed to resolve session memory; using SimpleMD only:`,
        err,
      );
      return this.memory.resolveDefault(sessionId, rootPath);
    }
  }

  /**
   * Spawns the session's Prime process if it isn't already running. When a
   * `config` (resolved from a Configuration Bundle) is supplied on first
   * creation, it is captured on the session and drives every agent's spawn;
   * later calls without a config keep the captured one.
   *
   * On a revive (e.g. after a server restart, where the in-memory roster is
   * empty and callers no longer carry the config), the bundle config is
   * re-resolved from the installed `.tangent/` tree so the respawned process
   * receives exactly the same configuration the session was created with —
   * Prime's prompt/tools, sub-agent templates/defaults, and skill/workflow/
   * extension paths — rather than silently falling back to the global default.
   *
   * The session's memory is resolved here on every Prime spawn, so whichever
   * caller ensures first, Prime gets the session's current binding. Concurrent
   * calls share one in-flight spawn.
   */
  ensure(
    sessionId: string,
    rootPath: string,
    options: PrimeSpawnOptions = {},
  ): Promise<void> {
    if (this.sessions.get(sessionId)?.agents.has(PRIME_AGENT_ID)) {
      return Promise.resolve();
    }
    const maintenance = this.maintenance.get(sessionId);
    if (maintenance) {
      return maintenance.done.then(() =>
        this.ensure(sessionId, rootPath, options),
      );
    }
    const pending = this.ensuring.get(sessionId);
    if (pending) return pending;

    const run: Promise<void> = Promise.all([
      this.resolveSessionMemory(sessionId, rootPath),
      this.transcriptExists(sessionId),
    ]).then(([memory, hadTranscript]) => {
      if (this.ensuring.get(sessionId) !== run) return;
      this.ensuring.delete(sessionId);
      this.spawnPrime(sessionId, rootPath, memory, options, hadTranscript);
    });
    this.ensuring.set(sessionId, run);
    return run;
  }

  /** Spawns Prime with a freshly resolved memory (see {@link ensure}). */
  private spawnPrime(
    sessionId: string,
    rootPath: string,
    memory: ResolvedMemory,
    options: PrimeSpawnOptions,
    hadTranscript: boolean,
  ): void {
    const existing = this.sessions.get(sessionId);
    if (existing?.agents.has(PRIME_AGENT_ID)) return;

    warnMissingProxyEnv();

    const effectiveConfig = resolveEffectiveConfig(
      options.config,
      existing,
      rootPath,
    );
    const session = this.upsertSessionRecord(
      sessionId,
      rootPath,
      effectiveConfig,
      options.user,
      options.env,
      memory,
    );
    noteTranscript(session, hadTranscript);

    // Prepare memory before the first spawn so the preamble reflects any
    // bundle-seeded session memory and the current global store.
    memory.init();
    const primeConfig = session.config?.prime ?? getPrimeAgentConfig();
    this.spawnAgent(
      sessionId,
      session,
      {
        agentId: PRIME_AGENT_ID,
        role: "prime",
        name: "Prime",
        homeConversationId: options.homeConversationId ?? PRIME_AGENT_ID,
      },
      withModelSelection(primeConfig, options.primeOverride),
    );
  }

  /**
   * Re-spawns one persisted sub-agent after a restart (when the in-memory roster
   * holds only Prime). The process comes back with the exact config it was
   * spawned with (tools, appended system prompt, model/thinking, template,
   * auto-relay), but its original task is deliberately NOT re-delivered: Pi is
   * ephemeral (`--no-session`), so the revived process starts idle and Prime
   * decides — from the transcript and session memory — whether to re-task it.
   *
   * No-op for a session whose Prime isn't ensured yet, for an agent that is
   * already live (so a reconnect doesn't double-spawn), and for a terminal row.
   */
  reviveSubagent(sessionId: string, agent: SessionAgent): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;
    if (!canReviveSubagent(session, agent)) return;

    const revived = this.spawnAgent(
      sessionId,
      session,
      {
        agentId: agent.id,
        role: "subagent",
        name: agent.name,
        template: agent.template,
        homeConversationId: agent.homeConversationId,
        autoRelayToPrime: agent.autoRelayToPrime ?? true,
      },
      this.reconstructSubagentConfig(session, agent),
    );
    if (!revived) return;
    this.handlers.onSubagentUpdate(sessionId, toSubagentInfo(revived));
  }

  /**
   * Rebuilds a persisted sub-agent's spawn config. Prefers the persisted tools +
   * system prompt (a faithful, inline-safe restore); falls back to re-resolving
   * from the session's templates/defaults for rows persisted before those fields
   * were stored.
   */
  private reconstructSubagentConfig(
    session: SessionAgents,
    agent: SessionAgent,
  ): AgentConfig {
    const thinkingDepth = parseThinkingLevel(agent.thinkingDepth);
    if (agent.tools && agent.systemPrompt !== undefined) {
      return {
        tools: agent.tools,
        appendSystemPrompt: agent.systemPrompt,
        model: agent.model,
        thinkingDepth,
      };
    }

    return resolveSubagentConfig(
      {
        name: agent.name,
        template: agent.template,
        model: agent.model,
        thinkingDepth,
        autoRelayToPrime: agent.autoRelayToPrime,
      },
      {
        templates: session.config?.templates,
        defaults: session.config?.subagentDefaults,
      },
    );
  }

  /**
   * Returns the in-memory roster record for a session, creating it on first
   * access. Identity and config are backfilled on a re-spawn (e.g. after a
   * server restart) when the caller supplies the persisted user or a recovered
   * config but the existing record predates them; an already-captured config is
   * otherwise left untouched. The memory resolution is always replaced: it was
   * just resolved for this Prime spawn.
   */
  private upsertSessionRecord(
    sessionId: string,
    rootPath: string,
    config: ResolvedSessionConfig | undefined,
    user: UserIdentity | undefined,
    env: Record<string, string> | undefined,
    resolvedMemory: ResolvedMemory,
  ): SessionAgents {
    const existing = this.sessions.get(sessionId);
    if (existing) {
      backfillSessionRecord(existing, { config, user, env });
      existing.resolvedMemory = resolvedMemory;
      return existing;
    }

    const created: SessionAgents = {
      rootPath,
      agents: new Map(),
      config,
      user,
      env,
      resolvedMemory,
    };
    this.sessions.set(sessionId, created);
    return created;
  }

  /**
   * Changes an agent's model and/or thinking depth and respawns its Pi process
   * so the new settings apply to subsequent runs. Pi is ephemeral
   * (`--no-session`), so the in-flight conversation context is dropped and any
   * running turn is aborted. Returns the agent's new selection (for the caller
   * to persist/broadcast), or `undefined` if the agent is unknown.
   */
  setAgentModel(
    sessionId: string,
    agentId: string,
    selection: AgentModelSelection,
  ): { role: AgentProcess["role"]; info: SubagentInfo } | undefined {
    const session = this.sessions.get(sessionId);
    const existing = session?.agents.get(agentId);
    if (!session || !existing) return undefined;

    const agent = this.replaceProcess(
      sessionId,
      session,
      existing,
      withModelSelection(existing.config, selection),
    );
    if (!agent) return undefined;
    return { role: agent.role, info: toSubagentInfo(agent) };
  }

  /**
   * Kills an agent's process and spawns its replacement under the same id and
   * home Conversation with `nextConfig`. Any in-flight turn is settled as
   * `cancelled`, never left half-relayed.
   */
  private replaceProcess(
    sessionId: string,
    session: SessionAgents,
    existing: AgentProcess,
    nextConfig: AgentConfig,
  ): AgentProcess | undefined {
    // Quiet the outgoing process so its kill-triggered exit handler doesn't
    // emit a spurious in-flight error for the run we're intentionally cutting,
    // and mark the kill intentional so the supervisor doesn't auto-respawn it.
    existing.busy = false;
    existing.currentMessageId = null;
    existing.aborted = true;
    existing.intentionalKill = true;
    this.dropUnanswered(sessionId, existing);
    existing.child.kill();
    this.clearCutTurn(sessionId, existing);
    // The killed process will never emit `agent_settled`, so settle here: the
    // turn we cut was stopped, not finished.
    this.runs.settleOpenFor(sessionId, existing.agentId, "cancelled");

    const agent = this.spawnAgent(
      sessionId,
      session,
      {
        agentId: existing.agentId,
        role: existing.role,
        name: existing.name,
        template: existing.template,
        homeConversationId: existing.homeConversationId,
        autoRelayToPrime: existing.autoRelayToPrime,
      },
      nextConfig,
    );
    if (agent?.role === "subagent") {
      this.handlers.onSubagentUpdate(sessionId, toSubagentInfo(agent));
    }
    return agent;
  }

  /**
   * Whether a bundle reload must be refused: an agent is mid-run, Prime is
   * still starting (its spawn would read the bundle mid-swap), or a reload is
   * already under way.
   */
  isBusy(sessionId: string): boolean {
    return (
      this.maintenance.has(sessionId) ||
      this.ensuring.has(sessionId) ||
      this.computeStatus(sessionId) === "busy"
    );
  }

  /**
   * Opens a session's bundle-reload window when, and only when, it is idle; the
   * check and the claim are one synchronous step, so no prompt can slip between
   * them. Until {@link endMaintenance}, messages are held, Prime spawns wait and
   * sub-agent spawns are refused. Returns false (nothing claimed) when busy.
   */
  beginMaintenance(sessionId: string): boolean {
    if (this.isBusy(sessionId)) return false;
    let release = () => {};
    const done = new Promise<void>((resolve) => {
      release = resolve;
    });
    this.maintenance.set(sessionId, { held: [], done, release });
    return true;
  }

  /** Queues a message for replay when its session is mid-reload. */
  private holdDuringMaintenance(options: SendToAgentOptions): boolean {
    const maintenance = this.maintenance.get(options.sessionId);
    if (!maintenance) return false;
    maintenance.held.push(options);
    return true;
  }

  /**
   * Closes the reload window and delivers every held message, in order, to the
   * agent now live under its id (the respawned process after a reload, or the
   * original one if the reload was abandoned).
   */
  endMaintenance(sessionId: string): void {
    const maintenance = this.maintenance.get(sessionId);
    if (!maintenance) return;
    this.maintenance.delete(sessionId);
    maintenance.release();
    for (const options of maintenance.held) this.sendToAgent(options);
  }

  /**
   * Applies a reinstalled bundle's config to a live session: every Pi agent is
   * respawned so it reads the new prompts, rules, skills and tools. Prime
   * keeps any user model override, and its next prompt carries the resume
   * notice so it recovers the session's context. A template sub-agent is
   * re-resolved from the new templates, or stopped when its template is gone;
   * an inline one keeps its own config.
   * Agents on other connectors (ACP, A2A) are not this manager's and are left
   * alone. A session with no live record just picks the config up on its next
   * spawn, which re-reads the installed tree.
   */
  reloadSession(
    sessionId: string,
    config: ResolvedSessionConfig,
  ): SessionReload {
    const report: SessionReload = {
      primeRestarted: false,
      respawned: [],
      stopped: [],
    };
    const session = this.sessions.get(sessionId);
    if (!session) return report;

    const previous = session.config;
    session.config = config;
    for (const agent of [...session.agents.values()]) {
      if (agent.role === "prime") {
        const next = carryOverrides(
          agent.config,
          previous?.prime ?? getPrimeAgentConfig(),
          config.prime,
        );
        report.primeRestarted = Boolean(
          this.replaceProcess(sessionId, session, agent, next),
        );
        continue;
      }
      this.reloadSubagent(sessionId, session, agent, previous, report);
    }
    return report;
  }

  private reloadSubagent(
    sessionId: string,
    session: SessionAgents,
    agent: AgentProcess,
    previous: ResolvedSessionConfig | undefined,
    report: SessionReload,
  ): void {
    const template = agent.template;
    if (template && !session.config?.templates.has(template)) {
      this.killAgent(sessionId, agent.agentId);
      report.stopped.push({ id: agent.agentId, name: agent.name, template });
      return;
    }

    const next = template
      ? carryOverrides(
          agent.config,
          templateConfig(agent, previous),
          templateConfig(agent, session.config),
        )
      : agent.config;
    const respawned = this.replaceProcess(sessionId, session, agent, next);
    if (!respawned) return;
    report.respawned.push({
      info: toSubagentInfo(respawned),
      tools: [...respawned.config.tools],
      systemPrompt: respawned.config.appendSystemPrompt,
    });
  }

  /**
   * Spawns a sub-agent for the session and returns its roster entry. The
   * session's Prime must already exist. An initial task is not delivered here:
   * it is a Message posted into the new sub-agent's Conversation, which is what
   * both surfaces it and wakes the sub-agent.
   */
  spawnSubagent(
    sessionId: string,
    request: SubagentSpawnRequest,
  ): SpawnedSubagent {
    if (this.maintenance.has(sessionId)) {
      throw new SessionMaintenanceError(sessionId);
    }
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw new Error(`No active session for ${sessionId}`);
    }

    const agentId = randomUUID();
    // Mint the sub-agent's Conversation up front so its roster update — and the
    // subscribe the client makes off it — already carry a Conversation id that
    // is not the agent's id. The store persists this mapping on `recordAgent`.
    const homeConversationId = randomUUID();
    const { config, autoRelayToPrime } = resolveSpawnConfig(session, request);

    const agent = this.spawnAgent(
      sessionId,
      session,
      {
        agentId,
        role: "subagent",
        name: request.name,
        template: request.template,
        homeConversationId,
        autoRelayToPrime,
      },
      config,
    );
    if (!agent) {
      throw new Error(`Failed to start sub-agent "${request.name}".`);
    }

    const info = toSubagentInfo(agent);
    this.handlers.onSubagentUpdate(sessionId, info);

    return {
      info,
      tools: [...config.tools],
      systemPrompt: config.appendSystemPrompt,
      autoRelayToPrime,
    };
  }

  /**
   * Delivers a message to a specific agent's stdin. If that agent is already
   * streaming, the message is queued: `delivery: "steer"` applies it after the
   * current tool call (before the next LLM call), while `"followUp"` (and the
   * `"auto"` default) waits until the run fully stops. The default preserves
   * the original behavior so nothing is dropped.
   *
   * A message that finds the agent idle opens a Run with `ingress`; one that
   * finds it mid-run joins the Run in flight, because Pi folds a steer or
   * follow-up into the run it is already taking. Pi's answer to the prompt
   * corrects either guess (see {@link onPromptAnswered}).
   */
  sendToAgent(options: SendToAgentOptions): void {
    if (this.holdDuringMaintenance(options)) return;
    const { sessionId, agentId, text } = options;
    const agent = this.sessions.get(sessionId)?.agents.get(agentId);
    if (!agent) {
      // No participant, so no Run: this error belongs to no unit of work. With
      // no roster row there is no home Conversation to resolve, so the error is
      // tagged with the agent's id (its legacy home) as a best effort.
      this.handlers.onAgentEvent(
        sessionId,
        {
          agentId,
          role: "prime",
          name: "Prime",
          homeConversationId: agentId,
        },
        { type: "error", message: `Agent ${agentId} is not available.` },
      );
      return;
    }

    this.deliverPrompt(sessionId, agent, text, {
      streamingBehavior: streamingBehavior(options.delivery ?? "auto"),
      ingress: options.ingress ?? "reaction",
      audienceParticipantId: options.audienceParticipantId,
      messageId: options.messageId,
    });
  }

  /** Writes a prompt, opening its Run when it finds the agent idle. */
  private deliverPrompt(
    sessionId: string,
    agent: AgentProcess,
    text: string,
    prompt: SentPrompt,
  ): void {
    // Pi would keep a prompt that lands while an abort finishes queued until
    // some later prompt starts a run.
    if (agent.aborted) {
      agent.heldPrompts.push({ text, prompt });
      return;
    }
    // Opened now rather than on Pi's answer, so admission sees the agent busy.
    // Pi's answer confirms the placement or moves it (onPromptAnswered).
    if (!agent.busy) {
      prompt.runId = this.openRun(sessionId, agent, prompt);
      this.place(sessionId, agent, prompt.messageId, {
        runId: prompt.runId,
        confirmed: false,
      });
    }
    this.writePrompt(sessionId, agent, text, prompt);
    this.notifyStatus(sessionId);
  }

  /** Opens a Run for an agent, for the prompt it serves when there is one. */
  private openRun(
    sessionId: string,
    agent: AgentProcess,
    prompt?: SentPrompt,
  ): RunId {
    return this.runs.open({
      sessionId,
      participantId: agent.agentId,
      homeConversationId: agent.homeConversationId,
      ingress: prompt?.ingress ?? "reaction",
      audienceParticipantId: prompt?.audienceParticipantId,
    }).id;
  }

  /**
   * Writes a prompt to an agent's stdin, marking it busy. Every prompt carries
   * a `streamingBehavior`: Pi ignores it when idle, and rejects a prompt without
   * one while a run is in flight, which the manager can't always see.
   */
  private writePrompt(
    sessionId: string,
    agent: AgentProcess,
    text: string,
    prompt: SentPrompt,
  ): void {
    const id = randomUUID();
    const message = agent.resumeNoticePending
      ? `${RESUME_NOTICE}\n\n${text}`
      : text;
    agent.resumeNoticePending = false;
    if (agent.role === "prime") this.markTranscript(sessionId);

    console.log(
      `[pi:${sessionId}:${agent.agentId}] prompt`,
      JSON.stringify({
        role: agent.role,
        wasBusy: agent.busy,
        streamingBehavior: prompt.streamingBehavior,
        textLength: message.length,
      }),
    );

    agent.sent.set(id, { text, prompt });
    agent.busy = true;
    this.onPromptSubmitted?.({
      sessionId,
      agentId: agent.agentId,
      ...(prompt.messageId ? { messageId: prompt.messageId } : {}),
    });
    agent.child.stdin.write(
      `${JSON.stringify({ id, type: "prompt", message, streamingBehavior: prompt.streamingBehavior })}\n`,
    );
  }

  /**
   * Cancels a participant's in-progress Run by sending Pi's `abort` RPC command
   * on stdin. The process stays alive and emits `agent_settled`, which settles
   * the Run as `cancelled` and resets state through the normal event flow.
   * Returns false when there is nothing to cancel (unknown or idle agent), so
   * the caller can tell a refusal from a cancellation. `aborted` is flagged so a
   * half-finished sub-agent reply is not relayed back to Prime. An abort Pi has
   * yet to settle or answer is not written again.
   */
  abort(sessionId: string, agentId: string): boolean {
    const agent = this.sessions.get(sessionId)?.agents.get(agentId);
    if (!agent || !agent.busy) return false;
    if (agent.aborted && agent.pendingAbortId) return true;

    console.log(
      `[pi:${sessionId}:${agentId}] abort`,
      JSON.stringify({ role: agent.role }),
    );
    this.dropCleared(sessionId, agent, writeAbort(agent));
    return true;
  }

  /**
   * Kills a sub-agent and records its terminal status. `completed` marks a
   * graceful, Prime-initiated finish; otherwise the sub-agent is "killed".
   */
  killAgent(sessionId: string, agentId: string, completed = false): void {
    const session = this.sessions.get(sessionId);
    if (!session) return;

    const agent = session.agents.get(agentId);
    if (!agent || agent.role === "prime") return;

    agent.status = completed ? "completed" : "killed";
    agent.intentionalKill = true;
    session.agents.delete(agentId);
    agent.child.kill();
    this.runs.settleOpenFor(sessionId, agentId, settledForKill(completed));
    this.handlers.onSubagentUpdate(sessionId, toSubagentInfo(agent));
    this.notifyStatus(sessionId);
  }

  /**
   * Returns an agent's current model/thinking selection (resolved from its
   * spawn config), or `undefined` if the agent/session is unknown. Used to seed
   * the UI for Prime, whose selection the sub-agent roster does not carry.
   */
  getAgentSelection(
    sessionId: string,
    agentId: string,
  ): AgentModelSelection | undefined {
    const agent = this.sessions.get(sessionId)?.agents.get(agentId);
    if (!agent) return undefined;
    return {
      model: agent.config.model,
      thinkingDepth: agent.config.thinkingDepth,
    };
  }

  /** True when the given agent is live in the session's process roster. */
  hasAgent(sessionId: string, agentId: string): boolean {
    return Boolean(this.sessions.get(sessionId)?.agents.has(agentId));
  }

  /** The memory a live agent was spawned with, and its role; `undefined` when
   * the agent isn't running here. */
  memoryCaller(
    sessionId: string,
    agentId: string,
  ): { memory: ResolvedMemory; role: AgentProcess["role"] } | undefined {
    const session = this.sessions.get(sessionId);
    const agent = session?.agents.get(agentId);
    if (!session?.resolvedMemory || !agent) return undefined;
    return { memory: session.resolvedMemory, role: agent.role };
  }

  /** Returns the session's sub-agent roster (Prime excluded). */
  listSubagents(sessionId: string): SubagentInfo[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    return [...session.agents.values()]
      .filter((agent) => agent.role === "subagent")
      .map(toSubagentInfo);
  }

  /**
   * Kills every agent in the session and forgets it, lobby status included,
   * without telling the lobby: the session is being deleted or the server is
   * stopping.
   */
  dispose(sessionId: string): void {
    this.ensuring.delete(sessionId);
    this.dropMaintenance(sessionId);
    const session = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    this.disposing.add(sessionId);
    for (const agent of session?.agents.values() ?? []) {
      this.dropUnanswered(sessionId, agent);
      this.killQuietly(agent);
    }
    this.cancelRuns(sessionId);
    this.disposing.delete(sessionId);
    this.lastEnd.delete(sessionId);
    this.lastEmitted.delete(sessionId);
    if (session) rmSync(promptDir(sessionId), { recursive: true, force: true });
    this.onDisposed?.(sessionId);
  }

  /** Ends a session's reload window without replaying held messages. */
  private dropMaintenance(sessionId: string): void {
    const maintenance = this.maintenance.get(sessionId);
    this.maintenance.delete(sessionId);
    maintenance?.release();
  }

  /**
   * Cancels every participant's open Run in the session, not only Pi's: a
   * remote run left open would settle later and bring a deleted session back
   * into the lobby.
   */
  private cancelRuns(sessionId: string): void {
    for (const run of this.runs.listForSession(sessionId)) {
      this.runs.settle(run.id, "cancelled");
    }
  }

  /** A killed agent won't end its turn itself, so what it left showing goes. */
  private clearCutTurn(sessionId: string, agent: AgentProcess): void {
    if (agent.lastActivity) this.emitActivity(sessionId, agent, null);
  }

  /** Kills an agent's process so its exit reads as stopped, not failed. */
  private killQuietly(agent: AgentProcess): void {
    agent.busy = false;
    agent.currentMessageId = null;
    agent.intentionalKill = true;
    agent.child.kill();
  }

  /** Registers the one listener told when a session is disposed. */
  useOnDisposed(handler: (sessionId: string) => void): void {
    this.onDisposed = handler;
  }

  /** Reports dropped the Messages whose prompts a cleared queue discarded. */
  private dropCleared(
    sessionId: string,
    agent: AgentProcess,
    prompts: SentPrompt[],
  ): void {
    for (const prompt of prompts) {
      this.place(sessionId, agent, prompt.messageId, {
        dropped: "The prompt was cleared from the agent's queue.",
      });
    }
  }

  /** Reports dropped every Message whose prompt a dead process never answered
   * or still held; no answer can come for it now. */
  private dropUnanswered(sessionId: string, agent: AgentProcess): void {
    const unanswered = [
      ...[...agent.sent.values()].map(({ prompt }) => prompt),
      ...agent.heldPrompts.map(({ prompt }) => prompt),
    ];
    for (const prompt of unanswered) {
      this.place(sessionId, agent, prompt.messageId, {
        dropped: "The agent stopped before it answered the prompt.",
      });
    }
  }

  /** Registers the one listener told where each Message's prompt landed. */
  usePromptPlacement(handler: (placement: PromptPlacement) => void): void {
    this.onPromptPlaced = handler;
  }

  /** Reports where a prompt landed, when it carries a Message. */
  /** Registers the one listener told of every prompt written to a process. */
  usePromptSubmission(handler: (submission: PromptSubmission) => void): void {
    this.onPromptSubmitted = handler;
  }

  /** Whether `agent` is still the live process for its id. */
  private isLive(sessionId: string, agent: AgentProcess): boolean {
    return this.sessions.get(sessionId)?.agents.get(agent.agentId) === agent;
  }

  private place(
    sessionId: string,
    agent: AgentProcess,
    messageId: string | undefined,
    where:
      | { runId: RunId; confirmed: boolean; queued?: boolean }
      | { dropped: string },
  ): void {
    if (!messageId) return;
    // A replaced process's late answer says nothing about the live one.
    if ("runId" in where && !this.isLive(sessionId, agent)) return;
    this.onPromptPlaced?.({
      sessionId,
      agentId: agent.agentId,
      homeConversationId: agent.homeConversationId,
      messageId,
      ...where,
    });
  }

  /**
   * Puts a session to sleep: cancels its open Runs and kills every agent
   * without supervisor respawn. Returns the sub-agent ids that were live so the
   * caller can persist them as `detached`, which a later revive restores.
   */
  sleep(sessionId: string): string[] {
    const agents = [...(this.sessions.get(sessionId)?.agents.values() ?? [])];
    for (const agent of agents) {
      // Quieted so the kill-triggered exit doesn't report an in-flight error.
      agent.busy = false;
      agent.currentMessageId = null;
      agent.aborted = true;
      this.runs.settleOpenFor(sessionId, agent.agentId, "cancelled");
    }
    this.dispose(sessionId);
    return agents
      .filter((agent) => agent.role === "subagent")
      .map((agent) => agent.agentId);
  }

  /** Kills every managed process. Used on server shutdown. */
  disposeAll(): void {
    for (const sessionId of [...this.sessions.keys()]) {
      this.dispose(sessionId);
    }
  }

  /**
   * The standing-context preambles appended to every agent's system prompt: the
   * current user, the session + global memory, and the host resources the
   * embedding app attached. Empty entries are dropped downstream.
   */
  private spawnPreambles(
    grant: SpawnGrant,
    session: SessionAgents,
    role: AgentDescriptor["role"],
  ): LaunchPromptPart[] {
    return [
      { label: "Current user", text: buildUserPreamble(session.user) },
      {
        label: "Memory",
        text: session.resolvedMemory?.preamble(role) ?? "",
      },
      {
        label: "Host resources",
        text: this.hostResources?.get(grant.sessionId) ?? "",
      },
      {
        label: "Session recall",
        text: grant.recall ? sessionRecallPreamble() : "",
      },
    ];
  }

  /**
   * The spawn's {@link SpawnGrant}. Recall is Prime-only and requires the
   * session to carry at least one selector tag; an untagged session never sees
   * the tools. Read per spawn, so a tag change applies on the next spawn.
   */
  private spawnGrant(
    sessionId: string,
    role: AgentDescriptor["role"],
  ): SpawnGrant {
    const tagged = (this.selectorsOf?.(sessionId).length ?? 0) > 0;
    return { sessionId, recall: role === "prime" && tagged };
  }

  /**
   * Launches the raw Pi child, converting a synchronous spawn failure (e.g. the
   * kernel's `E2BIG` when argv/env exceed its limit) into a relayed `error`
   * event and a `null` return, so a failed launch never throws out of the
   * manager and crashes the server. Async spawn failures stay with the process's
   * own `error` handler ({@link wireChildStreams}).
   */
  private spawnSpec(
    grant: SpawnGrant,
    session: SessionAgents,
    descriptor: AgentDescriptor & { template?: string },
    config: AgentConfig,
    supervision: { restartCount: number } | undefined,
  ): SpawnSpec {
    const promptParts = this.spawnPreambles(grant, session, descriptor.role);
    const promptText = appendPreambles(
      config,
      promptParts.map((part) => part.text),
    );
    return {
      grant,
      descriptor,
      session,
      config,
      supervision,
      extras: spawnExtras(session.config),
      memoryPlan: session.resolvedMemory?.spawnPlan(descriptor.role),
      promptParts,
      promptText,
      promptFile: promptText
        ? promptFilePath(grant.sessionId, descriptor.agentId)
        : null,
    };
  }

  private trySpawnChild(
    grant: SpawnGrant,
    descriptor: AgentDescriptor,
    session: SessionAgents,
    launch: PiLaunch,
  ): ChildProcessWithoutNullStreams | null {
    const { sessionId } = grant;
    try {
      return this.spawnProcess(PI_BIN, launch.args, {
        cwd: session.rootPath,
        env: launch.env,
        stdio: ["pipe", "pipe", "pipe"],
      }) as ChildProcessWithoutNullStreams;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.error(
        `[pi:${sessionId}:${descriptor.agentId}] failed to spawn Pi process:`,
        err,
      );
      this.handlers.onAgentEvent(sessionId, descriptor, {
        type: "error",
        message: `${descriptor.name} failed to start: ${message}`,
      });
      return null;
    }
  }

  private spawnAgent(
    sessionId: string,
    session: SessionAgents,
    descriptor: AgentDescriptor & {
      template?: string;
      autoRelayToPrime?: boolean;
    },
    config: AgentConfig,
    supervision?: { restartCount: number; lastRestartAt: number | null },
  ): AgentProcess | undefined {
    const grant = this.spawnGrant(sessionId, descriptor.role);
    const spec = this.spawnSpec(
      grant,
      session,
      descriptor,
      config,
      supervision,
    );
    const launch = buildLaunch(spec);
    logSpawn(
      grant,
      descriptor,
      session.rootPath,
      config,
      spec.extras,
      spec.promptFile,
      Buffer.byteLength(spec.promptText),
      spec.memoryPlan,
    );
    logLaunchDebug(spec, launch);

    const child = this.trySpawnChild(grant, descriptor, session, launch);
    if (!child) return undefined;

    const agent = buildAgentProcess(descriptor, config, child, supervision);
    agent.resumeNoticePending =
      descriptor.role === "prime" && session.hasTranscript === true;
    session.agents.set(descriptor.agentId, agent);

    this.wireChildStreams(sessionId, agent);
    // Pi's default delivers one queued follow-up each time Prime would stop.
    // Pi also saves this mode to its global settings, shared via HOME.
    if (descriptor.role === "prime") {
      child.stdin.write(
        `${JSON.stringify({ id: randomUUID(), type: "set_follow_up_mode", mode: "all" })}\n`,
      );
    }
    this.notifyStatus(sessionId);
    return agent;
  }

  /** Attaches stdout/stderr readers and lifecycle handlers to a Pi process. */
  private wireChildStreams(sessionId: string, agent: AgentProcess): void {
    const { child } = agent;

    attachJsonlReader(child.stdout, (line) =>
      this.handleStdoutLine(sessionId, agent, line),
    );

    child.stderr.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      if (UNKNOWN_PROVIDER_ERROR.test(text)) agent.unknownProvider = true;
      console.error(`[pi:${sessionId}:${agent.agentId}] ${text.trimEnd()}`);
    });

    child.on("error", (err) => {
      console.error(`[pi:${sessionId}:${agent.agentId}] failed to spawn:`, err);
      this.handleChildExit(sessionId, agent, err.message);
    });

    child.on("exit", (code, signal) => {
      console.log(
        `[pi:${sessionId}:${agent.agentId}] process exited (code=${code}, signal=${signal})`,
      );
      this.handleChildExit(sessionId, agent, "Pi process exited unexpectedly.");
    });
  }

  /**
   * Decides what to do when a Pi child exits or fails to spawn. An expected exit
   * (deliberate kill, model change, dispose — or a slot already replaced by a
   * newer process) is dropped. A crash is auto-respawned with backoff until the
   * bounded retry budget is exhausted, after which the slot is marked terminal.
   * The in-flight turn fails with `failure`, unless the respawn re-sends it.
   */
  private handleChildExit(
    sessionId: string,
    agent: AgentProcess,
    failure: string,
  ): void {
    const session = this.sessions.get(sessionId);
    // The session is gone or this process was already replaced in the roster
    // (e.g. a model-change respawn): only its turn is left to end.
    if (!session || session.agents.get(agent.agentId) !== agent) {
      this.failInFlight(sessionId, agent, failure);
      return;
    }

    if (agent.intentionalKill) {
      this.failInFlight(sessionId, agent, failure);
      this.removeAgent(sessionId, agent, "killed");
      return;
    }

    const attempt = this.nextRestartAttempt(agent);
    if (attempt === null) {
      console.error(
        `[pi:${sessionId}:${agent.agentId}] supervisor gave up after ${MAX_RESTARTS} restarts`,
      );
      this.failInFlight(sessionId, agent, failure);
      this.removeAgent(sessionId, agent, "error");
      return;
    }

    this.respawnAfterCrash(sessionId, session, agent, attempt, failure);
  }

  /**
   * Schedules a crashed agent's respawn. Pi rejects an unknown provider before
   * it starts a turn, so the prompts it was sent never ran and go to the
   * respawn on the default model; any other crash fails the in-flight turn.
   */
  private respawnAfterCrash(
    sessionId: string,
    session: SessionAgents,
    agent: AgentProcess,
    attempt: number,
    failure: string,
  ): void {
    const config = this.respawnConfig(sessionId, agent);
    const resend = config === agent.config ? [] : this.takeUnanswered(agent);
    if (resend.length === 0) this.failInFlight(sessionId, agent, failure);
    this.scheduleRespawn(sessionId, session, agent, attempt, config, resend);
  }

  /** Takes the prompts Pi never answered off a dead process, which then holds
   * no turn for a later exit event to fail. */
  private takeUnanswered(agent: AgentProcess): OutgoingPrompt[] {
    const unanswered = [...agent.sent.values()];
    agent.sent.clear();
    agent.busy = false;
    return unanswered;
  }

  /**
   * The config a crashed agent comes back with: its own, unless Pi rejected the
   * selected model's provider. A selection made against a deployment catalog
   * this server does not load can never start, so that agent falls back to the
   * server default model.
   */
  private respawnConfig(sessionId: string, agent: AgentProcess): AgentConfig {
    if (!agent.unknownProvider || !agent.config.model) return agent.config;
    console.warn(
      `[pi:${sessionId}:${agent.agentId}] no provider serves "${agent.config.model}"; respawning with the default model`,
    );
    return { ...agent.config, model: undefined };
  }

  /**
   * Returns the next restart attempt number for a crashed process, or `null`
   * when the bounded retry budget is exhausted. Prior attempts older than
   * {@link RESTART_WINDOW_MS} are forgiven (the process ran healthily for a
   * while), so only a tight crash loop trips the limit.
   */
  private nextRestartAttempt(agent: AgentProcess): number | null {
    const now = Date.now();
    const withinWindow =
      agent.lastRestartAt !== null &&
      now - agent.lastRestartAt <= RESTART_WINDOW_MS;
    const priorAttempts = withinWindow ? agent.restartCount : 0;
    if (priorAttempts >= MAX_RESTARTS) return null;
    return priorAttempts + 1;
  }

  /**
   * Removes the dead process from the roster and schedules a fresh spawn of the
   * same agent (same id, name, template, auto-relay) with `config` after a backoff,
   * carrying the attempt count forward so the budget keeps shrinking. Only the
   * prompts in `resend` are written to the new process, each still serving the
   * Run it opened; any other in-flight task is not re-delivered.
   */
  private scheduleRespawn(
    sessionId: string,
    session: SessionAgents,
    agent: AgentProcess,
    attempt: number,
    config: AgentConfig,
    resend: OutgoingPrompt[],
  ): void {
    const delay =
      RESTART_BACKOFF_MS[Math.min(attempt - 1, RESTART_BACKOFF_MS.length - 1)];
    console.warn(
      `[pi:${sessionId}:${agent.agentId}] supervisor respawn ${attempt}/${MAX_RESTARTS} in ${delay}ms`,
    );

    // Drop the dead process from the slot (no terminal status — we're reviving)
    // so status reflects the gap and a reconnect won't see a stale process.
    session.agents.delete(agent.agentId);
    this.notifyStatus(sessionId);

    const descriptor = {
      agentId: agent.agentId,
      role: agent.role,
      name: agent.name,
      template: agent.template,
      homeConversationId: agent.homeConversationId,
      autoRelayToPrime: agent.autoRelayToPrime,
    };

    setTimeout(() => {
      const live = this.sessions.get(sessionId);
      // Session disposed or the slot was already revived (e.g. a chat join) in
      // the meantime: nothing to do.
      if (!live || live.agents.has(agent.agentId)) return;
      const respawned = this.spawnAgent(sessionId, live, descriptor, config, {
        restartCount: attempt,
        lastRestartAt: Date.now(),
      });
      this.resendTo(sessionId, agent.agentId, respawned, resend);
      if (!respawned) return;
      if (respawned.role === "subagent") {
        this.handlers.onSubagentUpdate(sessionId, toSubagentInfo(respawned));
      }
    }, delay).unref?.();
  }

  /** Writes prompts to a respawned process, or fails the Runs they serve when
   * it did not start. */
  private resendTo(
    sessionId: string,
    agentId: string,
    respawned: AgentProcess | undefined,
    prompts: OutgoingPrompt[],
  ): void {
    if (prompts.length === 0) return;
    if (!respawned) {
      this.runs.settleOpenFor(sessionId, agentId, "failed");
      return;
    }
    for (const { text, prompt } of prompts) {
      this.writePrompt(sessionId, respawned, text, prompt);
    }
    this.notifyStatus(sessionId);
  }

  /**
   * Per-event-type handlers, keyed by the Pi RPC `type`. Unmapped types
   * (turn_* / auto_retry_* / extension_ui_request etc.) carry no chat-visible
   * signal and are ignored. Defined as a field so dispatch stays a single
   * table lookup.
   */
  private readonly eventHandlers: Record<string, (ctx: EventContext) => void> =
    {
      agent_start: ({ sessionId, agent }) =>
        this.onAgentStart(sessionId, agent),
      message_start: ({ agent, event }) => this.onMessageStart(agent, event),
      message_update: ({ sessionId, agent, descriptor, event }) =>
        this.onMessageDelta(
          sessionId,
          agent,
          descriptor,
          event.assistantMessageEvent,
        ),
      message_end: ({ sessionId, agent, descriptor, event }) =>
        this.onMessageEnd(sessionId, agent, descriptor, event),
      tool_execution_start: ({ sessionId, agent, event }) =>
        this.onToolExecutionStart(sessionId, agent, event),
      queue_update: ({ sessionId, descriptor, event }) =>
        this.onQueueUpdate(sessionId, descriptor, event),
      agent_end: ({ sessionId, agent }) => this.onAgentEnd(sessionId, agent),
      agent_settled: ({ sessionId, agent, event }) =>
        this.onAgentSettled(sessionId, agent, event),
      response: ({ sessionId, agent, event }) =>
        this.onResponse(sessionId, agent, event),
    };

  /** Dispatches one parsed stdout line to the matching per-event handler. */
  private handleStdoutLine(
    sessionId: string,
    agent: AgentProcess,
    line: string,
  ): void {
    const event = parsePiEvent(line);
    logStdoutLine(sessionId, agent.agentId, line, event);
    if (!event) {
      console.error(`[pi:${sessionId}:${agent.agentId}] unparseable: ${line}`);
      return;
    }

    // A replaced, crashed or disposed process can still flush buffered output;
    // it must not drive the live process's Runs or turns. Exit and error
    // handling is wired separately and still runs.
    if (!this.isLive(sessionId, agent)) return;
    const handler = this.eventHandlers[event.type ?? ""];
    handler?.({ sessionId, agent, descriptor: toDescriptor(agent), event });
  }

  /** Begins a turn: marks the agent busy and shows the "thinking" indicator. */
  private onAgentStart(sessionId: string, agent: AgentProcess): void {
    // A turn no prompt started (an extension's, say) still gets a Run, so no
    // stream is unattributable.
    const current = this.runs.current(sessionId, agent.agentId);
    if (current) {
      this.adoptRun(agent, current.id);
    } else {
      this.openRun(sessionId, agent);
    }
    agent.busy = true;
    agent.currentMessageId = null;
    agent.startEmitted = false;
    agent.accum = "";
    agent.thinkingAccum = "";
    agent.lastFinalContent = "";
    this.notifyStatus(sessionId);
    this.emitActivity(sessionId, agent, {
      kind: "thinking",
      label: "Thinking...",
    });
  }

  /**
   * Opens a fresh in-flight assistant message. The `start` event is deferred
   * to the first delta so a tool-only assistant message never opens an empty
   * bubble. Non-assistant messages (user / tool results) are ignored.
   */
  private onMessageStart(agent: AgentProcess, event: PiStdoutEvent): void {
    if (!isAssistantRole(event.message)) return;
    agent.currentMessageId = randomUUID();
    agent.startEmitted = false;
    agent.accum = "";
    agent.thinkingAccum = "";
  }

  /**
   * Accumulates and relays a streaming text/thinking delta. The first delta
   * lazily emits `start` (opening the bubble) and clears the activity
   * indicator, since the streaming bubble itself is now the visual.
   */
  private onMessageDelta(
    sessionId: string,
    agent: AgentProcess,
    descriptor: AgentDescriptor,
    raw: AssistantDelta | undefined,
  ): void {
    const delta = readDelta(raw);
    if (!delta || !agent.currentMessageId) return;

    if (!agent.startEmitted) {
      agent.startEmitted = true;
      this.emit(sessionId, descriptor, {
        type: "start",
        messageId: agent.currentMessageId,
      });
      this.emitActivity(sessionId, agent, null);
    }

    if (delta.kind === "delta") {
      agent.accum += delta.text;
    } else {
      agent.thinkingAccum += delta.text;
    }

    this.emit(sessionId, descriptor, {
      type: delta.kind,
      messageId: agent.currentMessageId,
      delta: delta.text,
    });
  }

  /**
   * Finalizes the in-flight assistant message into its own bubble. Empty
   * (tool-only) messages that never emitted `start` finalize silently. Between
   * messages the "working" indicator returns until the next message or the run
   * ends.
   */
  private onMessageEnd(
    sessionId: string,
    agent: AgentProcess,
    descriptor: AgentDescriptor,
    event: PiStdoutEvent,
  ): void {
    if (!isAssistantRole(event.message)) return;

    if (agent.currentMessageId && agent.startEmitted) {
      this.finalizeMessage(sessionId, agent, descriptor, event);
    }

    recordModelOutcome(agent, event.message);
    agent.currentMessageId = null;
    agent.startEmitted = false;
    agent.accum = "";
    agent.thinkingAccum = "";

    // Between messages the agent is processing/deciding; the next tool call or
    // delta replaces this. (Tool labels themselves persist past their end so
    // the user can read what just ran.)
    this.emitActivity(sessionId, agent, {
      kind: "thinking",
      label: "Thinking...",
    });
  }

  /**
   * Emits the `end` event for the in-flight message and records its text. The
   * event is what gets persisted as a Message and fanned out, so who wakes on it
   * is decided there — this only reports that the turn produced something, and
   * whether it was cut short.
   */
  private finalizeMessage(
    sessionId: string,
    agent: AgentProcess,
    descriptor: AgentDescriptor,
    event: PiStdoutEvent,
  ): void {
    const content =
      assistantTextFromMessage(event.message) || agent.accum || "";
    if (content.trim()) agent.lastFinalContent = content;

    this.recordUsage(sessionId, agent, event);

    this.emit(sessionId, descriptor, {
      type: "end",
      messageId: agent.currentMessageId as string,
      content,
      thinking: agent.thinkingAccum,
      ...(agent.aborted ? { aborted: true } : {}),
    });
  }

  /**
   * Appends the finalized message's token/cost accounting, attributed to the
   * agent and whatever Run it is working under. Fire-and-forget: a usage write
   * must never block or fail the turn it measures. A message Pi sent with no
   * `usage` (an older build, or a provider that omits it) records nothing.
   */
  private recordUsage(
    sessionId: string,
    agent: AgentProcess,
    event: PiStdoutEvent,
  ): void {
    const usage = usageFromMessage(event.message);
    if (!usage) return;
    void this.usage
      .record({
        sessionId,
        agentId: agent.agentId,
        runId: this.runs.current(sessionId, agent.agentId)?.id,
        model: agent.config.model,
        usage,
      })
      .catch((err: unknown) => {
        console.error(`[pi:${sessionId}:${agent.agentId}] usage write`, err);
      });
  }

  /**
   * Surfaces a starting tool call as the ephemeral activity indicator. The
   * descriptive label deliberately persists past the tool's `tool_execution_end`
   * (which we ignore) until the next message streams in or another tool starts,
   * so fast tools stay readable instead of flashing past.
   */
  private onToolExecutionStart(
    sessionId: string,
    agent: AgentProcess,
    event: PiStdoutEvent,
  ): void {
    const toolName = event.toolName ?? "tool";
    this.emitActivity(sessionId, agent, {
      kind: "tool",
      label: toolActivityLabel(toolName, event.args),
      toolName,
    });
  }

  /**
   * Relays Pi's pending steer/follow-up queue to the chat layer so the UI can
   * surface queued nudges and clear them once the agent picks them up. Pi emits
   * this whenever the queue changes (message queued or drained).
   */
  private onQueueUpdate(
    sessionId: string,
    descriptor: AgentDescriptor,
    event: PiStdoutEvent,
  ): void {
    this.emit(sessionId, descriptor, {
      type: "queue",
      steering: toStringArray(event.steering),
      followUp: toStringArray(event.followUp),
    });
  }

  /**
   * Pi answers `started` before a prompt's turn, so a turn that starts while
   * the prompt that opened its Run is unanswered isn't that prompt's, which
   * will queue into it. The turn takes over the Run, so the prompt's answer
   * can no longer settle it.
   */
  private adoptRun(agent: AgentProcess, runId: RunId): void {
    for (const { prompt } of agent.sent.values()) {
      if (prompt.runId === runId) prompt.runId = undefined;
    }
  }

  /** Applies Pi's answer to a command: a prompt's disposition, or an abort. */
  private onResponse(
    sessionId: string,
    agent: AgentProcess,
    event: PiStdoutEvent,
  ): void {
    // Pi answers an abort once idle, which covers one that found no run. An
    // earlier abort's late answer would release a newer abort's held prompts.
    if (event.command === "abort") {
      if (event.id !== agent.pendingAbortId) return;
      agent.pendingAbortId = null;
      this.onAbortAnswered(sessionId, agent, event);
      return;
    }
    const prompt =
      event.command === "prompt" ? takeSent(agent, event.id) : undefined;
    if (prompt) this.onPromptAnswered(sessionId, agent, prompt, event);
  }

  /**
   * Follows a prompt to where Pi put it: a run of its own, the queue of the run
   * in flight, or nowhere, when an extension command or input handler handled
   * it or Pi rejected it.
   */
  private onPromptAnswered(
    sessionId: string,
    agent: AgentProcess,
    prompt: SentPrompt,
    event: PiStdoutEvent,
  ): void {
    if (!event.success) {
      console.error(
        `[pi:${sessionId}:${agent.agentId}] prompt rejected: ${String(event.error)}`,
      );
      this.place(sessionId, agent, prompt.messageId, {
        dropped: "The agent rejected the prompt.",
      });
      this.dropPrompt(
        sessionId,
        agent,
        prompt,
        "failed",
        `Pi rejected the prompt: ${String(event.error)}`,
      );
      return;
    }
    this.followDisposition(
      sessionId,
      agent,
      prompt,
      readDisposition(event.data),
    );
  }

  /** Settles or attributes a prompt by what Pi did with it. */
  private followDisposition(
    sessionId: string,
    agent: AgentProcess,
    prompt: SentPrompt,
    disposition: (typeof DISPOSITIONS)[number] | undefined,
  ): void {
    if (disposition === "handled") {
      this.place(sessionId, agent, prompt.messageId, {
        dropped: "The agent handled the prompt without a reply.",
      });
      this.dropPrompt(sessionId, agent, prompt, "completed");
      return;
    }
    if (disposition === "started")
      this.onPromptStarted(sessionId, agent, prompt);
    this.confirmPlacement(sessionId, agent, prompt, disposition);
  }

  /**
   * Reports the Run Pi's answer put a Message's prompt in: after `started`, the
   * Run onPromptStarted keeps or opens; after `queued`, the Run in flight that
   * will consume it. With no such Run, or no disposition to go on, the prompt
   * is reported dropped rather than guessed at.
   */
  private confirmPlacement(
    sessionId: string,
    agent: AgentProcess,
    prompt: SentPrompt,
    disposition: (typeof DISPOSITIONS)[number] | undefined,
  ): void {
    const current = this.runs.current(sessionId, agent.agentId);
    if (disposition && current) {
      this.place(sessionId, agent, prompt.messageId, {
        runId: current.id,
        confirmed: true,
        ...(disposition === "queued" ? { queued: true } : {}),
      });
      return;
    }
    this.place(sessionId, agent, prompt.messageId, {
      dropped: disposition
        ? "The agent took the prompt, but no run to follow it in."
        : "The agent did not say what it did with the prompt.",
    });
  }

  /**
   * The prompt starts Pi's next run, so that run is its Run. A prompt written
   * while the manager thought the agent busy, whose run had already settled,
   * gets one of its own rather than an unattributed one.
   */
  private onPromptStarted(
    sessionId: string,
    agent: AgentProcess,
    prompt: SentPrompt,
  ): void {
    const current = this.runs.current(sessionId, agent.agentId);
    if (prompt.runId && current?.id === prompt.runId) return;
    this.openRun(sessionId, agent, prompt);
  }

  /**
   * Settles the Run a prompt opened when Pi started nothing for it, and frees
   * the agent once no other Run or answer is outstanding.
   */
  private dropPrompt(
    sessionId: string,
    agent: AgentProcess,
    prompt: SentPrompt,
    status: SettledStatus,
    error?: unknown,
  ): void {
    const current = this.runs.current(sessionId, agent.agentId);
    const opened = current !== undefined && current.id === prompt.runId;
    if (current && !opened) return;
    // Freed before the Run settles, so a wake released on settle finds it idle.
    agent.busy = agent.sent.size > 0;
    if (opened) this.runs.settle(current.id, status, error);
    this.notifyStatus(sessionId);
  }

  /**
   * Frees an agent the abort left with no run, whose forgotten prompts' answers
   * would otherwise never clear `busy`, then writes the prompts held meanwhile.
   * A run still open, as after a failed abort, releases them when it settles.
   */
  private onAbortAnswered(
    sessionId: string,
    agent: AgentProcess,
    event: PiStdoutEvent,
  ): void {
    if (!event.success) {
      console.error(
        `[pi:${sessionId}:${agent.agentId}] abort rejected: ${String(event.error)}`,
      );
    }
    if (this.runs.current(sessionId, agent.agentId)) return;
    agent.busy = agent.sent.size > 0;
    this.notifyStatus(sessionId);
    this.releaseHeldPrompts(sessionId, agent);
  }

  /** Ends an abort, writing the prompts held while it landed. */
  private releaseHeldPrompts(sessionId: string, agent: AgentProcess): void {
    agent.aborted = false;
    for (const { text, prompt } of agent.heldPrompts.splice(0)) {
      this.deliverPrompt(sessionId, agent, text, prompt);
    }
  }

  /**
   * Ends a turn. Pi's run, and so the Run, may go on to another: a retry,
   * compaction, or a follow-up queued as the turn ended.
   */
  private onAgentEnd(sessionId: string, agent: AgentProcess): void {
    console.log(
      `[pi:${sessionId}:${agent.agentId}] agent_end`,
      JSON.stringify({
        role: agent.role,
        lastContentLength: agent.lastFinalContent.length,
        aborted: agent.aborted,
      }),
    );
    agent.currentMessageId = null;
    agent.startEmitted = false;
    agent.accum = "";
    agent.thinkingAccum = "";
    agent.lastFinalContent = "";
  }

  /**
   * Ends Pi's run, which can span several turns. Clears busy + the activity
   * indicator, and settles the Run.
   */
  private onAgentSettled(
    sessionId: string,
    agent: AgentProcess,
    event: PiStdoutEvent,
  ): void {
    const cancelled = agent.aborted || event.aborted === true;
    const failed = agent.modelFailed;
    const failure = failed ? agent.modelError : undefined;
    // A prompt Pi has yet to answer may still start a run.
    agent.busy = agent.sent.size > 0;
    // Cleared before the Run settles, so a wake released on settle goes to Pi
    // and opens its own Run ahead of the prompts held during the abort.
    agent.aborted = false;
    agent.modelFailed = false;
    agent.modelError = undefined;

    // Emitted before the Run settles, so the run's last event still carries its
    // id. An aborted run was cut short: that is a cancellation, not a finish. A
    // run whose last model call failed didn't finish either.
    this.emitActivity(sessionId, agent, null);
    this.runs.settleOpenFor(
      sessionId,
      agent.agentId,
      cancelled ? "cancelled" : failed ? "failed" : "completed",
      cancelled ? undefined : failure,
    );
    // After settling, so the lobby hears once how the run ended.
    this.notifyStatus(sessionId);
    this.releaseHeldPrompts(sessionId, agent);
  }

  /**
   * Emits a run-level activity change and records it on the agent so a client
   * joining mid-run can replay it (see {@link listActivities}). The value is
   * never persisted to disk; it lives only on the in-memory process.
   */
  private emitActivity(
    sessionId: string,
    agent: AgentProcess,
    activity: AgentActivity | null,
  ): void {
    agent.lastActivity = activity;
    this.emit(sessionId, toDescriptor(agent), { type: "activity", activity });
  }

  /**
   * Returns the current run-level activity for each of a session's live agents
   * (Prime + sub-agents) that has one, so a joining client can replay it. Agents
   * that are idle (or have streamed past their activity) are omitted.
   */
  listActivities(
    sessionId: string,
  ): { conversationId: string; activity: AgentActivity }[] {
    const session = this.sessions.get(sessionId);
    if (!session) return [];
    const entries: { conversationId: string; activity: AgentActivity }[] = [];
    for (const agent of session.agents.values()) {
      if (agent.lastActivity) {
        entries.push({
          conversationId: agent.homeConversationId,
          activity: agent.lastActivity,
        });
      }
    }
    return entries;
  }

  /** Emits an error (and resets state) for an in-flight assistant message. */
  private failInFlight(
    sessionId: string,
    agent: AgentProcess,
    message: string,
  ): void {
    this.dropUnanswered(sessionId, agent);
    if (!agent.busy && !agent.currentMessageId) return;
    const messageId = agent.currentMessageId ?? undefined;
    agent.currentMessageId = null;
    agent.startEmitted = false;
    agent.accum = "";
    agent.thinkingAccum = "";
    agent.lastFinalContent = "";
    agent.busy = false;
    agent.aborted = false;
    agent.modelFailed = false;
    agent.modelError = undefined;
    const descriptor = {
      agentId: agent.agentId,
      role: agent.role,
      name: agent.name,
      homeConversationId: agent.homeConversationId,
    };
    this.emit(sessionId, descriptor, { type: "error", messageId, message });
    this.emitActivity(sessionId, agent, null);
    this.runs.settleOpenFor(sessionId, agent.agentId, "failed", message);
    this.notifyStatus(sessionId);
  }

  /**
   * Drops a crashed/exited agent from its session. If a sub-agent was still
   * marked active (i.e. it wasn't intentionally killed), it transitions to
   * `terminalStatus` and the roster is updated.
   */
  private removeAgent(
    sessionId: string,
    agent: AgentProcess,
    terminalStatus: SubagentStatus,
  ): void {
    const session = this.sessions.get(sessionId);
    const current = session?.agents.get(agent.agentId);
    if (!session || current !== agent) return;
    session.agents.delete(agent.agentId);

    if (agent.role === "subagent" && agent.status === "active") {
      agent.status = terminalStatus;
      this.handlers.onSubagentUpdate(sessionId, toSubagentInfo(agent));
    }
    this.notifyStatus(sessionId);
  }

  /** Supplies the lookup that tells a respawned Prime from a fresh session's. */
  useTranscript(hasTranscript: (sessionId: string) => Promise<boolean>): void {
    this.hasTranscript = hasTranscript;
  }

  /** Whether the session already has messages; false if the lookup fails. */
  private async transcriptExists(sessionId: string): Promise<boolean> {
    try {
      return await this.hasTranscript(sessionId);
    } catch (err) {
      console.warn(`[pi:${sessionId}] failed to read the transcript:`, err);
      return false;
    }
  }

  /** Records that the session has messages a later Prime process won't hold. */
  private markTranscript(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) session.hasTranscript = true;
  }
}

/** Marks the session as having messages when its transcript lookup found some. */
function noteTranscript(session: SessionAgents, hadTranscript: boolean): void {
  if (hadTranscript) session.hasTranscript = true;
}
