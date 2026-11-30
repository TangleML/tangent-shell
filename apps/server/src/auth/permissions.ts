import type { Session, UserPermissions } from "@tangent/shared/contracts.ts";
import type { Request } from "express";

import { ADMIN_EMAILS } from "../config.ts";
import type { BundleEditorStore } from "../store/bundleEditorStore.ts";
import { isDevCollaboratorEmail } from "./devCollaborator.ts";
import { resolveUserIdentity } from "./identity.ts";

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

/** Keep ownerless sessions usable locally without treating a test guest as their creator. */
export function sessionOwnedBy(
  session: Session,
  email: string | undefined,
): boolean {
  return session.user
    ? session.user.email === email
    : !isDevCollaboratorEmail(email);
}

/** The role gate is on only once at least one admin is configured. */
export function gateEnabled(
  admins: ReadonlySet<string> = ADMIN_EMAILS,
): boolean {
  return admins.size > 0;
}

/** Everyone except test collaborators is an admin while the gate is off. */
export function isAdmin(
  email: string | undefined,
  admins: ReadonlySet<string> = ADMIN_EMAILS,
): boolean {
  if (isDevCollaboratorEmail(email)) return false;
  if (!gateEnabled(admins)) return true;
  if (!email) return false;
  return admins.has(normalizeEmail(email));
}

/** Whether `email` may upload and delete bundles: admins and listed editors. */
export async function canEditBundles(
  email: string | undefined,
  editors: BundleEditorStore,
  admins: ReadonlySet<string> = ADMIN_EMAILS,
): Promise<boolean> {
  if (isAdmin(email, admins)) return true;
  if (!email || isDevCollaboratorEmail(email)) return false;
  return editors.has(normalizeEmail(email));
}

export async function resolvePermissions(
  email: string | undefined,
  editors: BundleEditorStore,
  admins: ReadonlySet<string> = ADMIN_EMAILS,
): Promise<UserPermissions> {
  return {
    isAdmin: isAdmin(email, admins),
    canEditBundles: await canEditBundles(email, editors, admins),
  };
}

/** The caller's email from its bearer JWT, auth header or cookie, if any. */
export function requestEmail(req: Request): string | undefined {
  return resolveUserIdentity(req)?.email;
}
