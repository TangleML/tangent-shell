import {
  type ChatMessage,
  DEFAULT_USER,
  type Session,
  type SessionMention,
} from "@tangent/shared/contracts.ts";
import type { Request, Router } from "express";
import { z } from "zod";

import { requestEmail } from "../../auth/permissions.ts";
import type { ParticipantService } from "../../conversation/participantService.ts";
import { getValidated, validate } from "../../middleware/validate.ts";
import { authorizedConversations } from "../../sockets/chat.ts";
import type { SessionAgent, SessionStore } from "../../store/sessionStore.ts";
import { type SessionParams, sessionParamsSchema } from "./schemas.ts";
import { loadSession } from "./utils.ts";

type MentionParticipants = Pick<ParticipantService, "get" | "membershipsOf">;

// This namespace keeps each acknowledgement independent of visits to the session.
function mentionViewPrefix(email: string): string {
  return `mention/${encodeURIComponent(email)}/`;
}

function namedViewer(req: Request): string | undefined {
  const viewer = requestEmail(req);
  return viewer === DEFAULT_USER.email ? undefined : viewer;
}

function mentionsFor(viewer: string) {
  return (message: ChatMessage) =>
    message.mentions.includes(viewer) && message.author.id !== viewer;
}

function asMention(
  session: Session,
  agent: SessionAgent,
  message: ChatMessage,
): SessionMention {
  return {
    sessionId: session.id,
    sessionName: session.name,
    agentId: agent.capabilities.includes("orchestrator") ? undefined : agent.id,
    messageId: message.id,
    authorName: message.author.name,
    excerpt: message.content.slice(0, 140),
    createdAt: message.createdAt,
  };
}

/** Read only the same threads the recipient can open in chat. */
async function mentionsInSession(
  store: SessionStore,
  participants: MentionParticipants,
  session: Session,
  viewer: string,
): Promise<SessionMention[]> {
  const recipient = await participants.get(session.id, viewer);
  if (recipient?.kind !== "human" || recipient.revokedAt) return [];
  const [agents, memberships] = await Promise.all([
    store.listAgents(session.id),
    participants.membershipsOf(session.id, viewer),
  ]);
  const visible = authorizedConversations(
    { kind: "human", id: viewer, name: viewer },
    session,
    agents,
    memberships,
  );
  const readable = agents.filter(
    (agent) => !agent.dismissedAt && visible.has(agent.homeConversationId),
  );
  const perThread = await Promise.all(
    readable.map(async (agent) => {
      const messages = await store.getConversationMessages(
        session.id,
        agent.homeConversationId,
      );
      return messages
        .filter(mentionsFor(viewer))
        .map((message) => asMention(session, agent, message));
    }),
  );
  return perThread.flat();
}

async function projectMentions(
  store: SessionStore,
  participants: MentionParticipants,
  current: Session,
  viewer: string,
) {
  const project = current.tags.find(
    (tag) => tag.startsWith("projectId:") && tag.length > "projectId:".length,
  );
  const sessions = project
    ? (await store.listSessions()).filter((session) =>
        session.tags.includes(project),
      )
    : [current];

  const mentions = (
    await Promise.all(
      sessions.map(async (session) => {
        const entries = await mentionsInSession(
          store,
          participants,
          session,
          viewer,
        );
        if (entries.length === 0) return [];
        const prefix = mentionViewPrefix(viewer);
        const read = await store.getSessionViewKeys(session.id, prefix);
        return entries.filter((entry) => !read.has(prefix + entry.messageId));
      }),
    )
  ).flat();
  return mentions.sort(
    (a, b) =>
      b.createdAt.localeCompare(a.createdAt) ||
      b.messageId.localeCompare(a.messageId),
  );
}

/** Use the same conversation access decision on the current chat before expanding its project. */
async function canReadSession(
  store: SessionStore,
  participants: MentionParticipants,
  current: Session,
  viewer: string,
) {
  const [agents, memberships] = await Promise.all([
    store.listAgents(current.id),
    participants.membershipsOf(current.id, viewer),
  ]);
  return (
    authorizedConversations(
      { kind: "human", id: viewer, name: viewer },
      current,
      agents,
      memberships,
    ).size > 0
  );
}

const readMentionsSchema = z.object({
  messageIds: z.array(z.string().min(1)).min(1),
});

/** The signed-in person's mentions in the current project, including time spent away. */
export function registerMentionRoutes(
  router: Router,
  store: SessionStore,
  participants: MentionParticipants,
): void {
  router.get(
    "/:id/mentions",
    validate({ params: sessionParamsSchema }),
    async (req, res) => {
      const { id } = getValidated<unknown, SessionParams>(req).params;
      const current = await loadSession(store, res, id);
      if (!current) return;
      const viewer = namedViewer(req);
      const mentions =
        viewer && (await canReadSession(store, participants, current, viewer))
          ? await projectMentions(store, participants, current, viewer)
          : [];
      res.json({ mentions });
    },
  );

  // Acknowledge only the displayed messages, even when two share a timestamp.
  router.post(
    "/:id/mentions/viewed",
    validate({ params: sessionParamsSchema, body: readMentionsSchema }),
    async (req, res) => {
      const {
        params: { id },
        body: { messageIds },
      } = getValidated<z.infer<typeof readMentionsSchema>, SessionParams>(req);
      const session = await loadSession(store, res, id);
      if (!session) return;
      const viewer = namedViewer(req);
      const messages = viewer
        ? await mentionsInSession(store, participants, session, viewer)
        : [];
      const available = new Set(messages.map((message) => message.messageId));
      if (!viewer || !messageIds.every((id) => available.has(id))) {
        res.status(404).json({ error: "Mention not found" });
        return;
      }
      const at = new Date().toISOString();
      const prefix = mentionViewPrefix(viewer);
      await Promise.all(
        [...new Set(messageIds)].map((messageId) =>
          store.markViewed(id, prefix + messageId, at),
        ),
      );
      res.status(204).end();
    },
  );
}
