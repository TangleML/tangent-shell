import type { IncomingHttpHeaders } from "node:http";

import {
  type AgentAbortPayload,
  type AgentSetModelPayload,
  type ArtifactPinPayload,
  type ArtifactUnpinPayload,
  type ChatAuthor,
  type ChatCommandRun,
  type ChatFocusPayload,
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
  type Session,
  SocketEvents,
  type SubagentDismissPayload,
  type SubagentRosterPayload,
  type TriggerRosterPayload,
} from "@tangent/shared/contracts.ts";
import type { Server, Socket } from "socket.io";

import { resolveUserIdentity } from "../auth/identity.ts";
import { sessionOwnedBy } from "../auth/permissions.ts";
import type { ConnectorRegistry } from "../connectors/connectorRegistry.ts";
import type { ConversationRouter } from "../conversation/conversationRouter.ts";
import {
  orchestratorConversationFor,
  participantForConversation,
} from "../conversation/participantRegistry.ts";
import type { ParticipantService } from "../conversation/participantService.ts";
import { HttpError } from "../middleware/errorHandler.ts";
import type { MemoryManager } from "../pi/memory.ts";
import { type PiAgentManager, PRIME_AGENT_ID } from "../pi/piAgentManager.ts";
import type { TriggerEngine } from "../pi/triggers/triggerEngine.ts";
import type { Membership } from "../store/membershipStore.ts";
import type { SessionAgent, SessionStore } from "../store/sessionStore.ts";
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
    socket.handshake.address,
  );
  if (!author) {
    socket.disconnect(true);
    return;
  }

  wireSessionPresence(socket, deps, author);

  socket.on(
    SocketEvents.ConversationSubscribe,
    (payload: ConversationSubscribePayload) =>
      void handleConversationSubscribe(socket, deps, author, payload),
  );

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
  onJoined: (eligible: boolean) => void,
): Promise<void> {
  const { store, pi, connectors, triggerEngine } = deps;
  const session = await store.getSession(payload?.sessionId);
  if (!session) {
    onJoined(false);
    socket.emit("error", { message: "Session not found" });
    return;
  }

  // The session room still carries session-level events (roster, presence,
  // triggers, artifacts); per-Conversation rooms carry the Messages.
  await socket.join(roomFor(session.id));

  await wakeOnJoin(deps, session);

  const authorized = await joinAuthorized(socket, deps, author, session);
  if (author.kind === "human" && authorized.size > 0) {
    const participant = await deps.participantService.ensureHuman(session.id, {
      id: author.id,
      displayName: author.name,
    });
    onJoined(participant.kind === "human" && !participant.revokedAt);
  } else {
    onJoined(false);
  }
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
  if (
    session.accessPolicy === "open" ||
    (author.kind === "human" && sessionOwnedBy(session, author.id))
  )
    return conversationIds;

  const held = new Set<string>();
  for (const membership of memberships)
    if (conversationIds.has(membership.conversationId))
      held.add(membership.conversationId);
  return held;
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
  authToken?: string,
  remoteAddress?: string,
): ChatAuthor | null {
  const authorization = authToken ? `Bearer ${authToken}` : undefined;
  try {
    const identity = resolveUserIdentity({
      headers: { ...headers, authorization },
      socket: { remoteAddress },
    });
    return humanAuthor(identity ?? DEFAULT_USER);
  } catch (error) {
    if (error instanceof HttpError && error.status === 401) return null;
    throw error;
  }
}

function wireSessionPresence(
  socket: Socket,
  deps: ChatHandlerDeps,
  author: ChatAuthor,
): void {
  const sessions = new Map<string, { focused: boolean; joined: boolean }>();

  function update(sessionId: string, focused: boolean | null): void {
    const presence = deps.presence.update(
      sessionId,
      author.id,
      socket.id,
      focused,
      author.displayEmail,
    );
    if (presence)
      void deps.participantService.setPresence(sessionId, author.id, presence);
  }

  socket.on(SocketEvents.ChatJoin, (payload: ChatJoinPayload) => {
    const sessionId = payload?.sessionId;
    if (!sessionId) {
      socket.emit("error", { message: "Session not found" });
      return;
    }
    const tab = { focused: payload.focused !== false, joined: false };
    sessions.set(sessionId, tab);
    void handleChatJoin(socket, deps, author, payload, (eligible) => {
      // The socket may disconnect or rejoin while authorization is in flight.
      if (sessions.get(sessionId) !== tab) return;
      if (!eligible) {
        sessions.delete(sessionId);
        update(sessionId, null);
        return;
      }
      tab.joined = true;
      update(sessionId, tab.focused);
    });
  });

  socket.on(SocketEvents.ChatFocus, (payload: ChatFocusPayload) => {
    if (typeof payload?.focused !== "boolean") return;
    const tab = sessions.get(payload.sessionId);
    if (!tab) return;
    tab.focused = payload.focused;
    if (tab.joined) update(payload.sessionId, tab.focused);
  });

  socket.on("disconnect", () => {
    for (const sessionId of sessions.keys()) update(sessionId, null);
    sessions.clear();
  });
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
  const primaryConversationId = await orchestratorConversationFor(
    store,
    session.id,
  );
  const conversationId = payload.conversationId ?? primaryConversationId;
  const command = commandOf(payload);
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
