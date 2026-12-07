import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, test } from "node:test";

import {
  connectorFor,
  type SessionMention,
  SocketEvents,
} from "@tangent/shared/contracts.ts";

// Point the session root at a throwaway dir before importing modules that read
// config at load time, so `createSession`'s mkdir never touches the repo.
const ROOT = mkdtempSync(path.join(tmpdir(), "mentions-test-"));
process.env.SESSIONS_ROOT = ROOT;

const { resolveMentions } = await import("./mentions.ts");
const express = (await import("express")).default;
const { registerMentionRoutes } =
  await import("../routes/sessions/mentions.ts");
const { handleChatMessage, mentionCandidates } = await import("./chat.ts");
const { ParticipantService } =
  await import("../conversation/participantService.ts");
const { ParticipantRegistry } =
  await import("../conversation/participantRegistry.ts");
const { MembershipRegistry } =
  await import("../conversation/membershipRegistry.ts");
const { RunRegistry } = await import("../runs/runRegistry.ts");
const { InMemorySessionStore } =
  await import("../store/inMemorySessionStore.ts");
const { InMemoryParticipantStore } =
  await import("../store/inMemoryParticipantStore.ts");
const { InMemoryMembershipStore } =
  await import("../store/inMemoryMembershipStore.ts");
const { InMemoryRunStore } = await import("../store/inMemoryRunStore.ts");

type ConnectorRegistry =
  import("../connectors/connectorRegistry.ts").ConnectorRegistry;

after(() => rmSync(ROOT, { recursive: true, force: true }));

/** A ParticipantService over in-memory stores, plus a connector-less roster. */
async function setup() {
  const participantStore = new InMemoryParticipantStore();
  const sessions = new InMemorySessionStore(participantStore);
  const membershipStore = new InMemoryMembershipStore();
  const participantRegistry = new ParticipantRegistry(
    sessions,
    participantStore,
  );
  const memberships = new MembershipRegistry(
    sessions,
    membershipStore,
    () => true,
  );
  const runs = new RunRegistry(new InMemoryRunStore());
  const connectors = {
    cancelRun: () => ({ cancelled: true }),
  } as unknown as ConnectorRegistry;
  const service = new ParticipantService(
    participantStore,
    membershipStore,
    participantRegistry,
    memberships,
    runs,
    connectors,
  );
  const session = await sessions.createSession({ name: "S" });
  // No sub-agents; the mention roster is Prime plus invited humans only.
  const noConnectors = { list: () => [] } as unknown as ConnectorRegistry;
  return { sessions, service, connectors: noConnectors, sessionId: session.id };
}

test("a shared display name uses the selected person's exact address", () => {
  const names = [
    { id: "alex@example.test", name: "Alex" },
    { id: "alex-other@example.test", name: "Alex" },
  ];
  assert.deepEqual(resolveMentions("@Alex or alex@example.test", names), []);
  assert.deepEqual(
    resolveMentions("@alex-other@example.test, please review.", names),
    [names[1].id],
  );
});

test("a mention refreshes the recipient's other open chats only for a readable conversation", async () => {
  const { sessions, service, connectors } = await setup();
  const email = "john@example.test";
  const sender = {
    id: "matt@example.test",
    kind: "human",
    name: "Matt",
  } as const;
  const room = await sessions.createSession({
    name: "Source",
    user: { email: sender.id, first_name: "Matt", last_name: "" },
  });
  const [prime] = await sessions.listAgents(room.id);
  await sessions.updateSession(room.id, { accessPolicy: "restricted" });
  await service.invite(room.id, {
    email,
    displayName: "John",
    conversationIds: [prime.homeConversationId],
  });
  const notices: unknown[] = [];
  const deps = {
    store: sessions,
    participantService: service,
    connectors,
    pi: { hasAgent: () => true },
    conversations: { post: async () => {} },
    io: {
      to: (destination: string) => ({
        emit: (...args: unknown[]) => notices.push([destination, ...args]),
      }),
    },
  } as unknown as import("./chat.ts").ChatHandlerDeps;
  for (const conversationId of [prime.homeConversationId, "private-thread"]) {
    await handleChatMessage({} as import("socket.io").Socket, deps, sender, {
      sessionId: room.id,
      conversationId,
      content: "@John please review",
    });
  }
  assert.deepEqual(notices, [
    [`viewer:${email}`, SocketEvents.MentionsChanged],
  ]);
});

test("an away person can open just their accessible mentions from another project chat", async (t) => {
  const { sessions, service, sessionId: current } = await setup();
  const recipient = "john@example.test";
  const sender = {
    kind: "human",
    id: "matt@example.test",
    name: "Matt",
  } as const;
  const project = ["projectId:one"];
  await sessions.updateSession(current, { tags: project });
  const related = await sessions.createSession({
    name: "Dataset review",
    tags: project,
    user: { email: sender.id, first_name: "Matt", last_name: "" },
  });
  await sessions.updateSession(related.id, { accessPolicy: "restricted" });
  const outside = await sessions.createSession({
    name: "Other project",
    tags: ["projectId:two"],
  });
  const relatedAgents = await sessions.listAgents(related.id);
  const prime = relatedAgents[0].homeConversationId;
  for (const agent of ["worker", "private"]) {
    await sessions.recordAgent(related.id, {
      id: agent,
      name: agent,
      role: "subagent",
      status: "active",
      connector: connectorFor("pi-stdio"),
      homeConversationId: `${agent}-thread`,
    });
  }
  await service.invite(related.id, {
    email: recipient,
    conversationIds: [prime, "worker-thread"],
  });
  await service.invite(outside.id, { email: recipient });
  const message = async (
    id: string,
    seq: number,
    conversationId: string,
    sessionId = related.id,
    author: string = sender.id,
  ) =>
    sessions.appendMessage({
      id,
      seq,
      sessionId,
      conversationId,
      author: { ...sender, id: author },
      content: "@John please review",
      source: { kind: "human" },
      mentions: [recipient],
      createdAt: new Date(seq * 1000).toISOString(),
    });
  await message("first", 1, prime);
  await message("second", 2, "worker-thread");
  await message("restricted", 3, "private-thread");
  await message("self", 4, prime, related.id, recipient);
  await message(
    "unrelated",
    5,
    (await sessions.listAgents(outside.id))[0].homeConversationId,
    outside.id,
  );
  const app = express();
  app.use(express.json());
  const router = express.Router();
  registerMentionRoutes(router, sessions, service);
  app.use("/api/sessions", router);
  const server = app.listen(0);
  t.after(() => server.close());
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/sessions`;
  const headers = {
    authorization: `Bearer test.${Buffer.from(JSON.stringify({ email: recipient })).toString("base64url")}.test`,
    "content-type": "application/json",
  };
  const list = async () =>
    (
      (await (
        await fetch(`${base}/${current}/mentions`, { headers })
      ).json()) as { mentions: SessionMention[] }
    ).mentions;
  const mark = async (messageId: string) =>
    (
      await fetch(`${base}/${related.id}/mentions/viewed`, {
        method: "POST",
        headers,
        body: JSON.stringify({ messageIds: [messageId] }),
      })
    ).status;
  assert.deepEqual(
    (await list()).map((m) => [m.messageId, m.agentId, m.sessionId]),
    [
      ["second", "worker", related.id],
      ["first", undefined, related.id],
    ],
  );
  assert.deepEqual(await (await fetch(`${base}/${current}/mentions`)).json(), {
    mentions: [],
  });
  assert.equal(await mark("restricted"), 404);
  await sessions.markViewed(related.id, recipient, new Date().toISOString());
  assert.equal(
    (await list()).length,
    2,
    "visiting a chat does not dismiss mentions",
  );
  await message("later", 2, prime); // Same timestamp as the displayed mention.
  assert.equal(await mark("second"), 204);
  assert.equal(await mark("first"), 204);
  assert.deepEqual(
    (await list()).map((m) => m.messageId),
    ["later"],
  );
  await service.revoke(related.id, recipient);
  assert.deepEqual(await list(), []);
});

test("an invited human is a mention candidate and @name resolves to their id", async () => {
  const { service, connectors, sessionId } = await setup();
  await service.invite(sessionId, {
    email: "ada@example.com",
    displayName: "Ada Lovelace",
  });

  const candidates = await mentionCandidates(connectors, service, sessionId);
  assert.ok(
    candidates.some(
      (c) => c.id === "ada@example.com" && c.name === "Ada Lovelace",
    ),
    "the invited human should be a candidate",
  );

  // Multiword names are reachable when typed without spaces (server normalizes).
  const resolved = resolveMentions(
    "hey @AdaLovelace can you look?",
    candidates,
  );
  assert.deepEqual(resolved, ["ada@example.com"]);
});

test("a revoked human is dropped from the mention roster", async () => {
  const { service, connectors, sessionId } = await setup();
  await service.invite(sessionId, {
    email: "ada@example.com",
    displayName: "Ada Lovelace",
  });
  await service.revoke(sessionId, "ada@example.com");

  const candidates = await mentionCandidates(connectors, service, sessionId);
  assert.ok(!candidates.some((c) => c.id === "ada@example.com"));
});
