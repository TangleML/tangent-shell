import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { after, test } from "node:test";

// The internal routes check this token, which config reads at load time.
process.env.TANGENT_INTERNAL_TOKEN = "test-internal-token";

const express = (await import("express")).default;
const { createInternalSessionRouter } = await import("./internalSession.ts");
const { InMemorySessionStore } =
  await import("../store/inMemorySessionStore.ts");
const { InMemoryParticipantStore } =
  await import("../store/inMemoryParticipantStore.ts");
const { InMemoryMembershipStore } =
  await import("../store/inMemoryMembershipStore.ts");
const { ConversationRouter } =
  await import("../conversation/conversationRouter.ts");
const { MembershipRegistry } =
  await import("../conversation/membershipRegistry.ts");
const { QuestionRegistry } = await import("../conversation/questions.ts");
const { connectorFor } = await import("@tangent/shared/contracts.ts");
import type { Server } from "socket.io";

const closers: (() => void)[] = [];
after(() => {
  for (const close of closers) close();
});

async function serve() {
  const store = new InMemorySessionStore(new InMemoryParticipantStore());
  const session = await store.createSession({ name: "S" });
  const dismissed: { sessionId: string; agentId: string }[] = [];
  const memberships = new MembershipRegistry(
    store,
    new InMemoryMembershipStore(),
    () => true,
  );
  const io = { to: () => ({ emit: () => {} }) } as unknown as Server;
  const router = new ConversationRouter(io, store, memberships);
  const questions = new QuestionRegistry(store);
  router.useQuestions(questions);

  const app = express();
  app.use(express.json());
  app.use(
    "/internal/session",
    createInternalSessionRouter(
      store,
      () => undefined,
      (sessionId, agentId) => dismissed.push({ sessionId, agentId }),
      questions,
    ),
  );
  const server = app.listen(0);
  closers.push(() => server.close());
  const { port } = server.address() as AddressInfo;

  function post(route: string, body: unknown) {
    return fetch(`http://127.0.0.1:${port}/internal/session/${route}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer test-internal-token",
      },
      body: JSON.stringify(body),
    });
  }

  return {
    store,
    session,
    dismissed,
    questions,
    dismiss: (agentId: string) =>
      post("dismiss-subagent", { sessionId: session.id, agentId }),
    post,
  };
}

async function recordSubagent(
  store: InstanceType<typeof InMemorySessionStore>,
  sessionId: string,
  id: string,
  status: "active" | "completed",
) {
  await store.recordAgent(sessionId, {
    id,
    role: "subagent",
    name: id,
    status,
    connector: connectorFor("pi-stdio"),
  });
}

test("dismiss-subagent drops a finished sub-agent and tells the room", async () => {
  const { store, session, dismissed, dismiss } = await serve();
  await recordSubagent(store, session.id, "sub-done", "completed");

  const res = await dismiss("sub-done");

  assert.equal(res.status, 200);
  assert.deepEqual(dismissed, [{ sessionId: session.id, agentId: "sub-done" }]);
  const agents = await store.listAgents(session.id);
  assert.ok(agents.find(({ id }) => id === "sub-done")?.dismissedAt);
});

test("dismiss-subagent refuses a sub-agent that is still running", async () => {
  const { store, session, dismissed, dismiss } = await serve();
  await recordSubagent(store, session.id, "sub-busy", "active");

  const res = await dismiss("sub-busy");

  assert.equal(res.status, 409);
  assert.deepEqual(dismissed, []);
});

test("dismiss-subagent says when there is no such sub-agent", async () => {
  const { dismissed, dismiss } = await serve();

  const res = await dismiss("nobody");

  assert.equal(res.status, 404);
  assert.deepEqual(dismissed, []);
});

test("dismiss-subagent treats an already dismissed sub-agent as gone", async () => {
  const { store, session, dismissed, dismiss } = await serve();
  await recordSubagent(store, session.id, "sub-done", "completed");
  await dismiss("sub-done");

  const res = await dismiss("sub-done");

  assert.equal(res.status, 404);
  assert.equal(dismissed.length, 1, "the room is told only once");
});

test("ask-question backfills positional item ids and rejects malformed bodies", async () => {
  const { session, post } = await serve();

  const ok = await post("ask-question", {
    sessionId: session.id,
    questions: [
      { header: "Scope", question: "Which window?", options: [] },
      {
        header: "Format",
        question: "Pick a format",
        options: [{ label: "CSV" }, { label: "JSON" }],
      },
    ],
  });
  assert.equal(ok.status, 200);
  const asked = (await ok.json()) as {
    question: { id: string; questions: { id: string }[] };
  };
  assert.deepEqual(
    asked.question.questions.map((item) => item.id),
    ["q1", "q2"],
  );

  const bad = await post("ask-question", {
    sessionId: session.id,
    questions: [
      {
        header: "WayTooLongHeader",
        question: "Bad?",
        options: [],
      },
    ],
  });
  assert.equal(bad.status, 400);
});

test("cancel-question returns 409 while answering, then 200 cancelled and closed", async () => {
  const { session, questions, post } = await serve();
  const askRes = await post("ask-question", {
    sessionId: session.id,
    questions: [{ header: "Scope", question: "Which?", options: [] }],
  });
  const { question } = (await askRes.json()) as { question: { id: string } };

  const claimed = await questions.claimAnswer(session.id, question.id, {
    answers: [{ id: "q1", selected: [], other: "last week" }],
  });
  assert.ok(claimed.ok);

  const busy = await post("cancel-question", {
    sessionId: session.id,
    questionId: question.id,
  });
  assert.equal(busy.status, 409);

  questions.releaseAnswer(session.id, question.id);
  const cancelled = await post("cancel-question", {
    sessionId: session.id,
    questionId: question.id,
    reason: "Answered in chat",
  });
  assert.equal(cancelled.status, 200);
  assert.deepEqual(await cancelled.json(), { ok: true, outcome: "cancelled" });

  const already = await post("cancel-question", {
    sessionId: session.id,
    questionId: question.id,
  });
  assert.equal(already.status, 200);
  assert.deepEqual(await already.json(), { ok: true, outcome: "closed" });
});
