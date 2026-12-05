import {
  humanAuthor,
  type Session,
  type UserIdentity,
} from "@tangent/shared/contracts.ts";
import type { Request, Response, Router } from "express";
import { z } from "zod";

import { resolveUserIdentity } from "../../auth/identity.ts";
import type { ParticipantService } from "../../conversation/participantService.ts";
import type { TurnTracker } from "../../conversation/turnTracker.ts";
import { getValidated, validate } from "../../middleware/validate.ts";
import { authorizedConversations } from "../../sockets/chat.ts";
import type { SessionStore } from "../../store/sessionStore.ts";
import { loadSession } from "./utils.ts";

/** Longest a turn poll parks, kept under common 30s proxy idle timeouts. */
export const MAX_TURN_WAIT_SECONDS = 25;

export const turnParamsSchema = z.object({
  id: z.string().min(1),
  turnId: z.string().min(1),
});
type TurnParams = z.infer<typeof turnParamsSchema>;

export const turnQuerySchema = z.object({
  wait: z.coerce.number().int().min(0).max(MAX_TURN_WAIT_SECONDS).default(0),
});
type TurnQuery = z.infer<typeof turnQuerySchema>;

export interface TurnRouteDeps {
  store: SessionStore;
  participants: Pick<ParticipantService, "membershipsOf">;
  turns: TurnTracker;
}

/**
 * Aborts when the client goes away. Listens on the response: a request's
 * `close` fires as soon as its body is read, which would end every poll early.
 */
function abortOnClientClose(res: Response): AbortSignal {
  const controller = new AbortController();
  if (res.destroyed) controller.abort();
  else res.on("close", () => controller.abort());
  return controller.signal;
}

/** The `chat:join` gate: whether this person may read the Conversation. */
async function mayRead(
  deps: TurnRouteDeps,
  user: UserIdentity,
  session: Session,
  conversationId: string,
): Promise<boolean> {
  const author = humanAuthor(user);
  const [agents, memberships] = await Promise.all([
    deps.store.listAgents(session.id),
    deps.participants.membershipsOf(session.id, author.id),
  ]);
  return authorizedConversations(author, session, agents, memberships).has(
    conversationId,
  );
}

/**
 * Resolves the session whose turn the caller may read, or answers 401, 404 or
 * 403 and returns undefined.
 */
async function readableTurnSession(
  deps: TurnRouteDeps,
  req: Request,
  res: Response,
  params: TurnParams,
): Promise<Session | undefined> {
  const user = resolveUserIdentity(req.headers);
  if (!user) {
    res.status(401).json({ error: "Authentication required" });
    return undefined;
  }
  const session = await loadSession(deps.store, res, params.id);
  if (!session) return undefined;

  const conversationId = deps.turns.conversationOf(session.id, params.turnId);
  if (!conversationId) {
    res.status(404).json({ error: "Turn not found" });
    return undefined;
  }
  if (!(await mayRead(deps, user, session, conversationId))) {
    res.status(403).json({ error: "Forbidden" });
    return undefined;
  }
  return session;
}

/**
 * `GET /:id/turns/:turnId?wait=N`: a launched turn's state, long-polled up to
 * `wait` seconds. Readable by whoever may read the turn's Conversation over the
 * socket: the owner, an invited member, or anyone on an `open` session.
 */
export async function handleGetTurn(
  deps: TurnRouteDeps,
  req: Request,
  res: Response,
): Promise<void> {
  // Listening before any await, so a client gone during authorization never
  // leaves a waiter parked.
  const clientGone = abortOnClientClose(res);
  const { params, query } = getValidated<unknown, TurnParams, TurnQuery>(req);
  const session = await readableTurnSession(deps, req, res, params);
  if (!session || res.destroyed) return;

  const turn = await deps.turns.wait(
    session.id,
    params.turnId,
    query.wait * 1000,
    clientGone,
  );
  if (res.destroyed) return;
  if (turn) res.json(turn);
  else res.status(404).json({ error: "Turn not found" });
}

export function registerTurnRoutes(router: Router, deps: TurnRouteDeps): void {
  router.get(
    "/:id/turns/:turnId",
    validate({ params: turnParamsSchema, query: turnQuerySchema }),
    (req: Request, res: Response) => handleGetTurn(deps, req, res),
  );
}
