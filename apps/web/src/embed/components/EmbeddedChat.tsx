import {
  type ParticipantWithMemberships,
  PI_AGENT,
} from "@tangent/shared/contracts";
import { Box } from "@tangent/ui-primitives/box";
import { BlockStack } from "@tangent/ui-primitives/layout";
import { type ReactNode, useEffect, useEffectEvent, useRef } from "react";

import { AgentModelPicker } from "@/features/chat/components/composer/AgentModelPicker";
import { BundlePanelLauncher } from "@/features/chat/components/composer/BundlePanelLauncher";
import { ChatInput } from "@/features/chat/components/composer/ChatInput";
import { ComposerFooter } from "@/features/chat/components/composer/ComposerFooter";
import { FilesIndicator } from "@/features/chat/components/composer/FilesIndicator";
import { MentionsPill } from "@/features/chat/components/composer/MentionsPill";
import { SessionAgentsPill } from "@/features/chat/components/composer/SessionAgentsPill";
import {
  ChatMessageList,
  type MessageLinkProps,
} from "@/features/chat/components/message/ChatMessageList";
import { ConversationQuoting } from "@/features/chat/components/quote/ConversationQuoting";
import { SubagentTabView } from "@/features/chat/components/tabs/SubagentTabView";
import { useSessionChat } from "@/features/chat/hooks/useSessionChat";
import { useSessionParticipants } from "@/features/chat/hooks/useSessionParticipants";
import { type Agent, buildSubagents } from "@/features/chat/model/agents";
import { buildAssets } from "@/features/chat/model/assets";
import { buildMentionCandidates } from "@/features/chat/model/mentions";
import {
  artifactReferences,
  type ChatReference,
} from "@/features/chat/model/references";
import { useSession } from "@/features/sessions/hooks/useSession";
import { HostOwnedSurface } from "@/shared/lib/HostOwnedSurface";
import { useHostExtensions } from "@/shared/lib/hostSlots";
import { EmptyState } from "@/shared/ui/patterns/empty-state";

import type {
  EmbedAgentPayload,
  EmbedCommandPayload,
  EmbedReferencePayload,
  TangentRuntime,
} from "../types";

interface EmbeddedChatProps extends MessageLinkProps {
  sessionId: string;
  runtime: TangentRuntime;
  /** When set, render that agent's thread instead of Prime. */
  agentId?: string;
  /** Prime resolves the linked sub-agent against its session roster for the host. */
  targetAgentId?: string;
  /** Focuses the composer as soon as it is usable, so the user can just type. */
  autoFocus?: boolean;
  /** The host opens the resource however it wants (a tab, a drawer, ...). */
  onOpenArtifact?: (url: string, title: string) => void;
  /** Fired when the user submits a prompt, so the host can react. */
  onSendPrompt?: (content: string, authorId: string) => void;
  /** The host opens the sub-agent's thread, e.g. as a `<Chat agentId>` tab. */
  onOpenAgent?: (agent: EmbedAgentPayload) => void;
  /** A finished sub-agent was dismissed, so the host can close its tab. */
  onRemoveAgent?: (id: string) => void;
  /** The session's files, pins or host entries may have changed. */
  onResourcesChange?: () => void;
  /** The host's pipelines, documents and runs the composer's `#` can reference. */
  references?: EmbedReferencePayload[];
  /** The host's slash commands, offered by Prime's composer. */
  commands?: EmbedCommandPayload[];
}

/**
 * A host component registered under this name sits beside the agents and files
 * pills, so a host can surface its own session state there (e.g. runs).
 */
const COMPOSER_PILL = "composer-pill";

function isPrimeAgent(agentId: string | undefined): boolean {
  return !agentId || agentId === PI_AGENT.id;
}

/**
 * The embedded chat surface: Prime's (or a chosen sub-agent's) message list
 * plus the composer. No dock windows, tab strip, or session card — the host
 * owns all chrome and placement.
 */
export function EmbeddedChat({
  sessionId,
  runtime,
  agentId,
  targetAgentId,
  targetMessageId,
  getMessageLink,
  autoFocus,
  onOpenArtifact,
  onSendPrompt,
  onOpenAgent,
  onRemoveAgent,
  onResourcesChange,
  references: hostReferences = [],
  commands,
}: EmbeddedChatProps) {
  const chat = useSessionChat(sessionId);
  const { data: session } = useSession(sessionId);
  const { data: participants = [] } = useSessionParticipants(sessionId);
  const bundleId = session?.config?.id;
  const {
    historyLoaded,
    primaryConversationId,
    rosterReady,
    resourcesVersion,
  } = chat;
  // The element is reused when the host shows another session, whose count
  // starts elsewhere, so a change is one seen within the same session.
  const targetingPrime = isPrimeAgent(agentId);
  const seenResources = useRef({ sessionId, version: resourcesVersion });
  const announceResourcesChange = useEffectEvent(() => onResourcesChange?.());

  const openAgent = (agent: Agent) =>
    onOpenAgent?.({
      ...agent,
      conversationId: chat.conversationForAgent(agent.id),
    });
  const linkedAgent =
    targetingPrime && rosterReady && targetAgentId
      ? buildSubagents(chat.subagents).find(
          (agent) => agent.id === targetAgentId,
        )
      : undefined;
  const linkedAgentId = linkedAgent?.id;
  const openLinkedAgent = useEffectEvent(() => {
    if (linkedAgent) openAgent(linkedAgent);
  });
  useEffect(() => {
    openLinkedAgent();
  }, [sessionId, linkedAgentId]);

  useEffect(() => {
    const seen = seenResources.current;
    seenResources.current = { sessionId, version: resourcesVersion };
    if (seen.sessionId !== sessionId || seen.version === resourcesVersion) {
      return;
    }
    // Every chat of a session sees the change; only Prime's tells the host.
    if (targetingPrime) announceResourcesChange();
  }, [sessionId, resourcesVersion, targetingPrime]);
  const references: ChatReference[] = [
    ...hostReferences,
    ...artifactReferences(chat.artifacts),
  ];

  useEffect(() => {
    if (!targetingPrime) return;
    if (!rosterReady) return;
    const pending = runtime.takePendingPrompt(sessionId);
    if (!pending) return;
    if (pending.model || pending.thinkingDepth) {
      chat.setAgentModel(PI_AGENT.id, {
        model: pending.model,
        thinkingDepth: pending.thinkingDepth,
      });
    }
    if (pending.prompt || pending.attachments?.length) {
      chat.send(pending.prompt ?? "", {
        conversationId: primaryConversationId,
        delivery: pending.delivery,
        attachments: pending.attachments,
      });
    }
    // chat callbacks are recreated each render; keying on the roster gate is intended.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rosterReady, sessionId, targetingPrime]);

  const togglePinArtifact = (path: string, title: string) => {
    if (chat.pinnedPaths.has(path)) {
      chat.unpinArtifact(path);
    } else {
      chat.pinArtifact(path, title);
    }
  };

  const removeAgent = (id: string) => {
    chat.dismissSubagent(id);
    onRemoveAgent?.(id);
  };

  const { uiNames } = useHostExtensions();
  const assets = buildAssets({
    sessionId,
    artifacts: chat.artifacts,
    triggers: chat.triggers,
  });

  const renderPills = (selectedId?: string) => (
    <>
      {getMessageLink && (
        <MentionsPill
          sessionId={sessionId}
          viewer={chat.currentAuthorId}
          getMessageLink={getMessageLink}
        />
      )}
      <SessionAgentsPill
        sessionId={sessionId}
        selectedId={selectedId}
        onOpenAgent={openAgent}
        onRemoved={(agent) => onRemoveAgent?.(agent.id)}
      />
      <FilesIndicator
        sessionId={sessionId}
        assets={assets}
        onOpen={(asset) => {
          if (asset.kind !== "trigger")
            onOpenArtifact?.(asset.url, asset.title);
        }}
        onUnpin={chat.unpinArtifact}
      />
      {uiNames.has(COMPOSER_PILL) && (
        <HostOwnedSurface
          id={`ui:composer:${selectedId ?? PI_AGENT.id}`}
          surface="ui"
          slotKey={COMPOSER_PILL}
          props={{
            name: COMPOSER_PILL,
            kind: "composer",
            props: { sessionId, agentId: selectedId ?? PI_AGENT.id },
          }}
        />
      )}
    </>
  );

  if (!targetingPrime && agentId) {
    return (
      <SubagentChat
        sessionId={sessionId}
        agentId={agentId}
        targetMessageId={targetMessageId}
        getMessageLink={getMessageLink}
        bundleId={bundleId}
        chat={chat}
        rosterReady={rosterReady}
        participants={participants}
        autoFocus={autoFocus}
        onOpenArtifact={onOpenArtifact}
        onSendPrompt={onSendPrompt}
        onTogglePinArtifact={togglePinArtifact}
        onRemove={() => removeAgent(agentId)}
        pills={renderPills(agentId)}
        references={references}
      />
    );
  }

  const primeModel = chat.getAgentModel(PI_AGENT.id);

  // Who Prime's composer can @mention: the sub-agent roster and invited humans.
  const mentionCandidates = buildMentionCandidates(
    chat.subagents,
    participants,
  );

  return (
    <ConversationQuoting>
      <BlockStack fill grow align="stretch" inlineAlign="start">
        <ChatMessageList
          key={sessionId}
          sessionId={sessionId}
          targetMessageId={targetMessageId}
          getMessageLink={getMessageLink}
          messages={chat.messagesFor(primaryConversationId)}
          currentAuthorId={chat.currentAuthorId}
          primaryConversationId={primaryConversationId}
          activity={chat.primeActivity}
          activityAuthorName={PI_AGENT.name}
          activityAuthorRole="prime"
          historyLoaded={historyLoaded}
          bundleId={bundleId}
          onSendPrompt={chat.send}
          onOpenArtifact={onOpenArtifact}
          pinnedPaths={chat.pinnedPaths}
          onTogglePinArtifact={togglePinArtifact}
          isMessageStreaming={chat.isMessageStreaming}
        />
        <ComposerFooter
          pills={renderPills()}
          modelPicker={
            <AgentModelPicker
              model={primeModel?.model}
              thinkingDepth={primeModel?.thinkingDepth}
              onChange={(selection) =>
                chat.setAgentModel(PI_AGENT.id, selection)
              }
              disabled={!chat.connected || !rosterReady}
            />
          }
        />
        {bundleId ? (
          <BundlePanelLauncher
            bundleId={bundleId}
            onSendPrompt={(text) =>
              chat.send(text, { conversationId: primaryConversationId })
            }
          />
        ) : null}
        <ChatInput
          key={`${sessionId}:${PI_AGENT.id}`}
          sessionId={sessionId}
          agentId={PI_AGENT.id}
          disabled={!chat.connected || !rosterReady}
          agentBusy={chat.agentBusy}
          autoFocus={autoFocus}
          mentionCandidates={mentionCandidates}
          references={references}
          commands={commands}
          onRunCommand={(command, args) =>
            chat.runCommand(command, args, primaryConversationId)
          }
          onAbort={() => chat.abort(primaryConversationId)}
          onSubmit={(content, { delivery, attachments }) => {
            chat.send(content, {
              conversationId: primaryConversationId,
              delivery,
              attachments,
            });
            onSendPrompt?.(content, chat.currentAuthorId);
          }}
        />
      </BlockStack>
    </ConversationQuoting>
  );
}

interface SubagentChatProps extends MessageLinkProps {
  sessionId: string;
  agentId: string;
  bundleId?: string;
  chat: ReturnType<typeof useSessionChat>;
  rosterReady: boolean;
  participants: ParticipantWithMemberships[];
  autoFocus?: boolean;
  onOpenArtifact?: (url: string, title: string) => void;
  onSendPrompt?: (content: string, authorId: string) => void;
  onTogglePinArtifact: (path: string, title: string) => void;
  onRemove: () => void;
  pills: ReactNode;
  references: ChatReference[];
}

function SubagentChat({
  sessionId,
  agentId,
  targetMessageId,
  getMessageLink,
  bundleId,
  chat,
  rosterReady,
  participants,
  autoFocus,
  onOpenArtifact,
  onSendPrompt,
  onTogglePinArtifact,
  onRemove,
  pills,
  references,
}: SubagentChatProps) {
  if (!rosterReady) {
    return <BlockStack fill grow align="stretch" />;
  }

  const subagent = chat.subagents.find((s) => s.id === agentId);
  if (!subagent) {
    return (
      <Box padding="base">
        <EmptyState
          size="sm"
          title="Agent unavailable"
          description="This agent is no longer in the session."
        />
      </Box>
    );
  }

  const conversationId = chat.conversationForAgent(agentId);
  const model = chat.getAgentModel(agentId);
  const mentionCandidates = buildMentionCandidates(
    chat.subagents,
    participants,
  );

  return (
    <SubagentTabView
      sessionId={sessionId}
      agentId={agentId}
      targetMessageId={targetMessageId}
      getMessageLink={getMessageLink}
      primaryConversationId={chat.primaryConversationId}
      name={subagent.name}
      messages={chat.messagesFor(conversationId)}
      currentAuthorId={chat.currentAuthorId}
      bundleId={bundleId}
      historyLoaded={chat.historyLoaded}
      activity={chat.getActivity(conversationId)}
      status={subagent.status}
      busy={chat.isConversationBusy(conversationId)}
      disabled={!chat.connected}
      isMessageStreaming={chat.isMessageStreaming}
      onAbort={() => chat.abort(conversationId)}
      onRemove={onRemove}
      onSubmit={(content, { delivery, attachments }) => {
        chat.send(content, { conversationId, delivery, attachments });
        onSendPrompt?.(content, chat.currentAuthorId);
      }}
      model={model?.model}
      thinkingDepth={model?.thinkingDepth}
      onSetModel={(selection) => chat.setAgentModel(agentId, selection)}
      onOpenArtifact={onOpenArtifact}
      pinnedPaths={chat.pinnedPaths}
      onTogglePinArtifact={onTogglePinArtifact}
      mentionCandidates={mentionCandidates}
      references={references}
      autoFocus={autoFocus}
      pills={pills}
    />
  );
}
