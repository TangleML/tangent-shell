import { DEFAULT_USER } from "@tangent/shared/contracts";
import { BlockStack } from "@tangent/ui-primitives/layout";
import { Text } from "@tangent/ui-primitives/typography";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import type { MessageLinkProps } from "@/features/chat/components/message/ChatMessageList";
import {
  getSessionMentions,
  markMentionsViewed,
} from "@/features/sessions/api/sessionsApi";
import { SessionQueryKeys } from "@/features/sessions/model/sessionQueryKeys";
import { plural } from "@/shared/lib/utils";
import { ListItem } from "@/shared/ui/patterns/list-item";

import { ComposerPill } from "./ComposerPill";

interface MentionsPillProps {
  sessionId: string;
  viewer: string;
  getMessageLink: NonNullable<MessageLinkProps["getMessageLink"]>;
}

/** Mentions from any chat in this project, kept until the recipient clears them. */
export function MentionsPill({
  sessionId,
  viewer,
  getMessageLink,
}: MentionsPillProps) {
  const client = useQueryClient();
  const queryKey = SessionQueryKeys.Mentions(sessionId, viewer);
  const { data: mentions = [] } = useQuery({
    queryKey,
    queryFn: () => getSessionMentions(sessionId),
    enabled: viewer !== DEFAULT_USER.email,
    staleTime: 0,
    refetchOnWindowFocus: true,
  });
  const clear = useMutation({
    mutationFn: async () => {
      const bySession = new Map<string, string[]>();
      for (const mention of mentions) {
        const ids = bySession.get(mention.sessionId) ?? [];
        ids.push(mention.messageId);
        bySession.set(mention.sessionId, ids);
      }
      await Promise.all(
        [...bySession].map(([id, messageIds]) =>
          markMentionsViewed(id, messageIds),
        ),
      );
    },
    onSettled: () => client.invalidateQueries({ queryKey }),
  });
  if (mentions.length === 0) return null;
  return (
    <ComposerPill
      icon="AtSign"
      label={plural(mentions.length, "mention")}
      heading="Mentions for you"
      clearLabel="Mark all read"
      onClear={clear.isPending ? undefined : () => clear.mutate()}
    >
      {() => (
        <BlockStack gap="1" align="stretch">
          {clear.isError && (
            <Text size="xs" tone="critical">
              Could not mark all mentions as read. Try again.
            </Text>
          )}
          <BlockStack as="ul" gap="1">
            {mentions.map((mention) => {
              const href = getMessageLink(mention.messageId, {
                sessionId: mention.sessionId,
                agentId: mention.agentId,
              });
              return (
                <ListItem
                  key={`${mention.sessionId}:${mention.messageId}`}
                  icon="AtSign"
                  title={`${mention.authorName} in ${mention.sessionName}`}
                  subtitle={mention.excerpt}
                  flair={
                    href
                      ? {
                          kind: "icon",
                          icon: "ExternalLink",
                          label: "Opens in a new tab",
                        }
                      : undefined
                  }
                  onOpen={
                    href
                      ? () => window.open(href, "_blank", "noopener,noreferrer")
                      : undefined
                  }
                />
              );
            })}
          </BlockStack>
        </BlockStack>
      )}
    </ComposerPill>
  );
}
