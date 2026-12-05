import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  type ChatMessage,
  humanAuthor,
  type LaunchTurnResponse,
  type SessionLaunchResponse,
} from "@tangent/shared/contracts.ts";
import { zipSync } from "fflate";
import type { Server } from "socket.io";

import type { ConnectorRegistry } from "../connectors/connectorRegistry.ts";
import type { DeliveryRequest, DeliveryResult } from "../connectors/types.ts";
import type { AgentDescriptor, AgentEvent } from "../pi/types.ts";
import type { Membership } from "../store/membershipStore.ts";

// Point the session root at a throwaway dir and keep the public URL unset before
// importing modules that read config at load time.
const ROOT = mkdtempSync(path.join(tmpdir(), "session-launches-"));
process.env.SESSIONS_ROOT = ROOT;
delete process.env.TANGENT_PUBLIC_URL;

const express = (await import("express")).default;
const { createSessionLaunchesRouter } = await import("./sessionLaunches.ts");
const { registerTurnRoutes } = await import("./sessions/turns.ts");
const { errorHandler } = await import("../middleware/errorHandler.ts");
const { ConversationRouter } =
  await import("../conversation/conversationRouter.ts");
const { MembershipRegistry } =
  await import("../conversation/membershipRegistry.ts");
const { ResourceCatalog } = await import("../conversation/resourceCatalog.ts");
const { TurnTracker } = await import("../conversation/turnTracker.ts");
const { RunRegistry } = await import("../runs/runRegistry.ts");
const { createAgentEventHandler } = await import("../sockets/agentEvents.ts");
const { authorizedConversations } = await import("../sockets/chat.ts");
const { InMemoryMembershipStore } =
  await import("../store/inMemoryMembershipStore.ts");
const { InMemoryResourceStore } =
  await import("../store/inMemoryResourceStore.ts");
const { InMemoryRunStore } = await import("../store/inMemoryRunStore.ts");
const { InMemorySessionStore } =
  await import("../store/inMemorySessionStore.ts");

const OWNER = "owner@example.com";
const OTHER = "other@example.com";

const cleanups: (() => void)[] = [];
after(() => {
  for (const cleanup of cleanups) cleanup();
  rmSync(ROOT, { recursive: true, force: true });
});

function bearer(email: string): string {
  const payload = Buffer.from(
    JSON.stringify({ email, given_name: "Test", family_name: "User" }),
  ).toString("base64url");
  return `Bearer e30.${payload}.sig`;
}

function packMinimalBundle(): Buffer {
  const encoder = new TextEncoder();
  const manifest = [
    "schemaVersion: 1",
    "id: tangle",
    "name: Tangle",
    "version: 1.0.0",
    "prime:",
    "  systemPrompt: prime/system.md",
    "",
  ].join("\n");
  return Buffer.from(
    zipSync({
      "tangent.yaml": encoder.encode(manifest),
      "prime/system.md": encoder.encode("You are a test agent."),
    }),
  );
}

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Plays Pi's side: open a prompt's Run, emit events, settle. */
interface PiSim {
  runs: InstanceType<typeof RunRegistry>;
  /** What Pi does with a delivered prompt when Prime is idle. */
  openPromptRun: (request: DeliveryRequest) => void;
  emit: (sessionId: string, conversationId: string, body: AgentEvent) => void;
}

interface HarnessOptions {
  bundle?: Buffer;
  deliver?: (request: DeliveryRequest, sim: PiSim) => DeliveryResult;
  ensure?: (sessionId: string, sim: PiSim) => Promise<void>;
  failPost?: boolean;
  /** Every store.deleteSession call throws. */
  failDelete?: boolean;
  /** Prime is not a local Pi agent. */
  remotePrime?: boolean;
  /** Membership reads wait for this, to hold a poll inside authorization. */
  membershipGate?: Promise<void>;
}

interface Emitted {
  event: string;
  payload: unknown;
}

/** A Socket.IO server that records every room broadcast. */
function fakeIo(emitted: Emitted[]): Server {
  return {
    to: () => ({
      emit: (event: string, payload: unknown) =>
        emitted.push({ event, payload }),
    }),
  } as unknown as Server;
}

/**
 * Pi's side of a delivery, as PiAgentManager does it: the prompt is submitted,
 * an idle Prime opens and starts the prompt's own Run, a busy one queues it
 * into the Run in flight, and either way the placement is reported.
 */
function piSim(
  runs: InstanceType<typeof RunRegistry>,
  turns: InstanceType<typeof TurnTracker>,
  emit: PiSim["emit"],
): PiSim {
  return {
    runs,
    emit,
    openPromptRun: (request) => {
      turns.submitted({
        sessionId: request.sessionId,
        agentId: request.participantId,
        ...(request.messageId ? { messageId: request.messageId } : {}),
      });
      const busy = runs.current(request.sessionId, request.participantId);
      const run =
        busy ??
        runs.open({
          sessionId: request.sessionId,
          participantId: request.participantId,
          homeConversationId: request.conversationId,
          ingress: "reaction",
          audienceParticipantId: request.audienceParticipantId,
        });
      if (!request.messageId) return;
      turns.placed({
        sessionId: request.sessionId,
        agentId: request.participantId,
        homeConversationId: request.conversationId ?? "",
        messageId: request.messageId,
        runId: run.id,
        confirmed: true,
        ...(busy ? { queued: true } : {}),
      });
    },
  };
}

/**
 * The real conversation router, run registry, turn tracker and agent event
 * relay. The connector stands in for Pi: a delivery opens Prime's Run, and
 * `emit` plays Pi's events into the same sink index.ts wires.
 */
function conversationStack(options: HarnessOptions) {
  const store = new InMemorySessionStore();
  if (options.failDelete) {
    store.deleteSession = async () => {
      throw new Error("delete failed");
    };
  }
  const runs = new RunRegistry(new InMemoryRunStore());
  const turns = new TurnTracker();
  runs.useOnSettled((run, settlement) => turns.settle(run, settlement));

  const emitted: Emitted[] = [];
  const io = fakeIo(emitted);

  const conversations = new ConversationRouter(
    io,
    store,
    new MembershipRegistry(store, new InMemoryMembershipStore(), () => true),
    new ResourceCatalog(new InMemoryResourceStore()),
  );
  const delivered: DeliveryRequest[] = [];
  conversations.useConnectors({
    resolve: () => ({
      deliver: (request: DeliveryRequest) => {
        delivered.push(request);
        if (options.deliver) return options.deliver(request, sim);
        sim.openPromptRun(request);
        return { delivered: true };
      },
    }),
  } as unknown as ConnectorRegistry);
  if (options.failPost) {
    conversations.post = async () => {
      throw new Error("post failed");
    };
  }

  const relay = createAgentEventHandler(io, store, conversations);
  const emit = (
    sessionId: string,
    conversationId: string,
    body: AgentEvent,
  ) => {
    const agent: AgentDescriptor = {
      agentId: "prime",
      role: "prime",
      name: "Prime",
      homeConversationId: conversationId,
    };
    const event = { ...body, runId: runs.current(sessionId, "prime")?.id };
    relay(sessionId, agent, event);
    turns.observe(sessionId, agent, event);
  };
  const sim = piSim(runs, turns, emit);
  return { store, runs, turns, emitted, delivered, conversations, emit, sim };
}

type LaunchDeps = Parameters<typeof createSessionLaunchesRouter>[0];

/** The launch router's dependencies over the stack, with Pi and stores faked. */
function launchDeps(
  stack: ReturnType<typeof conversationStack>,
  options: HarnessOptions,
) {
  const { store, conversations } = stack;
  const disposed: string[] = [];
  const triggersDisposed: string[] = [];
  const pi = {
    ensure: async (sessionId: string) => options.ensure?.(sessionId, stack.sim),
    hasAgent: () => !options.remotePrime,
    dispose: (sessionId: string) => disposed.push(sessionId),
  };
  const granted = new Map<string, Membership[]>();
  const participants = {
    list: async () => [],
    membershipsOf: async (sessionId: string, participantId: string) => {
      await options.membershipGate;
      return granted.get(`${sessionId}/${participantId}`) ?? [];
    },
  };
  const create = {
    store,
    pi,
    triggerEngine: {
      seed: () => {},
      dispose: (sessionId: string) => triggersDisposed.push(sessionId),
    },
    agentBundleStore: {
      readBundle: async (id: string) =>
        id === "tangle" ? (options.bundle ?? packMinimalBundle()) : undefined,
    },
    resources: { listForSession: async () => [] },
    hostPreamble: { refresh: async () => {} },
    emitResourcesUpdated: () => {},
  } as unknown as LaunchDeps["create"];
  const chat = {
    store,
    pi,
    connectors: { list: () => [] },
    conversations,
    participantService: participants,
  } as unknown as LaunchDeps["chat"];
  return { create, chat, participants, granted, disposed, triggersDisposed };
}

/** Serves the launch and turn routes the way index.ts mounts them. */
function serve(
  stack: ReturnType<typeof conversationStack>,
  deps: ReturnType<typeof launchDeps>,
): string {
  const { store, turns } = stack;
  const app = express();
  app.use(express.json());
  app.use(
    "/api/session-launches",
    createSessionLaunchesRouter({ ...deps, turns }),
  );
  const sessions = express.Router();
  registerTurnRoutes(sessions, {
    store,
    participants: deps.participants,
    turns,
  });
  app.use("/api/sessions", sessions);
  app.use(errorHandler);

  const server = app.listen(0);
  cleanups.push(() => server.close());
  const { port } = server.address() as AddressInfo;
  return `http://127.0.0.1:${port}`;
}

/** HTTP clients for the two routes, signed in as `email` (null: anonymous). */
function clients(base: string) {
  const launch = (body: unknown, email: string | null = OWNER) =>
    fetch(`${base}/api/session-launches`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(email ? { authorization: bearer(email) } : {}),
      },
      body: JSON.stringify(body),
    });

  const poll = (
    sessionId: string,
    turnId: string,
    query = "",
    email: string | null = OWNER,
    signal?: AbortSignal,
  ) =>
    fetch(`${base}/api/sessions/${sessionId}/turns/${turnId}${query}`, {
      headers: email ? { authorization: bearer(email) } : {},
      signal,
    });

  const launched = async (prompt = "Investigate the latest run") => {
    const res = await launch({ bundleId: "tangle", prompt });
    assert.equal(res.status, 201);
    return (await res.json()) as SessionLaunchResponse;
  };
  return { launch, poll, launched };
}

function harness(options: HarnessOptions = {}) {
  const stack = conversationStack(options);
  const deps = launchDeps(stack, options);
  const base = serve(stack, deps);
  return {
    ...stack,
    ...clients(base),
    base,
    granted: deps.granted,
    disposed: deps.disposed,
    triggersDisposed: deps.triggersDisposed,
  };
}

/** Plays a whole Prime reply: start, a delta, the final message, then settle. */
function reply(
  h: ReturnType<typeof harness>,
  launch: SessionLaunchResponse,
  content: string,
) {
  const { sessionId, conversationId } = launch;
  h.emit(sessionId, conversationId, { type: "start", messageId: "m1" });
  h.emit(sessionId, conversationId, {
    type: "delta",
    messageId: "m1",
    delta: content,
  });
  h.emit(sessionId, conversationId, {
    type: "end",
    messageId: "m1",
    content,
    thinking: "",
  });
  h.runs.settleOpenFor(sessionId, "prime", "completed");
}

test("a launch rejects a missing or blank prompt or bundle id", async () => {
  const h = harness();
  for (const body of [
    {},
    { bundleId: "tangle" },
    { bundleId: "tangle", prompt: "   " },
    { bundleId: "", prompt: "hi" },
    { bundleId: "tangle", prompt: 42 },
    { bundleId: "tangle", prompt: "x".repeat(100_001) },
  ]) {
    const res = await h.launch(body);
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 60));
  }
  assert.equal((await h.store.listSessions()).length, 0);
});

test("a launch without an authenticated user is refused and creates nothing", async () => {
  const h = harness();
  const res = await h.launch({ bundleId: "tangle", prompt: "hi" }, null);
  assert.equal(res.status, 401);
  assert.equal((await h.store.listSessions()).length, 0);
  assert.equal(h.delivered.length, 0);
});

test("a launch of an unknown bundle is a 404", async () => {
  const h = harness();
  const res = await h.launch({ bundleId: "missing", prompt: "hi" });
  assert.equal(res.status, 404);
  assert.equal((await h.store.listSessions()).length, 0);
});

test("a launch creates a restricted session owned by the caller", async () => {
  const h = harness();
  const launch = await h.launched();

  assert.equal(launch.sessionUrl, `${h.base}/sessions/${launch.sessionId}`);
  const session = await h.store.getSession(launch.sessionId);
  assert.ok(session);
  assert.deepEqual(
    [session.user?.email, session.accessPolicy, session.config?.id],
    [OWNER, "restricted", "tangle"],
  );
});

test("a launch posts the prompt once into Prime's thread as the caller", async () => {
  const h = harness();
  const launch = await h.launched("Investigate the latest run");

  const messages: ChatMessage[] = await h.store.getMessages(launch.sessionId);
  const prompt = messages.find((message) => message.id === launch.turnId);
  assert.ok(prompt);
  assert.deepEqual(
    [prompt.content, prompt.author.id, prompt.conversationId],
    ["Investigate the latest run", OWNER, launch.conversationId],
  );
  assert.deepEqual(
    h.delivered.map((request) => request.participantId),
    ["prime"],
  );
  assert.ok(
    h.emitted.some((entry) => entry.event === "chat:message"),
    "the prompt is broadcast like a typed message",
  );
});

test("a turn reads running until Prime's reply, then done with the reply", async () => {
  const h = harness();
  const launch = await h.launched();

  const running = await h.poll(launch.sessionId, launch.turnId);
  assert.equal(running.status, 200);
  assert.deepEqual(await running.json(), {
    status: "running",
    done: false,
    reply: null,
    error: null,
  });

  reply(h, launch, "The run failed on step 3.");
  const done = await h.poll(launch.sessionId, launch.turnId);
  assert.deepEqual(await done.json(), {
    status: "completed",
    done: true,
    reply: "The run failed on step 3.",
    error: null,
  });
  assert.ok(h.emitted.some((entry) => entry.event === "agent:delta"));
  assert.ok(h.emitted.some((entry) => entry.event === "agent:end"));
});

test("a parked poll answers as soon as Prime replies", async () => {
  const h = harness();
  const launch = await h.launched();

  const started = Date.now();
  const pending = h.poll(launch.sessionId, launch.turnId, "?wait=10");
  await sleep(200);
  reply(h, launch, "All good.");
  const body = (await (await pending).json()) as LaunchTurnResponse;
  assert.equal(body.done, true);
  assert.equal(body.reply, "All good.");
  assert.ok(Date.now() - started < 5_000);
});

test("a parked poll times out still running and frees its waiter", async () => {
  const h = harness();
  const launch = await h.launched();
  const started = Date.now();
  const res = await h.poll(launch.sessionId, launch.turnId, "?wait=1");
  const body = (await res.json()) as LaunchTurnResponse;
  assert.ok(Date.now() - started >= 900, "the poll held for its wait");
  assert.equal(body.done, false);
  assert.equal(body.status, "running");
  assert.equal(h.turns.waiterCount(), 0);
});

test("a dropped poll frees its waiter", async () => {
  const h = harness();
  const launch = await h.launched();
  const controller = new AbortController();
  const dropped = h
    .poll(launch.sessionId, launch.turnId, "?wait=20", OWNER, controller.signal)
    .catch((err: unknown) => err);
  await sleep(200);
  assert.equal(h.turns.waiterCount(), 1);
  controller.abort();
  assert.ok((await dropped) instanceof Error);
  await sleep(100);
  assert.equal(h.turns.waiterCount(), 0);
});

test("wait outside 0-25 seconds or not a number is a 400", async () => {
  const h = harness();
  const launch = await h.launched();
  for (const query of ["?wait=26", "?wait=-1", "?wait=abc", "?wait=1.5"]) {
    const res = await h.poll(launch.sessionId, launch.turnId, query);
    assert.equal(res.status, 400, query);
  }
});

test("a turn that ends without a reply is done and failed", async () => {
  const h = harness();
  const launch = await h.launched();
  h.emit(launch.sessionId, launch.conversationId, {
    type: "end",
    messageId: "m1",
    content: "",
    thinking: "",
  });
  h.runs.settleOpenFor(launch.sessionId, "prime", "completed");
  const body = (await (
    await h.poll(launch.sessionId, launch.turnId)
  ).json()) as LaunchTurnResponse;
  assert.equal(body.done, true);
  assert.equal(body.status, "failed");
  assert.equal(body.reply, null);
  assert.ok(body.error);
});

test("a turn whose Run fails reports the failure", async () => {
  const h = harness();
  const launch = await h.launched();
  h.emit(launch.sessionId, launch.conversationId, {
    type: "error",
    message: "model unavailable",
  });
  h.runs.settleOpenFor(
    launch.sessionId,
    "prime",
    "failed",
    "model unavailable",
  );
  const body = (await (
    await h.poll(launch.sessionId, launch.turnId)
  ).json()) as LaunchTurnResponse;
  assert.deepEqual(body, {
    status: "failed",
    done: true,
    reply: null,
    error: "model unavailable",
  });
});

test("a prompt Prime refuses fails the turn at once", async () => {
  const h = harness({
    deliver: () => ({ delivered: false, reason: "Prime is unavailable." }),
  });
  const launch = await h.launched();
  const body = (await (
    await h.poll(launch.sessionId, launch.turnId, "?wait=5")
  ).json()) as LaunchTurnResponse;
  assert.equal(body.status, "failed");
  assert.equal(body.error, "Prime is unavailable.");
});

test("a turn needs an authenticated reader", async () => {
  const h = harness();
  const launch = await h.launched();
  const res = await h.poll(launch.sessionId, launch.turnId, "", null);
  assert.equal(res.status, 401);
});

test("another user cannot read the owner's turn", async () => {
  const h = harness();
  const launch = await h.launched();
  reply(h, launch, "secret answer");
  const res = await h.poll(launch.sessionId, launch.turnId, "", OTHER);
  assert.equal(res.status, 403);
  assert.ok(!(await res.text()).includes("secret answer"));
});

test("an invited member of Prime's thread can read the turn", async () => {
  const h = harness();
  const launch = await h.launched();
  h.granted.set(`${launch.sessionId}/${OTHER}`, [
    {
      sessionId: launch.sessionId,
      conversationId: launch.conversationId,
      participantId: OTHER,
    } as Membership,
  ]);
  const res = await h.poll(launch.sessionId, launch.turnId, "", OTHER);
  assert.equal(res.status, 200);
});

test("a turn is not readable through another session, nor an unknown id", async () => {
  const h = harness();
  const first = await h.launched("first");
  const second = await h.launched("second");
  assert.notEqual(first.sessionId, second.sessionId);

  const crossed = await h.poll(second.sessionId, first.turnId);
  assert.equal(crossed.status, 404);
  assert.equal((await h.poll(first.sessionId, "no-such-turn")).status, 404);
  assert.equal((await h.poll("no-such-session", first.turnId)).status, 404);
});

test("concurrent launches keep each turn's reply apart", async () => {
  const h = harness();
  const [a, b] = await Promise.all([h.launched("a"), h.launched("b")]);
  reply(h, b, "reply for b");
  reply(h, a, "reply for a");
  const bodyA = (await (
    await h.poll(a.sessionId, a.turnId)
  ).json()) as LaunchTurnResponse;
  const bodyB = (await (
    await h.poll(b.sessionId, b.turnId)
  ).json()) as LaunchTurnResponse;
  assert.equal(bodyA.reply, "reply for a");
  assert.equal(bodyB.reply, "reply for b");
});

test("an invalid bundle leaves no session behind", async () => {
  const h = harness({ bundle: Buffer.from("not a zip") });
  const res = await h.launch({ bundleId: "tangle", prompt: "hi" });
  assert.equal(res.status, 400);
  assert.equal((await h.store.listSessions()).length, 0);
  assert.equal(h.disposed.length, 1, "any spawned agents are disposed");
});

test("a launch whose prompt cannot be posted tears the session down", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = harness({ failPost: true });
  const res = await h.launch({ bundleId: "tangle", prompt: "hi" });
  assert.equal(res.status, 500);
  assert.equal((await h.store.listSessions()).length, 0);
  assert.equal(h.disposed.length, 1);
  assert.equal(h.turns.waiterCount(), 0);
});

test("a turn that completes before the launch post returns still reads its reply", async () => {
  const h = harness({
    deliver: (request, sim) => {
      sim.openPromptRun(request);
      const conversationId = request.conversationId ?? "";
      sim.emit(request.sessionId, conversationId, {
        type: "end",
        messageId: "m-sync",
        content: "instant answer",
        thinking: "",
      });
      sim.runs.settleOpenFor(request.sessionId, "prime", "completed");
      return { delivered: true };
    },
  });
  const launch = await h.launched();
  const body = (await (
    await h.poll(launch.sessionId, launch.turnId)
  ).json()) as LaunchTurnResponse;
  assert.equal(body.status, "completed");
  assert.equal(body.reply, "instant answer");
});

test("unrelated Prime activity in the session never becomes the turn's reply", async () => {
  const h = harness({
    // Admission holds the prompt: woken, but no Run yet.
    deliver: () => ({ delivered: true }),
  });
  const launch = await h.launched();
  const { sessionId, conversationId } = launch;

  h.runs.open({
    sessionId,
    participantId: "prime",
    homeConversationId: conversationId,
    ingress: "schedule",
  });
  h.emit(sessionId, conversationId, {
    type: "end",
    messageId: "m-trigger",
    content: "a schedule's report",
    thinking: "",
  });
  h.runs.settleOpenFor(sessionId, "prime", "completed");
  const pending = (await (
    await h.poll(sessionId, launch.turnId)
  ).json()) as LaunchTurnResponse;
  assert.equal(pending.status, "running");

  h.sim.openPromptRun(h.delivered[0] as DeliveryRequest);
  reply(h, launch, "the prompt's answer");
  const body = (await (
    await h.poll(sessionId, launch.turnId)
  ).json()) as LaunchTurnResponse;
  assert.equal(body.reply, "the prompt's answer");
});

test("a launch delivered while Prime is mid-run fails rather than guess", async () => {
  const h = harness({
    ensure: async (sessionId, sim) => {
      const agents = await h.store.listAgents(sessionId);
      sim.runs.open({
        sessionId,
        participantId: "prime",
        homeConversationId: agents[0]?.homeConversationId,
        ingress: "tool",
      });
    },
  });
  const launch = await h.launched();
  reply(h, launch, "answer from the run in flight");
  const body = (await (
    await h.poll(launch.sessionId, launch.turnId)
  ).json()) as LaunchTurnResponse;
  assert.equal(body.status, "failed");
  assert.equal(body.reply, null);
});

test("a launch whose caller hangs up mid-request still finishes provisioning", async () => {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness({ ensure: () => gate });
  const controller = new AbortController();
  const aborted = fetch(`${h.base}/api/session-launches`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: bearer(OWNER),
    },
    body: JSON.stringify({ bundleId: "tangle", prompt: "hi" }),
    signal: controller.signal,
  }).catch((err: unknown) => err);
  await sleep(200);
  controller.abort();
  assert.ok((await aborted) instanceof Error);
  release();
  await sleep(200);

  const [session] = await h.store.listSessions();
  assert.ok(session, "the session exists for its owner to open");
  assert.equal(h.delivered.length, 1, "Prime still got the prompt once");
});

// Review repro: the session must be restricted from its first write, not after
// the bundle installs, or a stranger could join it in between.
test("a launched session is restricted while its bundle is still installing", async () => {
  let release = (): void => {};
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness({ ensure: () => gate });
  const pending = h.launch({ bundleId: "tangle", prompt: "hi" });
  await sleep(200);
  try {
    await assertRestrictedMidInstall(h);
  } finally {
    release();
  }
  assert.equal((await pending).status, 201);
});

async function assertRestrictedMidInstall(h: ReturnType<typeof harness>) {
  const [session] = await h.store.listSessions();
  assert.ok(session, "the session exists mid-install");
  assert.equal(session.accessPolicy, "restricted");
  const agents = await h.store.listAgents(session.id);
  const stranger = humanAuthor({ email: OTHER, first_name: "", last_name: "" });
  assert.equal(
    authorizedConversations(stranger, session, agents, []).size,
    0,
    "a stranger joining now sees no Conversation",
  );
}

test("a plain session create still defaults to open", async () => {
  const h = harness();
  const session = await h.store.createSession({ name: "plain" });
  assert.equal(session.accessPolicy, "open");
});

// Review repro: the same person's other message reaching Prime while the launch
// waits makes its reply impossible to attribute; it must never be taken.
test("the same person's other message never supplies the launch turn's reply", async () => {
  let held: DeliveryRequest | undefined;
  const h = harness({
    deliver: (request, sim) => {
      if (!held) held = request;
      else sim.openPromptRun(request);
      return { delivered: true };
    },
  });
  const launch = await h.launched();
  const { sessionId, conversationId } = launch;

  await h.conversations.post({
    sessionId,
    conversationId,
    author: humanAuthor({ email: OWNER, first_name: "", last_name: "" }),
    content: "unrelated follow-up",
  });
  h.emit(sessionId, conversationId, {
    type: "end",
    messageId: "m-other",
    content: "answer to the follow-up",
    thinking: "",
  });
  h.runs.settleOpenFor(sessionId, "prime", "completed");
  const failed = (await (
    await h.poll(sessionId, launch.turnId)
  ).json()) as LaunchTurnResponse;
  assert.equal(failed.status, "failed");
  assert.equal(failed.reply, null);

  h.sim.openPromptRun(held as DeliveryRequest);
  reply(h, launch, "answer to the launch prompt");
  const body = (await (
    await h.poll(sessionId, launch.turnId)
  ).json()) as LaunchTurnResponse;
  assert.equal(body.status, "failed", "a failed turn is never revived");
  assert.equal(body.reply, null);
});

// Review repro: Prime already mid-run takes the prompt into that Run, which
// then finishes before the launch post has even returned. Queued behind other
// work, the reply can't be attributed, so the turn fails with nothing shown.
test("a prompt queued into a Run that finishes before the post returns fails without a reply", async () => {
  const h = harness({
    ensure: async (sessionId, sim) => {
      const agents = await h.store.listAgents(sessionId);
      sim.runs.open({
        sessionId,
        participantId: "prime",
        homeConversationId: agents[0]?.homeConversationId,
        ingress: "tool",
      });
    },
    deliver: (request, sim) => {
      sim.openPromptRun(request);
      sim.emit(request.sessionId, request.conversationId ?? "", {
        type: "end",
        messageId: "m-busy",
        content: "covers the queued prompt",
        thinking: "",
      });
      sim.runs.settleOpenFor(request.sessionId, "prime", "completed");
      return { delivered: true };
    },
  });
  const launch = await h.launched();
  const body = (await (
    await h.poll(launch.sessionId, launch.turnId)
  ).json()) as LaunchTurnResponse;
  assert.equal(body.status, "failed");
  assert.equal(body.reply, null);
});

// Review repro: a poll whose client leaves while it is still being authorized
// must not park a waiter afterwards.
test("a poll dropped during authorization never parks a waiter", async () => {
  let release = (): void => {};
  const membershipGate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const h = harness({ membershipGate });
  const launch = await h.launched();

  const controller = new AbortController();
  const dropped = h
    .poll(launch.sessionId, launch.turnId, "?wait=20", OWNER, controller.signal)
    .catch((err: unknown) => err);
  await sleep(200);
  controller.abort();
  assert.ok((await dropped) instanceof Error);
  await sleep(100);
  release();
  await sleep(200);
  assert.equal(h.turns.waiterCount(), 0);
});

// Review repro: one failed cleanup step must not skip the others or replace the
// error the caller sees.
test("a failing session delete still disposes agents and triggers and keeps the install error", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = harness({ bundle: Buffer.from("not a zip"), failDelete: true });
  const res = await h.launch({ bundleId: "tangle", prompt: "hi" });
  assert.equal(res.status, 400);
  const body = (await res.json()) as { error: string };
  assert.doesNotMatch(body.error, /delete failed/);
  assert.equal(h.disposed.length, 1);
  assert.equal(h.triggersDisposed.length, 1);
});

test("a failing session delete after a failed post still disposes and answers 500", async (t) => {
  t.mock.method(console, "error", () => {});
  const h = harness({ failPost: true, failDelete: true });
  const res = await h.launch({ bundleId: "tangle", prompt: "hi" });
  assert.equal(res.status, 500);
  assert.deepEqual((await res.json()) as unknown, { error: "post failed" });
  assert.equal(h.disposed.length, 1);
  assert.equal(h.triggersDisposed.length, 1);
});

test("a Prime that is not a local agent is refused up front, not left running", async () => {
  const h = harness({ remotePrime: true });
  const res = await h.launch({ bundleId: "tangle", prompt: "hi" });
  assert.equal(res.status, 409);
  assert.equal((await h.store.listSessions()).length, 0);
  assert.equal(h.delivered.length, 0);
  assert.equal(h.disposed.length, 1);
});
