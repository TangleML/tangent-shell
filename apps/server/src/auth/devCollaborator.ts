import { createHash, randomBytes } from "node:crypto";
import type { IncomingHttpHeaders } from "node:http";

import type { UserIdentity } from "@tangent/shared/contracts.ts";
import type { Request, Response } from "express";
import { z } from "zod";

import { HttpError } from "../middleware/errorHandler.ts";

const TOKEN_PREFIX = "dev-collaborator-";
const RAW_TOKEN = /^dev-collaborator-[a-f0-9]{64}$/;
const profileSchema = z.strictObject({
  name: z
    .string()
    .trim()
    .min(1)
    .max(100)
    .regex(/^[^\p{Cc}]+$/u),
  email: z.string().trim().max(254).pipe(z.email()),
});
const LOCAL_HOST = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::[0-9]+)?$/i;
const LOCAL_PEERS = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

function isLocalOrigin(origin: string | undefined): boolean {
  if (origin === undefined) return true;
  const match = /^https?:\/\/([^/]+)$/i.exec(origin);
  return !!match && LOCAL_HOST.test(match[1]);
}

function developmentServer(): boolean {
  const mode = process.env.NODE_ENV;
  return mode === undefined
    ? process.env.npm_lifecycle_event === "dev"
    : mode === "development";
}

function isLocalDevelopment(
  headers: IncomingHttpHeaders,
  peer: string | undefined,
): boolean {
  return (
    developmentServer() &&
    LOCAL_PEERS.has(peer ?? "") &&
    LOCAL_HOST.test(headers.host ?? "") &&
    isLocalOrigin(headers.origin)
  );
}

export function createDevCollaborator(req: Request, res: Response): void {
  if (!isLocalDevelopment(req.headers, req.socket.remoteAddress)) {
    res.sendStatus(404);
    return;
  }
  const profile = profileSchema.safeParse(req.body);
  if (!profile.success)
    throw new HttpError(400, "Enter a name and a valid email address");
  // Only the randomly generated secret determines the guest’s access.
  const raw = TOKEN_PREFIX + randomBytes(32).toString("hex");
  const token =
    raw + "~" + Buffer.from(JSON.stringify(profile.data)).toString("base64url");
  res.set("Cache-Control", "no-store").status(201).json({ token });
}

export function isDevCollaboratorEmail(email: string | undefined): boolean {
  return /^guest-[a-f0-9]{32}@collaborators\.invalid$/i.test(email ?? "");
}

function readDisplayProfile(encoded: string) {
  if (!/^[\w-]{1,2048}$/.test(encoded))
    throw new HttpError(401, "Invalid test collaborator");
  try {
    return profileSchema.parse(
      JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")),
    );
  } catch {
    throw new HttpError(401, "Invalid test collaborator");
  }
}

export function devCollaboratorIdentity(
  token: string,
  headers: IncomingHttpHeaders,
  peer: string | undefined,
): UserIdentity | null {
  if (!token.startsWith(TOKEN_PREFIX)) return null;
  const separator = token.indexOf("~");
  const raw = token.slice(0, separator);
  if (
    separator < 0 ||
    !isLocalDevelopment(headers, peer) ||
    !RAW_TOKEN.test(raw)
  ) {
    throw new HttpError(401, "Invalid test collaborator");
  }
  // The public participant ID must not reveal the token needed to rejoin as them.
  const digest = createHash("sha256").update(raw).digest();
  const email = `guest-${digest.toString("hex", 0, 16)}@collaborators.invalid`;
  const profile = readDisplayProfile(token.slice(separator + 1));
  return {
    email,
    first_name: profile.name,
    last_name: "",
    displayEmail: profile.email,
  };
}
