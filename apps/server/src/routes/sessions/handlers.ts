import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type {
  AgentUsage,
  Attachment,
  HostResourceInput,
  MemoryBinding,
  Run,
  RunUsage,
  Session,
  SessionActivity,
  SessionConfigMeta,
  SessionUsage,
  UploadFilesResponse,
  UserIdentity,
} from "@tangent/shared/contracts.ts";
import { PI_AGENT, sourceFromAuthor } from "@tangent/shared/contracts.ts";
import type { Request, Response } from "express";
import multer from "multer";

import { resolveUserIdentity } from "../../auth/identity.ts";
import {
  ARTIFACTS_DIRNAME,
  SESSIONS_ROOT,
  UPLOADS_DIRNAME,
} from "../../config.ts";
import { applyResourceInput } from "../../conversation/hostResources.ts";
import { orchestratorConversationFor } from "../../conversation/participantRegistry.ts";
import type { ResourceCatalog } from "../../conversation/resourceCatalog.ts";
import {
  countLeaves,
  mountedFolderPaths,
  settleBinding,
} from "../../memory/binding.ts";
import type { BundleKbRegistry } from "../../memory/bundleKbRegistry.ts";
import { removeSessionQmdState } from "../../memory/qmdState.ts";
import {
  installBundle,
  type InstalledBundle,
} from "../../pi/config/bundleLoader.ts";
import type { HostResourcePreamble } from "../../pi/hostResourcePreamble.ts";
import type { MemoryManager } from "../../pi/memory.ts";
import type { PiAgentManager } from "../../pi/piAgentManager.ts";
import type { TriggerEngine } from "../../pi/triggers/triggerEngine.ts";
import type { AgentBundleStore } from "../../store/agentBundleStore.ts";
import { readActivity } from "../../store/chatLog.ts";
import type { RunStore } from "../../store/runStore.ts";
import type { SessionAgent, SessionStore } from "../../store/sessionStore.ts";
import type { SharedFolderStore } from "../../store/sharedFolderStore.ts";
import type {
  AgentUsageTotals,
  RunUsageTotals,
  UsageStore,
} from "../../store/usageStore.ts";
import { injectPageBridge } from "./pageBridge.ts";
import type {
  CreateSessionInput,
  SessionParams,
  UpdateSessionInput,
} from "./schemas.ts";
import {
  isUnsafeId,
  isWithin,
  loadSession,
  sanitizeFilename,
} from "./utils.ts";

/**
 * Streams uploaded chat attachments straight to the session's `uploads/` folder.
 * The destination is derived from the `:id` route param (validated for traversal
 * before multer runs); stored filenames are prefixed with random bytes so two
 * uploads of the same name never collide. The original name is preserved in the
 * returned {@link Attachment} metadata.
 */
export const uploadFiles = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const id = (req.params as { id?: string }).id ?? "";
      if (isUnsafeId(id)) {
        cb(new Error("Invalid session id"), "");
        return;
      }
      const dir = path.join(SESSIONS_ROOT, id, UPLOADS_DIRNAME);
      fs.mkdir(dir, { recursive: true }, (err) => cb(err, dir));
    },
    filename: (_req, file, cb) => {
      const prefix = randomBytes(4).toString("hex");
      cb(null, `${prefix}-${sanitizeFilename(file.originalname)}`);
    },
  }),
  limits: { fileSize: 50 * 1024 * 1024 },
});

/**
 * Serves agent-produced artifacts for a session. The workspace path is
 * deterministic (`SESSIONS_ROOT/<id>`) and artifacts persist on disk, so this
 * keys off the id directly rather than the (volatile, in-memory) session
 * record — letting artifacts stay servable across server restarts.
 *
 * The splat is the path relative to the workspace root (e.g.
 * `artifacts/chart.png` or `uploads/report.csv`), so it resolves against the
 * root and then validates the result stays within the `artifacts/` or
 * `uploads/` subtree. `sendFile` derives the Content-Type from the extension,
 * so images render and HTML pages (plus their relative assets) resolve under
 * the same `/files/` prefix.
 */
export function createArtifactFileHandler() {
  return (
    req: Request<{ id: string; splat: string[] }>,
    res: Response,
  ): void => {
    const id = req.params.id;
    if (isUnsafeId(id)) {
      res.status(400).json({ error: "Invalid session id" });
      return;
    }

    const splat = req.params.splat;
    const rel = Array.isArray(splat) ? splat.join("/") : String(splat ?? "");

    const rootPath = path.join(SESSIONS_ROOT, id);
    const artifactsDir = path.join(rootPath, ARTIFACTS_DIRNAME);
    const uploadsDir = path.join(rootPath, UPLOADS_DIRNAME);
    const target = path.resolve(rootPath, rel);
    if (!isWithin(target, artifactsDir) && !isWithin(target, uploadsDir)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }

    serveArtifact(res, rootPath, rel, target);
  };
}

// The flags the chat's artifact frame grants, so a page opened in its own tab
// is as confined as it is there: an opaque origin without the app's cookies.
const PAGE_SANDBOX =
  "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-forms";
/** Content types a browser runs as a document: HTML, and XML such as SVG. */
const ACTIVE_CONTENT_TYPE = /^(text\/html|[^;]*[/+]xml)\s*(;|$)/i;

/**
 * Sends a validated artifact. HTML gets the page bridge injected so its forms
 * can fire trigger callbacks through the sandboxed frame's parent; everything
 * else streams via `sendFile`, which only applies its dotfile check to the path
 * after `root`. The Content-Type comes from the extension and is never sniffed,
 * and a type the browser would run is served sandboxed.
 */
function serveArtifact(
  res: Response,
  rootPath: string,
  rel: string,
  target: string,
): void {
  res.type(path.extname(rel));
  res.set("X-Content-Type-Options", "nosniff");
  if (ACTIVE_CONTENT_TYPE.test(String(res.get("Content-Type")))) {
    res.set("Content-Security-Policy", PAGE_SANDBOX);
  }

  if (/\.html?$/i.test(rel)) {
    fs.readFile(target, "utf8", (err, html) => {
      if (err) res.status(404).end();
      else res.send(injectPageBridge(html));
    });
    return;
  }

  res.sendFile(rel, { root: rootPath }, (err) => {
    if (err) res.status(404).end();
  });
}

/** Dependencies for provisioning and spawning a new session. */
export interface SessionCreateDeps {
  store: SessionStore;
  pi: PiAgentManager;
  triggerEngine: TriggerEngine;
  agentBundleStore: AgentBundleStore;
  memory: MemoryManager;
  resources: ResourceCatalog;
  sharedFolders: SharedFolderStore;
  hostPreamble: HostResourcePreamble;
  /** Notifies a session's room that its resource catalog changed. */
  emitResourcesUpdated: (sessionId: string) => void;
  /** Bundle knowledge bases, seeded when a session first binds one. */
  bundleKb?: BundleKbRegistry;
}

/**
 * Applies the host-provided seed resources before Prime spawns, so memory seeds
 * write the store the agent reads and host entries are in the spawn preamble
 * from the first turn. Refreshes that preamble and signals the room once.
 */
async function seedResources(
  deps: SessionCreateDeps,
  sessionId: string,
  rootPath: string,
  resources: HostResourceInput[],
  user: UserIdentity | undefined,
): Promise<void> {
  if (resources.length === 0) return;
  for (const input of resources) {
    await applyResourceInput(
      {
        store: deps.store,
        memory: deps.memory,
        catalog: deps.resources,
        sharedFolders: deps.sharedFolders,
      },
      sessionId,
      rootPath,
      input,
      input.kind === "host" ? user?.email : undefined,
    );
  }
  await deps.hostPreamble.refresh(sessionId);
  deps.emitResourcesUpdated(sessionId);
}

/**
 * Settles and stores the session's memory binding. Runs after the seed mounts
 * exist, so a missing store folder makes the session SimpleMD-only for good
 * rather than until some later respawn, and a binding can only reach the
 * folders the session actually mounted.
 */
async function storeSessionMemory(
  deps: SessionCreateDeps,
  sessionId: string,
  rootPath: string,
  requested: MemoryBinding | undefined,
): Promise<MemoryBinding | undefined> {
  const mounts = mountedFolderPaths(
    await deps.resources.listForSession(sessionId),
  );
  const binding = settleBinding(requested, sessionId, rootPath, mounts);
  if (binding) await deps.store.setSessionMemory(sessionId, binding);
  return binding;
}

/**
 * Creates the bundle's knowledge base from its seed memory files the first time
 * a session binds it; later sessions find it already there. A failure leaves
 * the store to be created empty at spawn rather than failing the session.
 */
function seedBundleKb(
  deps: SessionCreateDeps,
  binding: MemoryBinding | undefined,
  installed: InstalledBundle,
): void {
  if (!deps.bundleKb || !binding) return;
  if (countLeaves(binding, "bundle-kb") === 0) return;
  try {
    deps.bundleKb.get(installed.manifest.id).seedIfNew(installed.memorySeeds);
  } catch (err) {
    console.error(
      `[memory] failed to seed bundle store ${installed.manifest.id}:`,
      err,
    );
  }
}

/**
 * Pre-seeds Prime's first message so the bundle's agent "speaks first" (e.g.
 * renders a welcome card). It replays via `chat:history` on join and renders any
 * `tangent-ui:*` card because the bundle id is already attached. No-op when the
 * bundle declares no welcome message.
 */
async function seedWelcomeMessage(
  store: SessionStore,
  sessionId: string,
  primaryConversationId: string,
  welcomeMessage: string | undefined,
): Promise<void> {
  if (!welcomeMessage) return;
  await store.appendMessage({
    id: randomUUID(),
    sessionId,
    conversationId: primaryConversationId,
    seq: await store.nextSeq(sessionId, primaryConversationId),
    author: PI_AGENT,
    mentions: [],
    source: sourceFromAuthor(PI_AGENT),
    content: welcomeMessage,
    createdAt: new Date().toISOString(),
  });
}

/**
 * Tears a session down the way `DELETE /api/sessions/:id` does, for one that
 * failed partway through provisioning. Agents and triggers go first, so a
 * failed delete cannot leave them running, and every step runs whatever the
 * others do. Failed steps are logged beside the error that caused the
 * teardown and never thrown, so the caller still reports that error.
 */
export async function discardSession(
  deps: Pick<SessionCreateDeps, "store" | "pi" | "triggerEngine">,
  sessionId: string,
  cause: unknown,
): Promise<void> {
  const steps = [
    () => deps.pi.dispose(sessionId),
    () => deps.triggerEngine.dispose(sessionId),
    () => removeSessionQmdState(sessionId),
    () => deps.store.deleteSession(sessionId),
  ];
  const results = await Promise.allSettled(steps.map(async (step) => step()));
  const failures = results.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );
  if (failures.length === 0) return;
  console.error(
    `[sessions] teardown of ${sessionId} after "${String((cause as Error)?.message ?? cause)}" left ${failures.length} step(s) failed:`,
    ...failures,
  );
}

/** What {@link installSessionBundle} provisions a created session with. */
export interface InstallSessionInput {
  zipBuffer: Buffer;
  user: UserIdentity | undefined;
  resources: HostResourceInput[];
  env: Record<string, string> | undefined;
  memory: MemoryBinding | undefined;
}

/**
 * Installs the bundle into the session root, records its metadata, applies host
 * seed resources, and spawns Prime with the resolved per-session config. On an
 * invalid bundle the just-created session is removed so a failed upload leaves
 * nothing half-provisioned, and the error is rethrown.
 */
export async function installSessionBundle(
  deps: SessionCreateDeps,
  created: Session,
  input: InstallSessionInput,
): Promise<Session | undefined> {
  const { store, pi, triggerEngine } = deps;
  const { id: sessionId, rootPath } = created;
  const { zipBuffer, user, resources, env } = input;
  try {
    const installed = await installBundle(zipBuffer, rootPath);
    const { manifest, config } = installed;
    const meta: SessionConfigMeta = {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      icon: manifest.icon,
    };
    const withConfig = await store.attachConfig(sessionId, meta);

    const primaryConversationId = await orchestratorConversationFor(
      store,
      sessionId,
    );
    await seedWelcomeMessage(
      store,
      sessionId,
      primaryConversationId,
      config.welcomeMessage,
    );

    await seedResources(deps, sessionId, rootPath, resources, user);
    const binding = await storeSessionMemory(
      deps,
      sessionId,
      rootPath,
      input.memory ?? config.memory,
    );
    seedBundleKb(deps, binding, installed);

    // Armed only once the binding is stored: a firing spawns Prime, which
    // resolves memory exactly once.
    triggerEngine.seed(sessionId, rootPath, manifest.triggers);

    await pi.ensure(sessionId, rootPath, {
      config,
      user,
      homeConversationId: primaryConversationId,
      env,
    });
    return withConfig;
  } catch (err) {
    await discardSession(deps, sessionId, err);
    throw err;
  }
}

async function resolveCreateBundle(
  body: CreateSessionInput,
  agentBundleStore: AgentBundleStore,
): Promise<Buffer | "not-found"> {
  return (await agentBundleStore.readBundle(body.bundleId)) ?? "not-found";
}

/**
 * Handles `POST /api/sessions`. Sessions are created from a saved marketplace
 * agent bundle so every session carries bundle config metadata. Any host seed
 * resources ride along and are applied before Prime spawns.
 */
export async function handleCreateSession(
  deps: SessionCreateDeps,
  req: Request,
  body: CreateSessionInput,
  res: Response,
): Promise<void> {
  // Resolve any bundle before creating the session so a bad id fails without
  // leaving an empty session behind.
  const zipBuffer = await resolveCreateBundle(body, deps.agentBundleStore);
  if (zipBuffer === "not-found") {
    res.status(404).json({ error: "Agent bundle not found" });
    return;
  }

  // Resolve the creator's identity from their bearer token, auth header or
  // Oktasso JWT cookie so every agent spawned for the session knows who
  // it's helping.
  const user = resolveUserIdentity(req.headers) ?? undefined;
  const created = await deps.store.createSession({
    name: body.name,
    user,
    env: body.env,
    tags: body.tags,
  });

  try {
    const session = await installSessionBundle(deps, created, {
      zipBuffer,
      user,
      resources: body.resources ?? [],
      env: body.env,
      memory: body.memory,
    });
    res.status(201).json({ session });
  } catch (err) {
    res.status(400).json({ error: (err as Error).message });
  }
}

/**
 * Maps multer's stored files to {@link Attachment} metadata. `filename` is the
 * (uniquified) on-disk name; `originalname` is what the user picked and is what
 * the UI shows. Paths are workspace-relative so the agent and file API agree.
 */
function toAttachments(files: Express.Multer.File[]): Attachment[] {
  return files.map((file) => ({
    name: file.originalname,
    path: `${UPLOADS_DIRNAME}/${file.filename}`,
    contentType: file.mimetype,
    size: file.size,
  }));
}

/** Handles `POST /api/sessions/:id/files`: records uploaded chat attachments. */
export async function handleUploadFiles(
  store: SessionStore,
  req: Request<SessionParams>,
  res: Response,
): Promise<void> {
  const session = await loadSession(store, res, req.params.id);
  if (!session) return;

  const files = (req.files as Express.Multer.File[] | undefined) ?? [];
  const response: UploadFilesResponse = { files: toAttachments(files) };
  res.status(201).json(response);
}

/** Read-state key: the viewer's email, or `"local"` when no identity resolves. */
function resolveUserKey(req: Request): string {
  return resolveUserIdentity(req.headers)?.email ?? "local";
}

/** Computes the requesting user's {@link SessionActivity} for one session. */
async function activityFor(
  store: SessionStore,
  session: Session,
  lastViewedAt: string | undefined,
): Promise<SessionActivity> {
  const agents = await store.listAgents(session.id);
  const primaryConversationId = agents.find((agent) =>
    agent.capabilities.includes("orchestrator"),
  )?.homeConversationId;
  const { unreadCount, lastActivityAt } = await readActivity(
    session.rootPath,
    lastViewedAt,
    primaryConversationId,
  );
  return {
    unreadCount,
    lastActivityAt,
    hasError: agents.some((agent) => agent.status === "error"),
    activeAgentCount: agents.filter(
      (agent) =>
        !agent.capabilities.includes("orchestrator") &&
        agent.status === "active",
    ).length,
  };
}

/** Handles `GET /api/sessions`, attaching each session's per-viewer activity. */
export async function handleListSessions(
  store: SessionStore,
  req: Request,
  res: Response,
): Promise<void> {
  const [list, viewed] = await Promise.all([
    store.listSessions(),
    store.getLastViewedMap(resolveUserKey(req)),
  ]);
  const sessions = await Promise.all(
    list.map(async (session) => ({
      ...session,
      activity: await activityFor(store, session, viewed.get(session.id)),
    })),
  );
  res.json({ sessions });
}

/** Handles `POST /api/sessions/:id/viewed`: records the viewer's read state. */
export async function handleMarkSessionViewed(
  store: SessionStore,
  req: Request,
  id: string,
  res: Response,
): Promise<void> {
  const session = await loadSession(store, res, id);
  if (!session) return;
  await store.markViewed(id, resolveUserKey(req), new Date().toISOString());
  res.status(204).end();
}

/** Handles `GET /api/sessions/:id`. */
export async function handleGetSession(
  store: SessionStore,
  id: string,
  res: Response,
): Promise<void> {
  const session = await loadSession(store, res, id);
  if (!session) return;
  res.json({ session });
}

/** Dependencies for applying a session update's lifecycle side effects. */
export interface SessionUpdateDeps {
  store: SessionStore;
  pi: PiAgentManager;
  triggerEngine: TriggerEngine;
}

/**
 * Archiving puts a session to sleep: its Pi processes stop, live sub-agents are
 * persisted `detached` so a later wake revives them, and schedules disarm.
 * Unarchiving only re-arms schedules; agents wake on the next message.
 */
async function applyArchiveState(
  deps: SessionUpdateDeps,
  session: Session,
): Promise<void> {
  if (!session.archived) {
    deps.triggerEngine.sync(session.id, session.rootPath);
    return;
  }
  for (const agentId of deps.pi.sleep(session.id)) {
    await deps.store.setAgentStatus(session.id, agentId, "detached");
  }
  deps.triggerEngine.disarm(session.id);
}

/** Builds one agent's row: its roster metadata, or id-only defaults. */
function agentUsage(
  { agentId, totals }: AgentUsageTotals,
  agent: SessionAgent | undefined,
): AgentUsage {
  if (!agent) {
    return {
      agentId,
      name: agentId,
      role: "subagent",
      status: "completed",
      totals,
    };
  }
  return {
    agentId,
    name: agent.name,
    role: agent.role,
    purpose: agent.purpose,
    status: agent.status,
    totals,
  };
}

/** Enriches a store's per-agent totals with each agent's roster metadata. */
function enrichAgents(
  byAgent: AgentUsageTotals[],
  agents: SessionAgent[],
): AgentUsage[] {
  const roster = new Map(agents.map((agent) => [agent.id, agent]));
  return byAgent.map((row) => agentUsage(row, roster.get(row.agentId)));
}

/** Builds one run's row: its ingress/status, or defaults for an unknown run. */
function runUsage(
  { runId, totals }: RunUsageTotals,
  run: Run | undefined,
): RunUsage {
  if (!run) {
    return {
      runId,
      participantId: "",
      ingress: "reaction",
      status: "completed",
      totals,
    };
  }
  return {
    runId,
    participantId: run.participantId,
    ingress: run.ingress,
    status: run.status,
    totals,
  };
}

/** Enriches a store's per-run totals with each run's ingress and status. */
function enrichRuns(byRun: RunUsageTotals[], runs: Run[]): RunUsage[] {
  const index = new Map(runs.map((run) => [run.id, run]));
  return byRun.map((row) => runUsage(row, index.get(row.runId)));
}

/**
 * Handles `GET /api/sessions/:id/usage`: the session's token/cost total plus
 * the per-agent and per-run (task) breakdowns. The store rolls up the raw ids;
 * this enriches them with roster and run metadata the store does not hold.
 */
export async function handleGetSessionUsage(
  store: SessionStore,
  usageStore: UsageStore,
  runStore: RunStore,
  id: string,
  res: Response,
): Promise<void> {
  const session = await loadSession(store, res, id);
  if (!session) return;

  const [summary, agents, runs] = await Promise.all([
    usageStore.summarize(id),
    store.listAgents(id),
    runStore.listRuns(id),
  ]);

  const usage: SessionUsage = {
    sessionId: id,
    total: summary.total,
    byAgent: enrichAgents(summary.byAgent, agents),
    byRun: enrichRuns(summary.byRun, runs),
  };
  res.json({ usage });
}

/** Handles `PATCH /api/sessions/:id`. */
export async function handleUpdateSession(
  deps: SessionUpdateDeps,
  id: string,
  body: UpdateSessionInput,
  res: Response,
): Promise<void> {
  const session = await deps.store.updateSession(id, {
    name: body.name,
    archived: body.archived,
    accessPolicy: body.accessPolicy,
    tags: body.tags,
  });
  if (!session) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  if (body.archived !== undefined) await applyArchiveState(deps, session);
  res.json({ session });
}

/** Handles `DELETE /api/sessions/:id`. */
export async function handleDeleteSession(
  store: SessionStore,
  pi: PiAgentManager,
  triggerEngine: TriggerEngine,
  id: string,
  res: Response,
): Promise<void> {
  const deleted = await store.deleteSession(id);
  if (!deleted) {
    res.status(404).json({ error: "Session not found" });
    return;
  }
  pi.dispose(id);
  triggerEngine.dispose(id);
  removeSessionQmdState(id);
  res.status(204).end();
}
