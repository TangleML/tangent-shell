import type { ChatAuthor, Session } from "@tangent/shared/contracts.ts";

import type { Membership } from "../store/membershipStore.ts";
import type { SessionAgent } from "../store/sessionStore.ts";

/**
 * The Conversations a person may read in chat and in notifications. An open
 * session is readable by any human. In a restricted session the owner can
 * read every Conversation and an invited human can read their memberships.
 */
export function authorizedConversations(
  author: Pick<ChatAuthor, "kind" | "id">,
  session: Session,
  agents: SessionAgent[],
  memberships: Membership[],
): Set<string> {
  const conversationIds = new Set(
    agents.map((agent) => agent.homeConversationId),
  );
  if (session.accessPolicy === "open" || isSessionOwner(author, session))
    return conversationIds;

  const held = new Set<string>();
  for (const membership of memberships)
    if (conversationIds.has(membership.conversationId))
      held.add(membership.conversationId);
  return held;
}

/**
 * Whether this socket's author owns the session. The owner is the creator
 * (`session.user`); with auth disabled no creator is resolved, so any human is
 * treated as the owner — matching the single-user local default.
 */
function isSessionOwner(
  author: Pick<ChatAuthor, "kind" | "id">,
  session: Session,
): boolean {
  if (author.kind !== "human") return false;
  return session.user ? author.id === session.user.email : true;
}
