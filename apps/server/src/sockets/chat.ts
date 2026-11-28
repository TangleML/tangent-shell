import type { IncomingHttpHeaders } from "node:http";

import {
  type AgentAbortPayload,
  type AgentSetModelPayload,
  type ArtifactPinPayload,
  type ArtifactUnpinPayload,
  type ChatAuthor,
  type ChatCommandRun,
  type ChatJoinPayload,
  type ChatMessage,
  type ChatMessagePayload,
  type ConversationHistoryPayload,
  type ConversationSubscribePayload,
  DEFAULT_USER,
  humanAuthor,
  type MemoryConfirmPayload,
  type MemoryDismissPayload,
  PI_AGENT,
  type Run,
  type Session,
  SocketEvents,
  type SubagentDismissPayload,
  type SubagentRosterPayload,
  SYSTEM_AUTHOR,
  type TriggerRosterPayload,
} from "@tangent/shared/contracts.ts";
import type { Server, Socket } from "socket.io";

import { resolveUserIdentity } from "../auth/identity.ts";
import type { ConnectorRegistry } from "../connectors/connectorRegistry.ts";
import type { ConversationRouter } from "../conversation/conversationRouter.ts";
import {
  orchestratorConversationFor,
  type OrchestratorIdentity,
  orchestratorIdentity,
  participantForConversation,
} from "../conversation/participantRegistry.ts";
import type { ParticipantService } from "../conversation/participantService.ts";
import type { MemoryManager } from "../pi/memory.ts";
import { type PiAgentManager, PRIME_AGENT_ID } from "../pi/piAgentManager.ts";
import type { TriggerEngine } from "../pi/triggers/triggerEngine.ts";
import type { Membership } from "../store/membershipStore.ts";
import type { SessionAgent, SessionStore } from "../store/sessionStore.ts";
import { type BusyNotices, busyNoticeText } from "./busyNotice.ts";
import {
  handleArtifactPin,
  handleArtifactUnpin,
  replayArtifacts,
} from "./chatArtifacts.ts";
import {
  handleMemoryConfirm,
  handleMemoryDismiss,
  type MemoryRememberedHandler,
} from "./chatMemory.ts";
import { type MentionCandidate, resolveMentions } from "./mentions.ts";
import type { PresenceTracker } from "./presenceTracker.ts";
import { roomFor, roomForConversation } from "./rooms.ts";
import {
  dismissSubagent,
  emitPrimeSelection,
  ensureSessionAgents,
  handleAgentSetModel,
  handleSessionStatusSubscribe,
  replayAgentActivities,
  type SubagentDismissedEmitter,
  subagentRoster,
  type UiCommandEmitter,
} from "./sessionRoster.ts";

/** Shared dependencies wired into every connected socket's chat handlers. */
export interface ChatHandlerDeps {
  io: Server;
  store: SessionStore;
  pi: PiAgentManager;
  connectors: ConnectorRegistry;
  conversations: ConversationRouter;
  memory: MemoryManager;
  onRemembered: MemoryRememberedHandler;
  triggerEngine: TriggerEngine;
  emitUiCommand: UiCommandEmitter;
  emitSubagentDismissed: SubagentDismissedEmitter;
  participantService: ParticipantService;
  presence: PresenceTracker;
  busyNotices: BusyNotices;
}

/**
 * Cancels a participant's Run through whichever connector holds it. The client
 * names the Run when it is tracking one; otherwise the connector cancels
 * whatever that participant has open. A refusal (a transport with no cancel
 * protocol, or nothing running) is logged rather than surfaced: the user asked
 * to stop something that isn't stoppable, and a system message in the thread
 * would be noise.
 */
async function handleAgentAbort(
  store: SessionStore,
  connectors: ConnectorRegistry,
  payload: AgentAbortPayload,
): Promise<void> {
  const sessionId = payload?.sessionId;
  const conversationId = payload?.conversationId;
  if (!sessionId || !conversationId) return;

  // The client cancels by Conversation; a Run belongs to the participant that
  // owns it, so map back before asking its connector to stop.
  const participantId = await participantForConversation(
    store,
    sessionId,
    conversationId,
  );
  const { cancelled, reason } = connectors.cancelRun({
    sessionId,
    participantId,
    runId: payload.runId,
  });
  if (cancelled) return;
  console.log(`[runs] cancel refused for ${participantId}: ${reason}`);
}

/** Wires one connected socket's chat and agent listeners. */
function wireSocket(socket: Socket, deps: ChatHandlerDeps): void {
  const { io, store, pi, connectors } = deps;

  // Resolved once per connection: the identity is the connection's, and the
  // client never gets a say in who its messages are attributed to.
  const handshakeToken = socket.handshake.auth?.token;
  const author = resolveSocketAuthor(
    socket.handshake.headers,
    typeof handshakeToken === "string" ? handshakeToken : undefined,
  );

  // (sessionId\0participantId) pairs whose presence this socket is holding up,
  // so the last of a person's tabs to close is what marks them detached.
  const tracked = new Set<string>();

  socket.on(SocketEvents.ChatJoin, (payload: ChatJoinPayload) => {
    void handleChatJoin(socket, deps, author, payload);
    void markPresent(deps, author, payload?.sessionId, tracked);
  });

  socket.on(
    SocketEvents.ConversationSubscribe,
    (payload: ConversationSubscribePayload) =>
      void handleConversationSubscribe(socket, deps, author, payload),
  );

  socket.on("disconnect", () => markAbsent(deps, tracked));

  socket.on(SocketEvents.ChatMessage, (payload: ChatMessagePayload) =>
    handleChatMessage(socket, deps, author, payload),
  );

  socket.on(
    SocketEvents.AgentAbort,
    (payload: AgentAbortPayload) =>
      void handleAgentAbort(store, connectors, payload),
  );

  socket.on(SocketEvents.AgentSetModel, (payload: AgentSetModelPayload) =>
    handleAgentSetModel(io, store, pi, payload),
  );

  socket.on(
    SocketEvents.SubagentDismiss,
    (payload: SubagentDismissPayload) =>
      void handleSubagentDismiss(deps, author, payload).catch(
        (error: unknown) =>
          console.error("[chat] sub-agent dismiss failed:", error),
      ),
  );

  wireMemoryAndArtifacts(socket, deps);
}

/** Wires the memory, artifact, session-status, and reserved terminal listeners. */
function wireMemoryAndArtifacts(socket: Socket, deps: ChatHandlerDeps): void {
  const { store, pi, connectors, memory, onRemembered, emitUiCommand } = deps;

  socket.on(SocketEvents.MemoryConfirm, (payload: MemoryConfirmPayload) =>
    handleMemoryConfirm(store, connectors, memory, onRemembered, payload),
  );

  socket.on(SocketEvents.MemoryDismiss, (payload: MemoryDismissPayload) =>
    handleMemoryDismiss(store, connectors, memory, payload),
  );

  socket.on(SocketEvents.ArtifactPin, (payload: ArtifactPinPayload) =>
    handleArtifactPin(store, emitUiCommand, payload),
  );

  socket.on(SocketEvents.ArtifactUnpin, (payload: ArtifactUnpinPayload) =>
    handleArtifactUnpin(store, emitUiCommand, payload),
  );

  // Subscribe to the sessions lobby: join the shared room (so future status
  // changes broadcast here) and seed the socket with the current snapshot.
  socket.on(SocketEvents.SessionStatusSubscribe, () =>
    handleSessionStatusSubscribe(socket, pi),
  );

  // Terminal streaming channel is reserved for a later phase. Registered
  // here so the protocol is stable; it currently emits nothing.
  socket.on(SocketEvents.TerminalData, () => {
    // no-op stub
  });
}

/**
 * Registers chat (and a reserved terminal) handlers on the Socket.IO server.
 *
 * Clients join one room per session and receive history on join. Each session is
 * backed by a long-lived Pi agent process; a posted message is persisted,
 * broadcast to the room, and delivered to whoever reacts to it.
 */
export function registerChatHandlers(deps: ChatHandlerDeps): void {
  deps.io.on("connection", (socket: Socket) => wireSocket(socket, deps));
}

/**
 * Lazily (re)spawns Prime, revives the session's sub-agents, and re-arms its
 * schedules (all idempotent) in case the server restarted. An archived session
 * is asleep: viewing it only loads its triggers for the roster.
 */
async function wakeOnJoin(
  deps: ChatHandlerDeps,
  session: Session,
): Promise<void> {
  const { store, pi, connectors, triggerEngine } = deps;
  if (session.archived) {
    triggerEngine.load(session.id, session.rootPath);
    return;
  }
  await ensureSessionAgents(store, pi, connectors, session);
  triggerEngine.sync(session.id, session.rootPath);
}

/** Joins the session room, then replays history and the sub-agent roster. */
async function handleChatJoin(
  socket: Socket,
  deps: ChatHandlerDeps,
  author: ChatAuthor,
  payload: ChatJoinPayload,
): Promise<void> {
  const { store, pi, connectors, triggerEngine } = deps;
  const session = await store.getSession(payload?.sessionId);
  if (!session) {
    socket.emit("error", { message: "Session not found" });
    return;
  }

  // The session room still carries session-level events (roster, presence,
  // triggers, artifacts); per-Conversation rooms carry the Messages.
  await socket.join(roomFor(session.id));

  await wakeOnJoin(deps, session);

  const authorized = await joinAuthorized(socket, deps, author, session);
  socket.emit(
    SocketEvents.ChatHistory,
    await authorizedHistory(store, session.id, authorized),
  );

  const roster: SubagentRosterPayload = {
    sessionId: session.id,
    subagents: await subagentRoster(store, connectors, session.id),
    primaryConversationId: await orchestratorConversationFor(store, session.id),
  };
  socket.emit(SocketEvents.SubagentRoster, roster);

  // Replay each live agent's current run-level activity for the joining client.
  replayAgentActivities(socket, pi, session.id);

  // Surface Prime's current model/thinking (the roster only tracks sub-agents).
  await emitPrimeSelection(socket, pi, store, session.id);

  const triggerRoster: TriggerRosterPayload = {
    sessionId: session.id,
    triggers: triggerEngine.list(session.id),
  };
  socket.emit(SocketEvents.TriggerRoster, triggerRoster);

  await replayArtifacts(socket, store, session.id);
}

/**
 * Adds a socket to a Conversation that appeared after it joined — a newly
 * spawned sub-agent the client only learns about from a `subagent:update` — and
 * replies with that Conversation's history. Authorization is the same gate the
 * join uses.
 */
async function handleConversationSubscribe(
  socket: Socket,
  deps: ChatHandlerDeps,
  author: ChatAuthor,
  payload: ConversationSubscribePayload,
): Promise<void> {
  const { sessionId, conversationId } = payload ?? EMPTY_SUBSCRIBE;
  if (!sessionId || !conversationId) return;
  const session = await deps.store.getSession(sessionId);
  if (!session) return;

  const authorized = await joinAuthorized(socket, deps, author, session);
  if (!authorized.has(conversationId)) return;

  const history: ConversationHistoryPayload = {
    conversationId,
    messages: await deps.store.getConversationMessages(
      session.id,
      conversationId,
    ),
  };
  socket.emit(SocketEvents.ConversationHistory, history);
}

/** Absent-payload default so the subscribe guard reads without optional chains. */
const EMPTY_SUBSCRIBE: ConversationSubscribePayload = {
  sessionId: "",
  conversationId: "",
};

/**
 * Joins the socket to each Conversation room it is authorized for and returns
 * that set, so history can be scoped to the same Conversations.
 */
async function joinAuthorized(
  socket: Socket,
  deps: ChatHandlerDeps,
  author: ChatAuthor,
  session: Session,
): Promise<Set<string>> {
  const agents = await deps.store.listAgents(session.id);
  const authorized = await authorizedFor(deps, author, session, agents);
  for (const conversationId of authorized)
    await socket.join(roomForConversation(session.id, conversationId));
  return authorized;
}

/** {@link authorizedConversations} for this author, reading its Memberships. */
async function authorizedFor(
  deps: ChatHandlerDeps,
  author: ChatAuthor,
  session: Session,
  agents: SessionAgent[],
): Promise<Set<string>> {
  const memberships =
    author.kind === "human"
      ? await deps.participantService.membershipsOf(session.id, author.id)
      : [];
  return authorizedConversations(author, session, agents, memberships);
}

/**
 * Dismisses a finished sub-agent for everyone in the session, when this author
 * may see its thread. A running, unknown, or unauthorized target is ignored.
 */
async function handleSubagentDismiss(
  deps: ChatHandlerDeps,
  author: ChatAuthor,
  payload: SubagentDismissPayload,
): Promise<void> {
  const { sessionId, agentId } = payload ?? EMPTY_DISMISS;
  if (!sessionId || !agentId) return;
  const session = await deps.store.getSession(sessionId);
  if (!session) return;
  if (!(await maySeeThreadOf(deps, author, session, agentId))) return;
  await dismissSubagent(
    deps.store,
    deps.emitSubagentDismissed,
    session.id,
    agentId,
  );
}

/** Whether this author may see the thread of the session's agent `agentId`. */
async function maySeeThreadOf(
  deps: ChatHandlerDeps,
  author: ChatAuthor,
  session: Session,
  agentId: string,
): Promise<boolean> {
  const agents = await deps.store.listAgents(session.id);
  const agent = agents.find((candidate) => candidate.id === agentId);
  if (!agent) return false;
  const authorized = await authorizedFor(deps, author, session, agents);
  return authorized.has(agent.homeConversationId);
}

const EMPTY_DISMISS: SubagentDismissPayload = { sessionId: "", agentId: "" };

/**
 * The join-time history seed, scoped to the Conversations this socket is
 * authorized for.
 */
async function authorizedHistory(
  store: SessionStore,
  sessionId: string,
  authorized: Set<string>,
): Promise<ChatMessage[]> {
  const history = await store.getMessages(sessionId);
  return history.filter((message) => authorized.has(message.conversationId));
}

/**
 * The Conversations a socket may receive Messages for. On an `open` session any
 * human sees every Conversation. On a `restricted` one, the owner (its creator,
 * or any human when auth is disabled) sees every Conversation; an invited human
 * sees only the ones it holds a Membership in. This is the D1 gate: who receives
 * a Message is derived from the access policy, Membership, and ownership, not
 * from a client-side render filter over one shared room.
 */
export function authorizedConversations(
  author: ChatAuthor,
  session: Session,
  agents: SessionAgent[],
  memberships: Membership[],
): Set<string> {
  const conversationIds = new Set(
    agents.map((agent) => agent.homeConversationId),
  );
  if (session.accessPolicy === "open" || isSessionOwner(author, session))
    return conversationIds;

  const held = new Set<string>();
  for (const membership of memberships)
    if (conversationIds.has(membership.conversationId))
      held.add(membership.conversationId);
  return held;
}

/**
 * Whether this socket's author owns the session. The owner is the creator
 * (`session.user`); with auth disabled no creator is resolved, so any human is
 * treated as the owner — matching the single-user local default.
 */
function isSessionOwner(author: ChatAuthor, session: Session): boolean {
  if (author.kind !== "human") return false;
  return session.user ? author.id === session.user.email : true;
}

/**
 * Who a message in this session can address: Prime, every sub-agent any
 * connector holds, and every invited (non-revoked) human Participant. Agent
 * names come from the live roster; human names from the participant roster, so a
 * mention of a person resolves to their stable id at write time even though the
 * display name is mutable. A revoked person is dropped — an old message that
 * addressed them keeps its resolved id, but new ones cannot.
 */
export async function mentionCandidates(
  connectors: ConnectorRegistry,
  participantService: ParticipantService,
  sessionId: string,
): Promise<MentionCandidate[]> {
  const participants = await participantService.list(sessionId);
  const humans = participants
    .filter((p) => p.kind === "human" && !p.revokedAt)
    .map((p) => ({ id: p.id, name: p.displayName }));
  return [
    { id: PI_AGENT.id, name: PI_AGENT.name },
    ...connectors
      .list(sessionId)
      .map((subagent) => ({ id: subagent.id, name: subagent.name })),
    ...humans,
  ];
}

/**
 * The chat identity of whoever is on the other end of a socket, read from the
 * handshake's bearer token (sent cross-origin by the embed) or the connection's
 * own headers and cookie — never from anything in the message payload. Falls
 * back to {@link DEFAULT_USER} when no JWT resolves, so both sides agree on the
 * id and a message still renders as your own.
 */
export function resolveSocketAuthor(
  headers: IncomingHttpHeaders,
  authToken?: string | undefined,
) {
  const authorization = authToken ? `Bearer ${authToken}` : undefined;
  return humanAuthor(
    resolveUserIdentity({ ...headers, authorization }) ?? DEFAULT_USER,
  );
}

/** Key of the presence a socket holds for one participant in one session. */
function presenceKey(sessionId: string, participantId: string): string {
  return `${sessionId}\u0000${participantId}`;
}

/**
 * Marks a connecting human present, if they are an invited Participant of this
 * session. Only their first live socket transitions them to `connected`; a
 * non-participant (a session's owner who was never invited) has no presence.
 */
async function markPresent(
  deps: ChatHandlerDeps,
  author: ChatAuthor,
  sessionId: string | undefined,
  tracked: Set<string>,
): Promise<void> {
  if (author.kind !== "human" || !sessionId) return;
  const participant = await deps.participantService.get(sessionId, author.id);
  if (!participant) return;
  const key = presenceKey(sessionId, author.id);
  if (tracked.has(key)) return;
  tracked.add(key);
  if (deps.presence.arrive(sessionId, author.id))
    await deps.participantService.setPresence(
      sessionId,
      author.id,
      "connected",
    );
}

/** Marks a disconnecting socket's participants detached once their last tab closes. */
function markAbsent(deps: ChatHandlerDeps, tracked: Set<string>): void {
  for (const key of tracked) {
    const sep = key.indexOf("\u0000");
    const sessionId = key.slice(0, sep);
    const participantId = key.slice(sep + 1);
    if (deps.presence.depart(sessionId, participantId))
      void deps.participantService.setPresence(
        sessionId,
        participantId,
        "detached",
      );
  }
}

/**
 * Posts a human message into the conversation it was typed in. Whoever reacts to
 * it runs: Prime because a human talking in its thread is what it reacts to, a
 * sub-agent because the message landed in its own thread. No branch on which
 * conversation it was — that was the hardcoded routing this replaces.
 *
 * Waking the session stays because it is lifecycle, not delivery: a cold session
 * has no Prime process for a reaction to reach.
 */
export async function handleChatMessage(
  socket: Socket,
  deps: ChatHandlerDeps,
  author: ChatAuthor,
  payload: ChatMessagePayload,
): Promise<void> {
  const session = await deps.store.getSession(payload?.sessionId);
  if (!session) {
    socket.emit("error", { message: "Session not found" });
    return;
  }
  await postChatMessage(deps, author, session, payload);
}

async function postChatMessage(
  deps: ChatHandlerDeps,
  author: ChatAuthor,
  session: Session,
  payload: ChatMessagePayload,
): Promise<void> {
  const { store, pi, connectors, conversations, participantService } = deps;
  // Target thread: the orchestrator's home Conversation by default, or a
  // specific sub-agent so users can steer it from its own tab.
  const orchestrator = await orchestratorIdentity(store, session.id);
  const conversationId =
    payload.conversationId ?? orchestrator.homeConversationId;
  const command = commandOf(payload);
  // Read before posting: a message that finds Prime idle opens a run itself.
  const queuedBehind = queuedBehindRun(deps.busyNotices, session.id, {
    orchestrator,
    conversationId,
    payload,
    command,
  });
  // Wake a cold session regardless of which thread the message targets, so a
  // human message self-heals a raced, restarted, or archived (asleep) session at
  // the delivery layer. Reviving its sub-agents too means a message into a
  // sleeping sub-agent's thread reaches it instead of the NullConnector refusal.
  // A command's result wakes no one, so it needs no Prime to reach.
  if (!command && !pi.hasAgent(session.id, PRIME_AGENT_ID)) {
    await ensureSessionAgents(store, pi, connectors, session);
  }

  await conversations.post({
    sessionId: session.id,
    conversationId,
    author,
    content: payload.content,
    command,
    mentions: command
      ? undefined
      : resolveMentions(
          payload.content,
          await mentionCandidates(connectors, participantService, session.id),
        ),
    attachments: payload.attachments,
    delivery: payload.delivery ?? "auto",
  });
  await postBusyNotice(conversations, session.id, conversationId, queuedBehind);
}

/** Where a human message is going, as far as Prime being busy matters. */
interface MessageTarget {
  orchestrator: OrchestratorIdentity;
  conversationId: string;
  payload: ChatMessagePayload;
  command: ChatCommandRun | undefined;
}

/**
 * The run a human message to Prime queues behind, the first time a message
 * lands on it. Only a message in Prime's own thread waits on Prime; a steer
 * joins the run instead of waiting, and a command's result wakes no one.
 */
function queuedBehindRun(
  busyNotices: BusyNotices,
  sessionId: string,
  target: MessageTarget,
): Run | undefined {
  const { orchestrator, conversationId, payload, command } = target;
  if (command || payload.delivery === "steer") return undefined;
  if (conversationId !== orchestrator.homeConversationId) return undefined;
  return busyNotices.claim(sessionId, orchestrator.orchestratorId);
}

/** Says, under the human's message, that it waits for Prime's run to end. */
async function postBusyNotice(
  conversations: ConversationRouter,
  sessionId: string,
  conversationId: string,
  run: Run | undefined,
): Promise<void> {
  if (!run) return;
  await conversations.post({
    sessionId,
    conversationId,
    author: SYSTEM_AUTHOR,
    content: busyNoticeText(run),
    provokes: false,
  });
}

const trimmed = (value: unknown): string =>
  typeof value === "string" ? value.trim() : "";

const COMMAND_NAME = /^[\w.:-]{1,64}$/;
const MAX_COMMAND_ARGS_CHARS = 2_000;

/**
 * The slash command a payload carries the result of, when it names one. A name
 * that isn't a short plain word is no command, so the payload is an ordinary
 * message.
 */
function commandOf({
  command,
}: ChatMessagePayload): ChatCommandRun | undefined {
  const name = trimmed(command?.name);
  if (!COMMAND_NAME.test(name)) return undefined;
  const args = trimmed(command?.args).slice(0, MAX_COMMAND_ARGS_CHARS);
  return args ? { name, args } : { name };
}
