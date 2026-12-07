/**
 * Query keys for React Query, following the SecretsQueryKeys factory pattern.
 */
export const SessionQueryKeys = {
  All: () => ["sessions"] as const,
  Id: (id: string) => ["sessions", id] as const,
  Mentions: (id: string, viewer?: string) =>
    viewer
      ? (["sessions", id, "mentions", viewer] as const)
      : (["sessions", id, "mentions"] as const),
  Resources: (
    id: string,
    scope?: { conversationId?: string; participantId?: string },
  ) =>
    scope?.conversationId && scope.participantId
      ? ([
          "sessions",
          id,
          "resources",
          scope.conversationId,
          scope.participantId,
        ] as const)
      : (["sessions", id, "resources"] as const),
  Participants: (id: string) => ["sessions", id, "participants"] as const,
  Environments: (id: string) => ["sessions", id, "environments"] as const,
  Workflow: (
    id: string,
    scope?: { conversationId?: string; participantId?: string },
  ) =>
    scope?.conversationId
      ? scope.participantId
        ? ([
            "sessions",
            id,
            "workflow",
            scope.conversationId,
            scope.participantId,
          ] as const)
        : (["sessions", id, "workflow", scope.conversationId] as const)
      : (["sessions", id, "workflow"] as const),
} as const;
