import {
  type ChatMessage,
  type ConnectorKind,
  type MessageDelivery,
  PI_AGENT,
  type Resource,
  type SubagentInfo,
} from "@tangent/shared/contracts.ts";
import { type Response, Router } from "express";
import { z } from "zod";

import type { A2aPeerGateway } from "../a2a/a2aPeerGateway.ts";
import type { ConnectorRegistry } from "../connectors/connectorRegistry.ts";
import { piCredential } from "../connectors/credentials.ts";
import { subagentAuthor } from "../connectors/participantAuthor.ts";
import { ContextEngine, projectRoom } from "../conversation/context.ts";
import {
  type ConversationRouter,
  type CrossPostResult,
  isHumanRequest,
} from "../conversation/conversationRouter.ts";
import type { MembershipRegistry } from "../conversation/membershipRegistry.ts";
import {
  homeConversationFor,
  orchestratorConversationFor,
  orchestratorIdentity,
} from "../conversation/participantRegistry.ts";
import type { ParticipantService } from "../conversation/participantService.ts";
import { reactionSpec } from "../conversation/reaction.ts";
import type { ReactorRegistry } from "../conversation/reactorRegistry.ts";
import { requireCredential } from "../middleware/requireCredential.ts";
import { getValidated, validate } from "../middleware/validate.ts";
import { parseThinkingLevel } from "../pi/agentConfig.ts";
import type { SpawnedSubagent } from "../pi/piAgentManager.ts";
import type { RunRegistry } from "../runs/runRegistry.ts";
import { subagentRoster } from "../sockets/sessionRoster.ts";
import type { RecordAgentInput, SessionStore } from "../store/sessionStore.ts";

/** Spawn a sub-agent; `sessionId` and `name` identify and label it. */
export const spawnSchema = z.object({
  sessionId: z.string(),
  name: z.string(),
  template: z.string().optional(),
  systemPrompt: z.string().optional(),
  tools: z.array(z.string()).optional(),
  model: z.string().optional(),
  thinkingDepth: z.string().optional(),
  task: z.string().optional(),
  /** Where to host the sub-agent. Defaults to `local`. */
  environment: z.enum(["local", "remote"]).optional(),
  /** The specific remote host to spawn into; ignored for a local sub-agent. */
  environmentId: z.string().optional(),
  /**
   * Whether Prime reacts to the sub-agent's finalized turns (`true`) or only to
   * `message_prime` (`false`). Omitted falls back to the template/bundle default.
   */
  autoRelayToPrime: z.boolean().optional(),
});
export type SpawnInput = z.infer<typeof spawnSchema>;

/** Attach an A2A agent that already runs as a service, by its card's base URL. */
export const attachSchema = z.object({
  sessionId: z.string(),
  endpointUrl: z.url(),
  name: z.string().optional(),
  /**
   * Join the peer into the shared room — the orchestrator's Conversation, where
   * the humans are — as an opaque member woken when addressed, rather than
   * giving it only a private point-to-point thread.
   */
  sharedRoom: z.boolean().optional(),
});
export type AttachInput = z.infer<typeof attachSchema>;

/** A sub-agent's report back to Prime. */
export const reportSchema = z.object({
  sessionId: z.string(),
  agentId: z.string(),
  text: z.string(),
});
export type ReportInput = z.infer<typeof reportSchema>;

/**
 * Deliver a Prime-issued directive to a sub-agent. `delivery` says what a
 * directive that finds the sub-agent mid-run does: `steer` (the default) lands
 * after its current tool call, `followUp` waits until its run fully stops.
 */
export const messageSchema = reportSchema.extend({
  delivery: z.enum(["steer", "followUp"]).optional(),
});
export type MessageInput = z.infer<typeof messageSchema>;

/**
 * What became of a directive that was posted to a sub-agent:
 * - `started`: it was idle, so the directive opens a fresh run;
 * - `steered`: handed to its run in flight as a steer;
 * - `queued`: held until that run ends, as a follow-up or by admission;
 * - `sent`: handed to a far end that takes no delivery mode, which decides
 *   itself when a mid-run message is read.
 */
export type DirectiveOutcome = "started" | "steered" | "queued" | "sent";

/** Connectors that pass `delivery` through to the agent's runtime. */
const STEERABLE: ReadonlySet<ConnectorKind> = new Set([
  "pi-stdio",
  "remote-env",
]);

/** What posting a directive did for its addressee. */
interface DirectivePost {
  /** Why it did not reach the addressee, when it did not. */
  refused?: string;
  /** Admission parked the wake until the addressee's open Run settles. */
  held: boolean;
}

/** Terminate a sub-agent, optionally marking its work completed. */
export const killSchema = z.object({
  sessionId: z.string(),
  agentId: z.string(),
  completed: z.boolean().optional(),
});
export type KillInput = z.infer<typeof killSchema>;

/** `?sessionId=` for listing a session's sub-agents. */
export const listQuerySchema = z.object({
  sessionId: z.string(),
});
export type ListQuery = z.infer<typeof listQuerySchema>;

/**
 * `?sessionId=&limit=` for reading the shared transcript. `conversationId` +
 * `participantId` opt into a per-Membership context projection of one
 * Conversation (unified-model §9.6); omitting them keeps the session-wide tail.
 */
export const roomQuerySchema = z.object({
  sessionId: z.string(),
  limit: z.string().optional(),
  messageId: z.string().min(1).optional(),
  conversationId: z.string().optional(),
  participantId: z.string().optional(),
});
export type RoomQuery = z.infer<typeof roomQuerySchema>;

/** Default and maximum number of transcript messages `read_room` returns. */
const DEFAULT_ROOM_LIMIT = 30;
const MAX_ROOM_LIMIT = 200;

/** The connector a spawn request's `environment` names. */
function spawnKind(environment: SpawnInput["environment"]): ConnectorKind {
  return environment === "remote" ? "remote-env" : "pi-stdio";
}

/**
 * Posts a freshly spawned sub-agent's first task into its Conversation. A
 * failure to deliver is logged, not thrown: the sub-agent already exists, so it
 * must not read as a failed spawn Prime might retry.
 */
async function postInitialTask(
  store: SessionStore,
  router: ConversationRouter,
  body: SpawnInput,
  info: SubagentInfo,
): Promise<void> {
  const fromConversation = await orchestratorConversationFor(
    store,
    body.sessionId,
  );
  await postDirective(
    router,
    body.sessionId,
    info.id,
    info.conversationId,
    body.task,
    fromConversation,
  ).catch((err: unknown) => {
    console.error(`[agents] initial task for ${info.id} failed:`, err);
  });
}

/**
 * Installs a `supervise` reactor so the orchestrator is woken on any termination
 * cause surfaced in a freshly spawned sub-agent's Conversation — a budget
 * exhausted, a failed Run, a dropped connection — which otherwise lands as a
 * system notice that no membership reaction fires on. Best-effort: a failure to
 * install must not read as a failed spawn Prime might retry. Idempotent, since
 * the store keys a reactor by its scope.
 */
async function installSupervisor(
  reactors: ReactorRegistry,
  store: SessionStore,
  sessionId: string,
  subagentConversationId: string,
): Promise<void> {
  try {
    const { orchestratorId, homeConversationId } = await orchestratorIdentity(
      store,
      sessionId,
    );
    await reactors.install({
      sessionId,
      participantId: orchestratorId,
      spec: { name: "supervise" },
      scope: {
        memberships: [
          {
            conversationId: subagentConversationId,
            participantId: orchestratorId,
          },
        ],
        homeConversationId,
      },
    });
  } catch (err) {
    console.error(
      `[agents] failed to install supervisor for ${subagentConversationId}:`,
      err,
    );
  }
}

/**
 * Removes the `supervise` reactor {@link installSupervisor} installed for a
 * sub-agent, so a killed worker's dead thread stops showing in the workflow
 * view. Best-effort: a stale reactor watching a quiet thread is harmless, so a
 * failure here is logged, not surfaced.
 */
async function removeSupervisor(
  reactors: ReactorRegistry,
  store: SessionStore,
  sessionId: string,
  agentId: string,
): Promise<void> {
  try {
    const { orchestratorId } = await orchestratorIdentity(store, sessionId);
    const home = await homeConversationFor(store, sessionId, agentId);
    const installed = await reactors.listForParticipant(
      sessionId,
      orchestratorId,
    );
    const supervisor = installed.find(
      (record) =>
        record.spec.name === "supervise" &&
        record.scope.memberships.some(
          (member) => member.conversationId === home,
        ),
    );
    if (supervisor) await reactors.remove(supervisor.id);
  } catch (err) {
    console.error(`[agents] failed to remove supervisor for ${agentId}:`, err);
  }
}

/** The roster row a freshly spawned sub-agent is persisted as. */
function subagentRecord(
  body: SpawnInput,
  { info, tools, systemPrompt, autoRelayToPrime }: SpawnedSubagent,
): RecordAgentInput {
  return {
    id: info.id,
    role: "subagent",
    name: info.name,
    purpose: body.task,
    status: "active",
    model: info.model,
    thinkingDepth: info.thinkingDepth,
    template: info.template,
    tools,
    systemPrompt,
    autoRelayToPrime,
    connector: info.connector,
    homeConversationId: info.conversationId,
  };
}

/**
 * Spawns a sub-agent (resolving its model/thinking) on the connector its
 * requested environment names, persists it so the roster survives a restart, and
 * posts its initial task. The row is awaited before the task is posted, so the
 * sub-agent's Memberships are derived from its persisted facts rather than from
 * a default.
 */
async function handleSpawn(
  store: SessionStore,
  connectors: ConnectorRegistry,
  router: ConversationRouter,
  runs: RunRegistry,
  reactors: ReactorRegistry,
  body: SpawnInput,
  res: Response,
): Promise<void> {
  const kind = spawnKind(body.environment);
  const connector = connectors.spawner(kind);
  if (!connector) {
    res.status(400).json({ error: `Cannot spawn a ${kind} sub-agent.` });
    return;
  }

  const audienceParticipantId = runs.audienceFor(body.sessionId, PI_AGENT.id);
  try {
    const spawnResult = connector.spawn(body.sessionId, {
      name: body.name,
      template: body.template,
      systemPrompt: body.systemPrompt,
      tools: body.tools,
      model: body.model,
      thinkingDepth: parseThinkingLevel(body.thinkingDepth),
      environment: body.environment,
      environmentId: body.environmentId,
      autoRelayToPrime: body.autoRelayToPrime,
      audienceParticipantId,
    });
    const { info } = spawnResult;
    if (audienceParticipantId) {
      runs.recordAudience(body.sessionId, info.id, audienceParticipantId);
    }
    await store.recordAgent(body.sessionId, subagentRecord(body, spawnResult));
    // Watch the sub-agent's thread before its first task runs, so any cause it
    // surfaces wakes the orchestrator to re-assess. Best-effort inside.
    await installSupervisor(
      reactors,
      store,
      body.sessionId,
      info.conversationId,
    );
    res.json({ subagent: info });
    // Answered first: the sub-agent exists either way, and a failure to post its
    // first task must not read as a failed spawn Prime might retry.
    await postInitialTask(store, router, body, info);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
}

/**
 * Attaches an A2A agent to the session. Nothing is created: the agent already
 * runs somewhere, so this reads its Agent Card and records the tab. A card that
 * cannot be read is the request failing, not a tab that never works — which is
 * why, unlike a spawn, there is nothing to undo on the way out.
 */
async function handleAttach(
  a2a: A2aPeerGateway,
  store: SessionStore,
  participants: ParticipantService,
  body: AttachInput,
  res: Response,
): Promise<void> {
  try {
    const subagent = await a2a.attach(body.sessionId, {
      endpointUrl: body.endpointUrl,
      name: body.name,
    });
    if (body.sharedRoom) {
      const room = await orchestratorConversationFor(store, body.sessionId);
      await participants.join(body.sessionId, subagent.id, room, {
        reaction: reactionSpec("mentionsMe"),
        transcriptVisibility: "opaque",
      });
    }
    res.json({ subagent });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    res
      .status(400)
      .json({ error: `Couldn't attach ${body.endpointUrl}: ${message}` });
  }
}

/**
 * Posts a Prime-issued directive into a sub-agent's Conversation, addressed to
 * it. Surfacing and delivery are the same act: the sub-agent reacts because it
 * was addressed, and the bubble the user reads is the Message that woke it.
 * Skips an empty or whitespace-only task.
 *
 * Prime writes this from its own Conversation, so it is a cross-Conversation
 * post: authorized by Prime's Membership in the sub-agent's thread, recorded as
 * having arrived from elsewhere, and kept inside the wave Prime is already in.
 */
async function postDirective(
  router: ConversationRouter,
  sessionId: string,
  agentId: string,
  conversationId: string,
  text: string | undefined,
  fromConversation: string,
  delivery?: MessageDelivery,
): Promise<DirectivePost> {
  if (!text?.trim()) return { held: false };
  const result = await router.postToConversation({
    sessionId,
    conversationId,
    fromConversation,
    author: PI_AGENT,
    content: text,
    mentions: [agentId],
    ingress: "tool",
    delivery,
  });
  return directivePost(result, agentId);
}

/** What a cross-Conversation post did for the directive's addressee. */
function directivePost(
  { message, refused, held = [] }: CrossPostResult,
  agentId: string,
): DirectivePost {
  // Nothing was posted at all: the refusal is about Prime, not the recipient.
  if (!message) return { refused: refused[0]?.reason, held: false };
  return {
    refused: refused.find((entry) => entry.participantId === agentId)?.reason,
    held: held.includes(agentId),
  };
}

/**
 * What a directive did. `busy` is read before posting, because the directive
 * itself may open the Run; a held wake is queued whatever `delivery` asked for.
 */
function directiveOutcome(
  busy: boolean,
  held: boolean,
  delivery: MessageDelivery,
  kind: ConnectorKind,
): DirectiveOutcome {
  if (held) return "queued";
  if (!busy) return "started";
  if (!STEERABLE.has(kind)) return "sent";
  return delivery === "steer" ? "steered" : "queued";
}

/**
 * Posts a Prime-issued directive into the sub-agent's Conversation. Prime hears
 * about a sub-agent that did not wake, because a directive that reaches nobody
 * looks exactly like one that worked, and hears whether a busy sub-agent was
 * steered or left to read it only once its current run ends.
 */
async function handleMessage(
  store: SessionStore,
  connectors: ConnectorRegistry,
  router: ConversationRouter,
  runs: RunRegistry,
  body: MessageInput,
  res: Response,
): Promise<void> {
  if (!body.text.trim()) {
    res.json({ ok: false, error: "The message is empty; nothing was sent." });
    return;
  }
  const delivery = body.delivery ?? "steer";
  const busy = Boolean(runs.current(body.sessionId, body.agentId));
  const { refused, held } = await postDirective(
    router,
    body.sessionId,
    body.agentId,
    await homeConversationFor(store, body.sessionId, body.agentId),
    body.text,
    await orchestratorConversationFor(store, body.sessionId),
    delivery,
  );
  if (refused) {
    res.json({ ok: false, error: refused });
    return;
  }
  const { kind } = connectors.resolve(body.sessionId, body.agentId).descriptor;
  res.json({
    ok: true,
    outcome: directiveOutcome(busy, held, delivery, kind),
  });
}

/**
 * Posts a sub-agent's report into its own thread, addressed to Prime. A thin
 * alias over the same post `/message` makes: `message_prime` reaches Prime by
 * addressing it, not by a dedicated relay.
 */
async function handleReport(
  store: SessionStore,
  connectors: ConnectorRegistry,
  router: ConversationRouter,
  body: ReportInput,
  res: Response,
): Promise<void> {
  const { sessionId, agentId, text } = body;
  const author = subagentAuthor(connectors, sessionId, agentId);
  if (!author) {
    res.status(404).json({ error: "That sub-agent is no longer available." });
    return;
  }

  await router.post({
    sessionId,
    conversationId: await homeConversationFor(store, sessionId, agentId),
    author,
    content: text,
    mentions: [(await orchestratorIdentity(store, sessionId)).orchestratorId],
    ingress: "tool",
  });
  res.json({ ok: true });
}

/** Terminates a sub-agent, optionally marking its work completed. */
async function handleKill(
  connectors: ConnectorRegistry,
  store: SessionStore,
  reactors: ReactorRegistry,
  body: KillInput,
  res: Response,
): Promise<void> {
  const { sessionId, agentId } = body;
  connectors
    .resolve(sessionId, agentId)
    .kill(sessionId, agentId, body.completed ?? false);
  await removeSupervisor(reactors, store, sessionId, agentId);
  res.json({ ok: true });
}

/**
 * Lists a session's sub-agents as the chat's agents pill does: the live ones
 * across every connector plus finished ones nobody has dismissed yet.
 */
async function handleList(
  store: SessionStore,
  connectors: ConnectorRegistry,
  query: ListQuery,
  res: Response,
): Promise<void> {
  res.json({
    subagents: await subagentRoster(store, connectors, query.sessionId),
  });
}

/** Clamps a requested room limit to the allowed range, or the default. */
function roomLimit(requested: string | undefined): number {
  const value = Number(requested);
  if (Number.isFinite(value) && value > 0)
    return Math.min(value, MAX_ROOM_LIMIT);
  return DEFAULT_ROOM_LIMIT;
}

/** An exact reference resolves only an original human request; ordinary room reads keep their tail. */
function roomPage(
  messages: ChatMessage[],
  query: RoomQuery,
  digests?: Resource[],
) {
  if (query.messageId) {
    const match = messages.find(
      (message) => message.id === query.messageId && isHumanRequest(message),
    );
    return { messages: match ? [match] : [] };
  }
  return { messages: messages.slice(-roomLimit(query.limit)), digests };
}

/**
 * Returns a transcript tail. With `conversationId` + `participantId` and a wired
 * context engine, it is that Conversation projected through the reader's
 * {@link import("../conversation/context.ts").ContextPolicy} — verbatim tail plus
 * any digests; otherwise the session-wide tail, unchanged.
 */
async function handleRoom(
  store: SessionStore,
  query: RoomQuery,
  res: Response,
  context: ContextEngine | undefined,
  memberships: MembershipRegistry | undefined,
): Promise<void> {
  if (context && memberships && query.conversationId && query.participantId) {
    const { messages, digests } = await projectRoom(
      context,
      store,
      memberships,
      {
        sessionId: query.sessionId,
        conversationId: query.conversationId,
        participantId: query.participantId,
      },
    );
    res.json(roomPage(messages, query, digests));
    return;
  }
  res.json(roomPage(await store.getMessages(query.sessionId), query));
}

/**
 * Internal API used only by the orchestrator extension running inside each Pi
 * process. It lets Prime spawn/message/kill/list sub-agents and lets any agent
 * read the shared transcript. Guarded by the Pi connector's credential — the
 * token those processes inherited at spawn — so arbitrary local callers can't
 * drive agents.
 */
export function createInternalAgentsRouter(
  store: SessionStore,
  connectors: ConnectorRegistry,
  conversations: ConversationRouter,
  a2a: A2aPeerGateway,
  participants: ParticipantService,
  runs: RunRegistry,
  reactors: ReactorRegistry,
  context?: ContextEngine,
  memberships?: MembershipRegistry,
): Router {
  const router = Router();

  router.use(requireCredential(piCredential));

  router.post("/spawn", validate({ body: spawnSchema }), (req, res) =>
    handleSpawn(
      store,
      connectors,
      conversations,
      runs,
      reactors,
      getValidated<SpawnInput>(req).body,
      res,
    ),
  );

  router.post("/attach", validate({ body: attachSchema }), (req, res) =>
    handleAttach(
      a2a,
      store,
      participants,
      getValidated<AttachInput>(req).body,
      res,
    ),
  );

  router.post("/message", validate({ body: messageSchema }), (req, res) =>
    handleMessage(
      store,
      connectors,
      conversations,
      runs,
      getValidated<MessageInput>(req).body,
      res,
    ),
  );

  router.post("/report", validate({ body: reportSchema }), (req, res) =>
    handleReport(
      store,
      connectors,
      conversations,
      getValidated<ReportInput>(req).body,
      res,
    ),
  );

  router.post("/kill", validate({ body: killSchema }), (req, res) =>
    handleKill(
      connectors,
      store,
      reactors,
      getValidated<KillInput>(req).body,
      res,
    ),
  );

  router.get("/list", validate({ query: listQuerySchema }), (req, res) =>
    handleList(
      store,
      connectors,
      getValidated<unknown, unknown, ListQuery>(req).query,
      res,
    ),
  );

  router.get("/room", validate({ query: roomQuerySchema }), (req, res) =>
    handleRoom(
      store,
      getValidated<unknown, unknown, RoomQuery>(req).query,
      res,
      context,
      memberships,
    ),
  );

  return router;
}
