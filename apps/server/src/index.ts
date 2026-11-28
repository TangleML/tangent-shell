import "./loadEnv.ts";

import { createServer } from "node:http";

import { SocketEvents, SYSTEM_AUTHOR } from "@tangent/shared/contracts.ts";
import express from "express";
import { Server as SocketIOServer } from "socket.io";

import { A2aPeerGateway } from "./a2a/a2aPeerGateway.ts";
import {
  EMBED_ALLOWED_ORIGINS,
  MAX_JSON_BODY_BYTES,
  PI_BIN,
  PORT,
  STALL_NOTICE_MS,
  STALL_TIMEOUT_MS,
} from "./config.ts";
import { createConnectorRegistry } from "./connectors/connectorRegistry.ts";
import { AdmissionEngine } from "./conversation/admission.ts";
import { describeRunFailure } from "./conversation/causes.ts";
import { ContextEngine, projectRoom } from "./conversation/context.ts";
import { ConversationRouter } from "./conversation/conversationRouter.ts";
import { CorrelationEngine } from "./conversation/correlation.ts";
import { MembershipRegistry } from "./conversation/membershipRegistry.ts";
import { ParticipantRegistry } from "./conversation/participantRegistry.ts";
import { ParticipantService } from "./conversation/participantService.ts";
import { ReactorRegistry } from "./conversation/reactorRegistry.ts";
import { ResourceCatalog } from "./conversation/resourceCatalog.ts";
import { ExternalSubagentGateway } from "./external/externalSubagentGateway.ts";
import { RelayRegistry } from "./mcp/relayRegistry.ts";
import { createRelayReport } from "./mcp/relayReport.ts";
import { mountedFolderPaths } from "./memory/binding.ts";
import { BundleKbRegistry } from "./memory/bundleKbRegistry.ts";
import { MemoryResolver } from "./memory/resolver.ts";
import { createEmbedCors } from "./middleware/embedCors.ts";
import { errorHandler } from "./middleware/errorHandler.ts";
import { HostResourcePreamble } from "./pi/hostResourcePreamble.ts";
import { MemoryManager } from "./pi/memory.ts";
import {
  type ConversationEventSink,
  PiAgentManager,
} from "./pi/piAgentManager.ts";
import { assertPiVersion } from "./pi/piVersion.ts";
import { TriggerEngine } from "./pi/triggers/triggerEngine.ts";
import { TriggerManager } from "./pi/triggers/triggerManager.ts";
import { RemoteEnvironmentGateway } from "./remote/remoteEnvironmentGateway.ts";
import { createAgentBundlesRouter } from "./routes/agentBundles.ts";
import { createAttachRouter } from "./routes/attach.ts";
import { createBundleEditorsRouter } from "./routes/bundleEditors.ts";
import { createConfigRouter } from "./routes/config.ts";
import { createEmbedRouter } from "./routes/embed.ts";
import { createGlobalMemoryRouter } from "./routes/globalMemory.ts";
import { createInternalAgentsRouter } from "./routes/internalAgents.ts";
import { createInternalEgressRouter } from "./routes/internalEgress.ts";
import { createInternalExternalAgentsRouter } from "./routes/internalExternalAgents.ts";
import { createInternalMcpRelayRouter } from "./routes/internalMcpRelay.ts";
import { createInternalMemoryRouter } from "./routes/internalMemory.ts";
import { createInternalRemoteToolsRouter } from "./routes/internalRemoteTools.ts";
import { createInternalResourcesRouter } from "./routes/internalResources.ts";
import { createInternalSessionRouter } from "./routes/internalSession.ts";
import { createInternalTriggersRouter } from "./routes/internalTriggers.ts";
import { createMcpRelayRouter } from "./routes/mcp.ts";
import { createMeRouter } from "./routes/me.ts";
import { createSessionsRouter } from "./routes/sessions/index.ts";
import { createSharedFoldersRouter } from "./routes/sharedFolders.ts";
import { RunRegistry } from "./runs/runRegistry.ts";
import { StallMonitor } from "./runs/stallMonitor.ts";
import {
  createAgentEventHandler,
  createAgentMessageHandler,
  createSessionStatusHandler,
  createSubagentUpdateHandler,
} from "./sockets/agentEvents.ts";
import { registerChatHandlers } from "./sockets/chat.ts";
import {
  createMemoryRememberedHandler,
  createMemorySuggestionHandler,
} from "./sockets/chatMemory.ts";
import {
  createParticipantPresenceEmitter,
  PresenceTracker,
} from "./sockets/presenceTracker.ts";
import { roomFor } from "./sockets/rooms.ts";
import {
  createSubagentDismissedEmitter,
  createUiCommandEmitter,
} from "./sockets/sessionRoster.ts";
import { openDb } from "./store/db/client.ts";
import { FileAgentBundleStore } from "./store/fileAgentBundleStore.ts";
import { SqliteBundleEditorStore } from "./store/sqliteBundleEditorStore.ts";
import { SqliteMembershipStore } from "./store/sqliteMembershipStore.ts";
import { SqliteParticipantStore } from "./store/sqliteParticipantStore.ts";
import { SqliteReactorStore } from "./store/sqliteReactorStore.ts";
import { SqliteResourceStore } from "./store/sqliteResourceStore.ts";
import { SqliteRunStore } from "./store/sqliteRunStore.ts";
import { SqliteSessionStore } from "./store/sqliteSessionStore.ts";
import { SqliteSharedFolderStore } from "./store/sqliteSharedFolderStore.ts";
import { SqliteUsageStore } from "./store/sqliteUsageStore.ts";

assertPiVersion(PI_BIN);

// Opening the DB applies pending drizzle-kit migrations on startup. The single
// shared connection backs every store: session metadata for the REST routes and
// socket handlers, runs for the run registry, participants for the roster
// projection.
const db = openDb();
// The roster's only store since C.2 dropped `session_agents`: the session store
// writes each agent here, and the participant registry reads it alongside the
// humans and automations the participant service invites.
const participants = new SqliteParticipantStore(db);
// The resource catalog every content path mirrors into: a pinned artifact, a
// message attachment, a memory write. Additive for now — the existing stores
// stay authoritative and this table tracks them so a resource is citable.
const resourceStore = new SqliteResourceStore(db);
const store = new SqliteSessionStore(db, resourceStore);
// Registry of server-managed shared folders: the cross-session "project" folders
// a session mounts (by symlink) into its root. Metadata lives in SQLite; the
// bytes live under SHARED_ROOT.
const sharedFolderStore = new SqliteSharedFolderStore(db);
// Filesystem-backed marketplace of saved agent bundles.
const agentBundleStore = new FileAgentBundleStore();
// Who besides the ADMIN_EMAILS admins may upload and delete those bundles.
const bundleEditorStore = new SqliteBundleEditorStore(db);

const app = express();
// Cross-origin embed hosts (allowlisted via EMBED_ALLOWED_ORIGINS) need CORS on
// /api; runs before body parsing so preflight OPTIONS short-circuit cheaply.
app.use(createEmbedCors(EMBED_ALLOWED_ORIGINS));
app.use(express.json({ limit: MAX_JSON_BODY_BYTES }));

const httpServer = createServer(app);
const io = new SocketIOServer(httpServer, {
  // Same allowlist as /api. In dev the UI is proxied by Vite (same-origin), so
  // an empty allowlist reflects any origin to ease direct local connections;
  // set EMBED_ALLOWED_ORIGINS to pin the handshake to embed hosts.
  cors: { origin: EMBED_ALLOWED_ORIGINS.length ? EMBED_ALLOWED_ORIGINS : true },
  // Admit a remote environment's resource add/read payload: a `file` blob at its
  // 1 MiB cap plus the base64 inflation and envelope. Sized like the /api JSON
  // body limit for the same reason.
  maxHttpBufferSize: MAX_JSON_BODY_BYTES,
  // Reap a dead host (crashed VS Code window, dropped network) faster than the
  // ~45s default so a stale remote environment leaves the roster promptly, while
  // still tolerating a slow link.
  pingInterval: 20_000,
  pingTimeout: 10_000,
});

// Owns the agents' global + per-session SimpleMD memory stores. Still the
// imperative store the global-memory route, chat handlers, and host-resource
// writes use directly.
const memory = new MemoryManager();

// One knowledge base per bundle, shared by every session that binds `bundle-kb`.
const bundleKb = new BundleKbRegistry();

// Resolves each session's pluggable memory (always-on SimpleMD plus the
// session's own memory binding, when it declares one) for the Pi spawn and the
// internal /call API.
const memoryResolver = new MemoryResolver(
  memory,
  store,
  async (sessionId) =>
    mountedFolderPaths(await resourceStore.listForSession(sessionId)),
  bundleKb,
);

// Owns each session's triggers (schedule + callback) and their persistence.
const triggers = new TriggerManager();

// Surfaces pending memory suggestions to the session room.
const onMemorySuggestion = createMemorySuggestionHandler(io);

// Pushes generic agent->UI directives (e.g. session rename) to the room.
const emitUiCommand = createUiCommandEmitter(io);
// Tells a session's room a finished sub-agent left its roster.
const emitSubagentDismissed = createSubagentDismissedEmitter(io);

// Signals a session's room that its resource catalog changed, so open clients
// refetch. Host resource CRUD has no ChatMessage to piggyback on.
const emitResourcesUpdated = (sessionId: string): void => {
  io.to(roomFor(sessionId)).emit(SocketEvents.ResourcesUpdated, { sessionId });
};

// Who is in each Conversation and what each of them reacts to. Rows are derived
// from the agent roster on a cache miss, so a session the backfill never touched
// still resolves; `acceptsDelivery` is read lazily because the registry it comes
// from is built below.
const membershipStore = new SqliteMembershipStore(db);
const memberships = new MembershipRegistry(store, membershipStore, (kind) =>
  connectors.acceptsDelivery(kind),
);

// The read surface over the `participants` table, reconciling stored humans and
// automations with the agent roster. 2.1 left it unit-tested only; this PR is
// its first runtime consumer.
const participantRegistry = new ParticipantRegistry(store, participants);

// The one way a Message enters a Conversation: persist, broadcast, then deliver
// to whoever reacts. Every entry point — a human turn, a trigger firing, a tool
// call, a finalized agent turn — goes through it. It also mirrors the content a
// Message carries (attachments, memory writes) into the resource catalog.
const resourceCatalog = new ResourceCatalog(resourceStore);
// Turns a Membership's `transcriptVisibility` into what its Participant reads:
// `shared` the log, `opaque` only what addresses it, `summarized` a budgeted
// tail plus cacheable digests catalogued as `Resource(kind: "memory")`.
const contextEngine = new ContextEngine(resourceCatalog);
// Spawn-time projection of each session's host resources, appended to every
// agent's preamble and refreshed on every resource mutation.
const hostResourcePreamble = new HostResourcePreamble(resourceCatalog);
// Stateful reactions (fan-in, quorum, deadline, ...) with engine-owned state.
// Constructed here so the table is live; installs are an in-process API this PR
// adds and a later PR exposes over HTTP. Empty for every existing session.
const reactors = new ReactorRegistry(new SqliteReactorStore(db));
// A `supervise` wake cites the failed thread projected through the supervisor's
// visibility, so the provenance line points at a digest it can read rather than
// only naming the cause kind.
reactors.useSuperviseCitation(async (sessionId, cause, supervisorId) => {
  const { digests } = await projectRoom(contextEngine, store, memberships, {
    sessionId,
    conversationId: cause.conversationId,
    participantId: supervisorId,
  });
  const digest = digests[0];
  return digest
    ? `Context digest of the failed thread: ${digest.uri}`
    : undefined;
});
// Tracks which participant is working under which run id, so every stream is
// attributable and cancellation has a run to act on. Rows left `running` by a
// previous process are settled once here: nothing can run before we start.
// Constructed before the router so a correlation can be keyed by its asker's
// open run.
const runStore = new SqliteRunStore(db);
const runs = new RunRegistry(runStore);
void runs.failStaleRuns().then((failed) => {
  if (failed > 0) console.log(`[runs] settled ${failed} stale run(s)`);
});
// Per-message token/cost accounting, appended as each turn finalizes and rolled
// up by the usage route into per-session / per-agent / per-run totals.
const usage = new SqliteUsageStore(db);
// Holds the outstanding request/reply correlations posted Messages open and
// resolve, so "who is blocked on whom" is a listable fact and a timeout is
// engine policy rather than a connector's private table. Empty until a Message
// carries a `correlationId`.
const correlations = new CorrelationEngine(runs);
// Decides what a wake does when its participant already has an open Run
// (queue/coalesce/preempt/reject). Preempt cancels through the connector
// registry, wired below; the closure defers reading it until a wake actually
// preempts, long after startup. Releasing a held wake when a Run settles is the
// registry's one settle listener.
const admission = new AdmissionEngine(runs, (request) =>
  connectors.cancelRun(request),
);
const conversations = new ConversationRouter(
  io,
  store,
  memberships,
  resourceCatalog,
  reactors,
  correlations,
  admission,
);
// The one settle listener: release a wake held behind the Run, tell list views
// how the session's work ended, and — when it settled `failed` — surface a
// `run-error` cause in its home Conversation so a supervisor can react. A
// boot-stale row is settled by `failStaleRuns` writing the store directly, not
// through `settle`, so it never reaches here.
runs.useOnSettled((run, settlement) => {
  admission.release(run);
  pi.recordSettled(run, settlement);
  // A file an agent writes isn't announced, so a finished run may have added some.
  emitResourcesUpdated(run.sessionId);
  if (run.status === "failed") {
    // The reason is what lets a reader tell a timeout from a crash.
    const reason = describeRunFailure(settlement.error);
    conversations.announceCause(run.sessionId, {
      kind: "run-error",
      participantId: run.participantId,
      conversationId: run.homeConversationId,
      runId: run.id,
      waveDepth: conversations.waveDepth(run.sessionId, run.participantId),
      ...(reason ? { reason } : {}),
    });
  }
  // A settled Run that left the participant idle with nothing held ends its
  // chain: drop the wave so the workflow view stops reporting a finished
  // cascade's last depth. After `release`, so a fired held wake that reopened a
  // Run keeps its chain.
  if (
    !runs.current(run.sessionId, run.participantId) &&
    admission.depthFor(run.sessionId, run.participantId) === 0
  ) {
    conversations.evictWave(run.sessionId, run.participantId);
  }
});

// Shared event sink: a participant's streaming events, roster changes and posted
// messages land the same way whether it runs locally (PiAgentManager), in a
// remote environment, or entirely outside Tangent.
const relayAgentEvent = createAgentEventHandler(io, store, conversations);
const agentHandlers: ConversationEventSink = {
  // A streamed event is progress, whichever connector the agent runs on, so
  // the stall watchdog only flags a Run that has gone quiet. An activity change
  // is indicator state, not output (Pi sets one after a failed call too).
  onAgentEvent: (sessionId, agent, event) => {
    if (event.type !== "activity") runs.touch(sessionId, agent.agentId);
    return relayAgentEvent(sessionId, agent, event);
  },
  onSubagentUpdate: createSubagentUpdateHandler(io, store, conversations),
  onAgentMessage: createAgentMessageHandler(conversations),
  onSessionStatus: createSessionStatusHandler(io),
};

// No participant outlives the server, so every sub-agent row still claiming to
// be live is stale. Marking them `detached` here is what keeps the sessions list
// from counting agents that no longer exist; a revive moves them back.
void store
  .detachActiveSubagents()
  .then(async (detached) => {
    if (detached > 0) console.log(`[agents] detached ${detached} stale row(s)`);
    // Correct rows whose presence predates terminal statuses reading as gone, so
    // a killed/completed agent kept for its transcript no longer shows present.
    const resynced = await store.syncAgentPresence();
    if (resynced > 0)
      console.log(`[agents] resynced presence on ${resynced} row(s)`);
  })
  .catch((err: unknown) => {
    console.error("[agents] startup roster reconciliation failed", err);
  });

// The manager runs a roster of Pi processes per session (Prime + sub-agents);
// their streaming events and roster changes are relayed to the matching
// Socket.IO room by the chat handlers.
const pi = new PiAgentManager(
  agentHandlers,
  memoryResolver,
  runs,
  usage,
  hostResourcePreamble,
  (sessionId) => store.selectorsOf(sessionId),
);
pi.useOnDisposed((sessionId) => conversations.forgetSession(sessionId));
pi.useTranscript(
  async (sessionId) => (await store.getMessages(sessionId)).length > 0,
);

// Hosts sub-agents inside a connected remote environment over the `/remote-env`
// namespace. Remote sub-agents share the same event sink as local ones, so what
// they produce is persisted in their own Conversation and fanned out from there.
const remoteGateway = new RemoteEnvironmentGateway(
  io,
  agentHandlers,
  store,
  runs,
);
// A remote room read naming a Conversation + Participant is projected through
// its Membership's visibility, the same as the internal `read_room` path.
remoteGateway.useContextProjection(contextEngine, memberships);
// A remote resource add/list/read uses the same catalog write path, preamble
// refresher, and room notifier the HTTP resource routes hold.
remoteGateway.useResources({
  seed: {
    store,
    memory,
    catalog: resourceCatalog,
    sharedFolders: sharedFolderStore,
  },
  catalog: resourceCatalog,
  hostPreamble: hostResourcePreamble,
  emitResourcesUpdated,
});

// Generic MCP relay: bridges an external MCP client (dialed by a gateway) back
// into a session. A connector opens a channel for the participant it registers;
// the peer's tool calls arrive on the public /api/mcp route.
const mcpRelay = new RelayRegistry();

// Registry of external sub-agent tabs: work runs outside Tangent (e.g. driven
// by a bundle tool over the internal external-agents API) and streams into a
// tab via the same relay handlers a local sub-agent uses. It holds both legs —
// the inbound stream and the outbound queue its driver drains — plus the
// callback channel each tab's far side dials back on.
const externalGateway = new ExternalSubagentGateway(
  agentHandlers,
  runs,
  store,
  mcpRelay,
);

// Registry of attached A2A agents: heterogeneous agents that already run as a
// service elsewhere, which Tangent dials over the A2A protocol. Their Tasks
// become Runs and their artifacts land in the session workspace.
const a2aGateway = new A2aPeerGateway(
  agentHandlers,
  runs,
  store,
  emitUiCommand,
);

// The single lookup from a participant to the connector that reaches it. Every
// spawn/message/kill/list route goes through it, so an id no connector holds is
// refused in its own conversation instead of falling through to the local Pi.
const connectors = createConnectorRegistry(
  pi,
  remoteGateway,
  externalGateway,
  a2aGateway,
  agentHandlers,
);

// Closes the loop: the router needs connectors to deliver a reaction, and the
// connectors needed the sink that needs the router. The cycle is in the wiring,
// not in the dependency, so it is broken here rather than by an indirection.
conversations.useConnectors(connectors);

// Flags a Run that has shown no progress for a while — a notice in its thread,
// which wakes a supervising Prime — and stops one that stays silent, settling
// it `failed` with a stall-timeout reason (a `run-error`).
new StallMonitor({
  runs,
  cancel: (request) => connectors.cancelRun(request),
  notify: ({ run, idleMs, lastProgressAt, timeoutMs }) => {
    conversations.announceCause(run.sessionId, {
      kind: "run-stalled",
      participantId: run.participantId,
      conversationId: run.homeConversationId,
      runId: run.id,
      waveDepth: conversations.waveDepth(run.sessionId, run.participantId),
      idleMinutes: Math.floor(idleMs / 60_000),
      lastProgressAt: new Date(lastProgressAt).toISOString(),
      ...(timeoutMs > 0
        ? { timeoutMinutes: Math.round(timeoutMs / 60_000) }
        : {}),
    });
  },
  policy: {
    noticeMs: STALL_NOTICE_MS,
    timeoutMs: STALL_TIMEOUT_MS,
    cancelGraceMs: 2 * 60_000,
  },
}).start();

// Broadcasts a participant's live presence to its session room.
const emitParticipantPresence = createParticipantPresenceEmitter(io);

// The lifecycle of humans, automations and their memberships: invitation,
// presence, revocation, and the membership edits (join, leave, mute, close) a
// multi-actor Conversation needs. Owns the rows the agent roster never writes.
const participantService = new ParticipantService(
  participants,
  membershipStore,
  participantRegistry,
  memberships,
  runs,
  connectors,
  emitParticipantPresence,
);

// Refcounts each participant's live sockets so presence follows the person.
const presence = new PresenceTracker();

// Surfaces applied memory writes as a highlighted message in Prime's thread,
// authored by the memory Automation Participant this ensures exists.
const onMemoryRemembered = createMemoryRememberedHandler(
  conversations,
  store,
  participantService,
);

// Where a relay peer's words land: posted as the participant its channel belongs
// to, or delivered to Prime when no participant owns the channel.
const relayReport = createRelayReport(connectors, conversations, store);

// Drives schedule timers and callback firings, posting prompts into the target's
// Conversation.
const triggerEngine = new TriggerEngine(
  io,
  store,
  pi,
  triggers,
  conversations,
  participantService,
);

app.get("/api/health", (req, res) => {
  const cookies = Object.fromEntries(
    (req.headers.cookie ?? "")
      .split(";")
      .map((pair) => pair.trim())
      .filter(Boolean)
      .map((pair) => {
        const idx = pair.indexOf("=");
        return idx === -1
          ? [pair, ""]
          : [pair.slice(0, idx), pair.slice(idx + 1)];
      }),
  );
  res.json({ ok: true, headers: req.headers, cookies });
});

app.use(
  "/api/sessions",
  createSessionsRouter(
    store,
    pi,
    triggers,
    triggerEngine,
    agentBundleStore,
    participantService,
    resourceCatalog,
    sharedFolderStore,
    memory,
    hostResourcePreamble,
    emitResourcesUpdated,
    {
      store,
      memberships,
      membershipStore,
      reactors,
      runs,
      admission,
      waves: conversations,
      correlations,
      context: contextEngine,
    },
    remoteGateway,
    emitUiCommand,
    async (sessionId, conversationId, content) => {
      await conversations.post({
        sessionId,
        conversationId,
        author: SYSTEM_AUTHOR,
        content,
        provokes: false,
      });
    },
    usage,
    runStore,
    bundleKb,
  ),
);
app.use(
  "/api/agent-bundles",
  createAgentBundlesRouter(agentBundleStore, bundleEditorStore),
);
app.use("/api/bundle-editors", createBundleEditorsRouter(bundleEditorStore));
// Registry of cross-session shared folders a session can mount into its root.
app.use("/api/shared-folders", createSharedFoldersRouter(sharedFolderStore));
app.use("/api/global-memory", createGlobalMemoryRouter(memory));
// Public MCP relay dialed by an external client; per-channel bearer presented
// on Authorization (or Mcp-Authorization behind a Basic-auth gateway).
app.use("/api/mcp", createMcpRelayRouter(mcpRelay, relayReport, correlations));
// Returns the current user, derived from the Oktasso JWT cookie.
app.use("/api/me", createMeRouter(bundleEditorStore));
// Client config: the public shell URL, plus the installation-private model
// catalog at /models (served only behind the deployment's auth gateway).
app.use("/api/config", createConfigRouter());
app.use(
  "/api/embed",
  createEmbedRouter(
    store,
    (environmentId, sub) =>
      remoteGateway.environmentClaimedByOther(environmentId, sub),
    async (sessionId, email) =>
      (await participantService.membershipsOf(sessionId, email)).length > 0,
  ),
);
// Public, self-service API an attach bridge drives to join a locally-run ACP
// agent into a session as an external-inbound sub-agent. Authorized by the
// session-scoped remote-env token minted at /api/embed/remote-env-token.
app.use(
  "/api/attach",
  createAttachRouter(externalGateway, store, connectors, conversations, {
    seed: {
      store,
      memory,
      catalog: resourceCatalog,
      sharedFolders: sharedFolderStore,
    },
    catalog: resourceCatalog,
    hostPreamble: hostResourcePreamble,
    emitResourcesUpdated,
  }),
);
// Internal API for the orchestrator extension running inside each Pi process.
app.use(
  "/internal/agents",
  createInternalAgentsRouter(
    store,
    connectors,
    conversations,
    a2aGateway,
    participantService,
    runs,
    reactors,
    contextEngine,
    memberships,
  ),
);
// Internal API a bundle tool uses to drive external sub-agent tabs: register a
// tab, stream the external runtime's output into it, and mark its lifecycle.
app.use(
  "/internal/external-agents",
  createInternalExternalAgentsRouter(externalGateway),
);
// Internal egress proxy for bundle tool extensions (e.g. the Tangle API tool).
app.use("/internal/egress", createInternalEgressRouter());
// Internal API for the triggers extension running inside each Pi process.
app.use(
  "/internal/triggers",
  createInternalTriggersRouter(store, triggers, triggerEngine),
);
// Internal API for the memory extension running inside each Pi process.
app.use(
  "/internal/memory",
  createInternalMemoryRouter({
    store,
    resolver: memoryResolver,
    agents: pi,
    onRemembered: onMemoryRemembered,
    onSuggestion: onMemorySuggestion,
  }),
);
// Internal API for the resources extension running inside each Pi process.
app.use(
  "/internal/resources",
  createInternalResourcesRouter(store, resourceCatalog),
);
// Internal API for the session extension running inside each Pi process.
app.use(
  "/internal/session",
  createInternalSessionRouter(store, emitUiCommand, emitSubagentDismissed),
);
// Internal API for bundle extensions to open/close generic MCP relay channels
// bound to their session (remote-runtime specifics stay in the bundle).
app.use("/internal/mcp-relay", createInternalMcpRelayRouter(mcpRelay, store));
// Internal API for the remote-tools extension: list and invoke the RPC tools a
// connected remote environment offers, without spawning a browser sub-agent.
app.use(
  "/internal/remote-tools",
  createInternalRemoteToolsRouter(remoteGateway, runs),
);

// Mounted last: async failures from any handler above land here with a
// consistent `{ error }` shape (Express 5 forwards rejected promises to it).
app.use(errorHandler);

registerChatHandlers({
  io,
  store,
  pi,
  connectors,
  conversations,
  memory,
  onRemembered: onMemoryRemembered,
  triggerEngine,
  emitUiCommand,
  emitSubagentDismissed,
  participantService,
  presence,
});

httpServer.listen(PORT, () => {
  console.log(`[server] listening on http://localhost:${PORT}`);
});

// Not awaited: indexing runs in qmd child processes and may take minutes.
void bundleKb.reindexAll();

function shutdown(): void {
  pi.disposeAll();
  httpServer.close(() => process.exit(0));
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
