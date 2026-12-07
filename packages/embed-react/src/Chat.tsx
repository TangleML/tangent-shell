import type { CSSProperties } from "react";
import { useEffect, useRef, useState } from "react";

import { useTangentContext } from "./context";
import type {
  ChatMessageLinkProps,
  EmbedAgent,
  EmbedCommand,
  EmbedReference,
  HostSlotRecordLike,
  TangentChatElementLike,
} from "./types";

export interface ChatProps extends ChatMessageLinkProps {
  /** The session to render. Obtain a new one from `useTangent().newSession`. */
  sessionId: string;
  /** Render this agent's thread instead of Prime. */
  agentId?: string;
  /** A prompt to send once the session has joined (e.g. for a fresh session). */
  initialPrompt?: string;
  /**
   * Focuses the composer as soon as it accepts input, so the user can type
   * straight away. Fires once per mounted session — it never steals focus back
   * afterwards.
   */
  autoFocus?: boolean;
  /** The host opens the resource however it wants (tab, drawer, ...). */
  onOpenArtifact?: (url: string, title: string) => void;
  /** Fired when the user submits a prompt, so the host can react. */
  onSendPrompt?: (content: string, authorId?: string) => void;
  /** Fired on a runtime error surfaced by the chat. */
  onError?: (message: string) => void;
  /**
   * A sub-agent was chosen from Prime's agents pill; the host decides what
   * opening it means, typically placing a `<Chat agentId={agent.id}>`.
   */
  onOpenAgent?: (agent: EmbedAgent) => void;
  /** A finished sub-agent was dismissed from Prime's agents pill. */
  onRemoveAgent?: (id: string) => void;
  /**
   * The session's resources may have changed: a pin, a host entry, memory, or
   * the files an agent wrote during a run. Refetch what was built from them.
   * Only Prime's chat fires it, not a sub-agent's.
   */
  onResourcesChange?: () => void;
  /**
   * What the composer's `#` picker can reference, alongside the session's own
   * files. Each pick is sent as `[label](href)`.
   */
  references?: EmbedReference[];
  /**
   * The slash commands Prime's composer offers. Running one posts its result
   * in the chat without starting the agent.
   */
  commands?: EmbedCommand[];
  /** Disambiguates the provider when a page mounts more than one. */
  instance?: string;
  className?: string;
  style?: CSSProperties;
}

/**
 * Renders the embedded chat (message list + composer) as `<tangent-chat>`.
 * Rich values are assigned as element properties; `on*` callbacks bind to the
 * element's `CustomEvent`s.
 */
export function Chat({
  sessionId,
  agentId,
  getMessageLink,
  targetAgentId,
  targetMessageId,
  initialPrompt,
  autoFocus,
  onOpenArtifact,
  onSendPrompt,
  onError,
  onOpenAgent,
  onRemoveAgent,
  onResourcesChange,
  references,
  commands,
  instance,
  className,
  style,
}: ChatProps) {
  const ref = useRef<TangentChatElementLike>(null);
  const { uiComponents, anchorProtocols } = useTangentContext();
  const [slots, setSlots] = useState<HostSlotRecordLike[]>([]);

  // Assigned before `sessionId` so the composer already knows to take focus by
  // the time the session renders.
  useEffect(() => {
    const element = ref.current;
    if (element) element.autoFocus = autoFocus ?? false;
  }, [autoFocus]);

  useEffect(() => {
    const element = ref.current;
    if (element) element.sessionId = sessionId;
  }, [sessionId]);

  useEffect(() => {
    const element = ref.current;
    const getHostSlots = element?.getHostSlots;
    const subscribeHostSlots = element?.subscribeHostSlots;
    if (!element || !getHostSlots || !subscribeHostSlots) return;
    // Call through the element so `this` binds to the custom element instance;
    // extracting the method to a bare variable would drop `this` and throw.
    const sync = () => setSlots(getHostSlots.call(element));
    sync();
    return subscribeHostSlots.call(element, sync);
  }, []);

  useEffect(() => {
    const element = ref.current;
    if (element) element.agentId = agentId ?? "";
  }, [agentId]);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.getMessageLink = getMessageLink;
    element.targetAgentId = targetAgentId;
    element.targetMessageId = targetMessageId;
  }, [getMessageLink, targetAgentId, targetMessageId]);

  useEffect(() => {
    const element = ref.current;
    if (element) element.references = references ?? [];
  }, [references]);

  useEffect(() => {
    const element = ref.current;
    if (element) element.commands = commands ?? [];
  }, [commands]);

  useEffect(() => {
    const element = ref.current;
    if (element && initialPrompt != null) element.initialPrompt = initialPrompt;
  }, [initialPrompt]);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const handleArtifact = (event: Event) => {
      const detail = (event as CustomEvent<{ url: string; title: string }>)
        .detail;
      onOpenArtifact?.(detail.url, detail.title);
    };
    const handleSend = (event: Event) => {
      const { content, authorId } = (
        event as CustomEvent<{ content: string; authorId?: string }>
      ).detail;
      onSendPrompt?.(content, authorId);
    };
    const handleError = (event: Event) => {
      onError?.((event as CustomEvent<{ message: string }>).detail.message);
    };
    const handleOpenAgent = (event: Event) => {
      onOpenAgent?.((event as CustomEvent<EmbedAgent>).detail);
    };
    const handleRemoveAgent = (event: Event) => {
      onRemoveAgent?.((event as CustomEvent<{ id: string }>).detail.id);
    };
    const handleResourcesChange = () => onResourcesChange?.();
    element.addEventListener("open-artifact", handleArtifact);
    element.addEventListener("send-prompt", handleSend);
    element.addEventListener("error", handleError);
    element.addEventListener("open-agent", handleOpenAgent);
    element.addEventListener("remove-agent", handleRemoveAgent);
    element.addEventListener("resources-change", handleResourcesChange);
    return () => {
      element.removeEventListener("open-artifact", handleArtifact);
      element.removeEventListener("send-prompt", handleSend);
      element.removeEventListener("error", handleError);
      element.removeEventListener("open-agent", handleOpenAgent);
      element.removeEventListener("remove-agent", handleRemoveAgent);
      element.removeEventListener("resources-change", handleResourcesChange);
    };
  }, [
    onOpenArtifact,
    onSendPrompt,
    onError,
    onOpenAgent,
    onRemoveAgent,
    onResourcesChange,
  ]);

  return (
    <tangent-chat
      ref={ref}
      instance={instance}
      className={className}
      style={{ height: "100%", ...style }}
    >
      {slots.map((slot) => {
        if (slot.surface === "ui") {
          const Component = uiComponents[slot.key];
          if (!Component) return null;
          return (
            <span key={slot.id} slot={slot.id} style={{ display: "contents" }}>
              <Component {...slot.props} />
            </span>
          );
        }
        const Component = anchorProtocols[slot.key];
        if (!Component) return null;
        return (
          <span key={slot.id} slot={slot.id} style={{ display: "contents" }}>
            <Component {...slot.props} />
          </span>
        );
      })}
    </tangent-chat>
  );
}
