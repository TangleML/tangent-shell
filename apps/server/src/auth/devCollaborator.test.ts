import assert from "node:assert/strict";
import { once } from "node:events";
import { test, type TestContext } from "node:test";

import { humanAuthor } from "@tangent/shared/contracts.ts";
import express from "express";

import { errorHandler } from "../middleware/errorHandler.ts";
import {
  requireAdmin,
  requireBundleEditor,
} from "../middleware/requireRole.ts";
import { createMeRouter } from "../routes/me.ts";
import { resolveSocketAuthor } from "../sockets/chat.ts";
import type { BundleEditorStore } from "../store/bundleEditorStore.ts";
import {
  createDevCollaborator,
  devCollaboratorIdentity,
} from "./devCollaborator.ts";

const editors: BundleEditorStore = {
  list: async () => [],
  has: async () => false,
  add: async () => {
    throw new Error("Unexpected editor update");
  },
  remove: async () => false,
};

async function localDevelopmentServer(t: TestContext): Promise<string> {
  const previous = process.env.NODE_ENV;
  t.after(() => {
    if (previous === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = previous;
  });
  process.env.NODE_ENV = "development";
  const app = express();
  app.use(express.json());
  app.post("/api/dev/collaborators", createDevCollaborator);
  app.use("/api/me", createMeRouter(editors));
  app.get("/admin", requireAdmin(new Set()), (_req, res) =>
    res.sendStatus(200),
  );
  app.get("/editor", requireBundleEditor(editors, new Set()), (_req, res) =>
    res.sendStatus(200),
  );
  app.use(errorHandler);
  const server = app.listen(0, "127.0.0.1");
  t.after(() => {
    server.close();
  });
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return `http://127.0.0.1:${address.port}`;
}

const profile = { name: "Jamie Rivera", email: "jamie@example.org" };

function createGuest(
  base: string,
  body = profile,
  origin = "http://localhost:3000",
) {
  return fetch(`${base}/api/dev/collaborators`, {
    method: "POST",
    headers: { Origin: origin, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

test("a local guest uses one synthetic identity over HTTP and chat, with their chosen portrait labels", async (t) => {
  const base = await localDevelopmentServer(t);
  const response = await createGuest(base);
  assert.equal(response.status, 201);
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  const { token } = (await response.json()) as { token: string };
  const handshake = { host: "localhost:8787", origin: "http://localhost:3000" };
  const guest = devCollaboratorIdentity(token, handshake, "::1");
  assert.ok(guest);
  assert.match(guest.email, /^guest-[a-f0-9]{32}@collaborators\.invalid$/);
  const headers = { Authorization: `Bearer ${token}` };
  assert.deepEqual(await (await fetch(`${base}/api/me`, { headers })).json(), {
    ...guest,
    user_id: guest.email,
    first_name: profile.name,
    displayEmail: profile.email,
  });
  assert.deepEqual(
    resolveSocketAuthor(handshake, token, "::1"),
    humanAuthor(guest),
  );
  assert.deepEqual(
    await (await fetch(`${base}/api/me/permissions`, { headers })).json(),
    {
      isAdmin: false,
      canEditBundles: false,
    },
  );
  for (const path of ["/admin", "/editor"]) {
    assert.equal((await fetch(base + path, { headers })).status, 403);
    assert.equal((await fetch(base + path)).status, 200);
  }
  const second = (await (await createGuest(base)).json()) as { token: string };
  assert.notEqual(
    devCollaboratorIdentity(second.token, handshake, "::1")?.email,
    guest.email,
  );
});

test("a guest requires valid profile fields and a local development connection", async (t) => {
  const base = await localDevelopmentServer(t);
  assert.equal(
    (await createGuest(base, { ...profile, email: "invalid" })).status,
    400,
  );
  assert.equal(
    (await createGuest(base, { ...profile, name: " " })).status,
    400,
  );
  assert.equal(
    (await createGuest(base, profile, "https://example.org")).status,
    404,
  );
  const { token } = (await (await createGuest(base)).json()) as {
    token: string;
  };
  const handshake = { host: "localhost:8787" };
  assert.equal(resolveSocketAuthor(handshake, token, "192.0.2.1"), null);
  assert.equal(
    resolveSocketAuthor({ host: "example.org" }, token, "::1"),
    null,
  );
  assert.equal(
    resolveSocketAuthor(
      { ...handshake, origin: "https://example.org" },
      token,
      "::1",
    ),
    null,
  );
  assert.equal(
    resolveSocketAuthor(handshake, "dev-collaborator-invalid", "::1"),
    null,
  );
  process.env.NODE_ENV = "production";
  assert.equal((await createGuest(base)).status, 404);
  assert.equal(
    (
      await fetch(`${base}/api/me`, {
        headers: { Authorization: `Bearer ${token}` },
      })
    ).status,
    401,
  );
  assert.equal(resolveSocketAuthor(handshake, token, "::1"), null);
});
