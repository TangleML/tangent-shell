import type { UserPermissions } from "@tangent/shared/contracts.ts";
import { type Request, type Response, Router } from "express";

import { issueDevCollaboratorToken } from "../auth/devCollaborator.ts";
import { resolveUserIdentity } from "../auth/identity.ts";
import { requestEmail, resolvePermissions } from "../auth/permissions.ts";
import type { BundleEditorStore } from "../store/bundleEditorStore.ts";

/**
 * Handles `GET /api/me`. Resolves the current user from an
 * `Authorization: Bearer` JWT (the embed passes one cross-origin) or the
 * Oktasso JWT in the configured cookie and returns the full identity. `user_id`
 * is kept (set to the email) for backward compatibility alongside the
 * structured `email` / `first_name` / `last_name` fields.
 */
function handleGetMe(req: Request, res: Response): void {
  const identity = resolveUserIdentity(req);
  if (!identity) {
    res.status(401).json({ error: "Invalid or missing token" });
    return;
  }

  res.json({ user_id: identity.email, ...identity });
}

/** Handles `GET /api/me/permissions`: what the caller may manage. */
async function handleGetPermissions(
  editors: BundleEditorStore,
  req: Request,
  res: Response,
): Promise<void> {
  const response: UserPermissions = await resolvePermissions(
    requestEmail(req),
    editors,
  );
  res.json(response);
}

/**
 * Public REST router exposing the current user, derived from the Oktasso JWT in
 * the `OKTASSO_TOKEN` cookie. The signature is not verified at this time.
 */
export function createMeRouter(editors: BundleEditorStore): Router {
  const router = Router();
  router.get("/", (req: Request, res: Response) => handleGetMe(req, res));
  router.get("/permissions", (req: Request, res: Response) =>
    handleGetPermissions(editors, req, res),
  );
  return router;
}

/** Issues the tab-scoped test identity used by the local development UI. */
export function createDevCollaborator(req: Request, res: Response): void {
  const token = issueDevCollaboratorToken(
    req.headers,
    req.socket.remoteAddress,
    req.body,
  );
  if (token === null) {
    res.sendStatus(404);
    return;
  }
  res.set("Cache-Control", "no-store").status(201).json({ token });
}
