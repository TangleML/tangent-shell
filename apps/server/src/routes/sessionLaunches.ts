import { randomUUID } from "node:crypto";

import {
  humanAuthor,
  type Session,
  type SessionLaunchResponse,
  type UserIdentity,
} from "@tangent/shared/contracts.ts";
import { type Request, type Response, Router } from "express";
import { z } from "zod";

import { resolveUserIdentity } from "../auth/identity.ts";
import { PUBLIC_URL } from "../config.ts";
import type { PostResult } from "../conversation/conversationRouter.ts";
import {
  type OrchestratorIdentity,
  orchestratorIdentity,
} from "../conversation/participantRegistry.ts";
import type { TurnTracker } from "../conversation/turnTracker.ts";
import { getValidated, validate } from "../middleware/validate.ts";
import { type ChatPostDeps, postChatMessage } from "../sockets/chat.ts";
import {
  discardSession,
  installSessionBundle,
  type SessionCreateDeps,
} from "./sessions/handlers.ts";

/** Upper bound on a launch prompt, well inside the JSON body limit. */
export const MAX_LAUNCH_PROMPT_CHARS = 100_000;

export const sessionLaunchSchema = z.object({
  bundleId: z.string().min(1),
  prompt: z
    .string()
    .max(MAX_LAUNCH_PROMPT_CHARS)
    .refine((prompt) => prompt.trim().length > 0, "prompt must not be blank"),
});
type SessionLaunchInput = z.infer<typeof sessionLaunchSchema>;

export interface SessionLaunchDeps {
  create: SessionCreateDeps;
  chat: ChatPostDeps;
  turns: TurnTracker;
}

/** The session's page, on the configured public URL or the request's origin. */
function sessionUrlFor(req: Request, sessionId: string): string {
  const base = PUBLIC_URL || `${req.protocol}://${req.get("host") ?? ""}`;
  return `${base}/sessions/${encodeURIComponent(sessionId)}`;
}

/** Creates the caller's session from the bundle, restricted to its owner. */
async function provisionLaunch(
  deps: SessionLaunchDeps,
  zipBuffer: Buffer,
  user: UserIdentity,
): Promise<Session> {
  // Restricted from the moment it exists, so no one else can join it while
  // the bundle installs.
  const created = await deps.create.store.createSession({
    user,
    accessPolicy: "restricted",
  });
  // installSessionBundle tears the session down itself when it throws.
  const session = await installSessionBundle(deps.create, created, {
    zipBuffer,
    user,
    resources: [],
    env: undefined,
    memory: undefined,
  });
  if (session) return session;
  const missing = new Error("Session not found");
  await discardSession(deps.create, created.id, missing);
  throw missing;
}

/**
 * Posts the prompt into Prime's thread through the `chat:message` path and
 * follows the turn it starts. The turn id is the prompt's Message id, so the
 * tracker binds whichever Run Prime reports placing it in. A prompt Prime
 * refuses or never receives settles the turn as failed.
 */
async function startTurn(
  deps: SessionLaunchDeps,
  session: Session,
  user: UserIdentity,
  prime: OrchestratorIdentity,
  prompt: string,
): Promise<string> {
  const { orchestratorId, homeConversationId: conversationId } = prime;
  const turnId = randomUUID();
  deps.turns.begin(session.id, conversationId, turnId, orchestratorId);
  try {
    const result = await postChatMessage(
      deps.chat,
      humanAuthor(user),
      session,
      { sessionId: session.id, conversationId, content: prompt },
      turnId,
    );
    settleUndelivered(deps.turns, turnId, result, orchestratorId);
    return turnId;
  } catch (err) {
    deps.turns.drop(turnId);
    throw err;
  }
}

/** Fails the turn when Prime refused the prompt or was never woken by it. */
function settleUndelivered(
  turns: TurnTracker,
  turnId: string,
  result: PostResult,
  orchestratorId: string,
): void {
  const refusal = result.refused.find(
    (refused) => refused.participantId === orchestratorId,
  );
  if (refusal) turns.fail(turnId, refusal.reason);
  else if (!result.woke.includes(orchestratorId))
    turns.fail(turnId, "Prime did not receive the prompt.");
}

/**
 * `POST /api/session-launches`: creates a session from a saved bundle, owned by
 * the authenticated caller, and starts one Prime turn with `prompt`. Uses the
 * interactive create and chat paths, so the session is the same as one a person
 * opened and typed into.
 */
export async function handleSessionLaunch(
  deps: SessionLaunchDeps,
  req: Request,
  body: SessionLaunchInput,
  res: Response,
): Promise<void> {
  const user = resolveUserIdentity(req.headers);
  if (!user) {
    res.status(401).json({ error: "Authentication required" });
    return;
  }

  const zipBuffer = await deps.create.agentBundleStore.readBundle(
    body.bundleId,
  );
  if (!zipBuffer) {
    res.status(404).json({ error: "Agent bundle not found" });
    return;
  }

  let session: Session;
  try {
    session = await provisionLaunch(deps, zipBuffer, user);
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
    return;
  }

  const prime = await orchestratorIdentity(deps.create.store, session.id);
  // Only a local Prime reports where it placed a prompt; a turn on any other
  // would never settle, so refuse up front.
  if (!deps.chat.pi.hasAgent(session.id, prime.orchestratorId)) {
    await discardSession(deps.create, session.id, "no local Prime");
    res
      .status(409)
      .json({ error: "This bundle's Prime cannot answer launched turns." });
    return;
  }
  let turnId: string;
  try {
    turnId = await startTurn(deps, session, user, prime, body.prompt);
  } catch (err) {
    await discardSession(deps.create, session.id, err);
    throw err;
  }

  const response: SessionLaunchResponse = {
    sessionId: session.id,
    conversationId: prime.homeConversationId,
    turnId,
    sessionUrl: sessionUrlFor(req, session.id),
  };
  res.status(201).json(response);
}

export function createSessionLaunchesRouter(deps: SessionLaunchDeps): Router {
  const router = Router();
  router.post(
    "/",
    validate({ body: sessionLaunchSchema }),
    (req: Request, res: Response) =>
      handleSessionLaunch(
        deps,
        req,
        getValidated<SessionLaunchInput>(req).body,
        res,
      ),
  );
  return router;
}
