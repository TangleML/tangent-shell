import type { ComponentType, DetailedHTMLProps, HTMLAttributes } from "react";

type TangentElementProps = DetailedHTMLProps<
  HTMLAttributes<HTMLElement> & { instance?: string },
  HTMLElement
>;

declare module "react" {
  // eslint-disable-next-line @typescript-eslint/no-namespace -- JSX.IntrinsicElements can only be augmented via namespace
  namespace JSX {
    interface IntrinsicElements {
      "tangent-provider": TangentElementProps;
      "tangent-chat": TangentElementProps;
      "tangent-session-list": TangentElementProps;
      "tangent-artifact-viewer": TangentElementProps;
      "tangent-bundled-ui": TangentElementProps;
      "tangent-agent-list": TangentElementProps;
      "tangent-asset-list": TangentElementProps;
      "tangent-resource-list": TangentElementProps;
      "tangent-participant-list": TangentElementProps;
    }
  }
}

export type ColorScheme = "light" | "dark" | "system";

/**
 * Props a host-owned UI component receives when it replaces a bundle's
 * sandboxed component. Registered by `name` in {@link TangentProviderProps.uiComponents};
 * a matching `tangent-ui:<name>` message block, composer panel, or {@link
 * BundledUISlot} renders it directly in the host's React tree — no Web Worker.
 */
export interface HostUIComponentProps {
  /** The component name it was registered under. */
  name: string;
  /** Which surface it renders on. */
  kind: "message" | "panel" | "composer";
  /**
   * JSON props: a `message` token's body, `{ sessionId, agentId }` for a
   * `composer` pill, or `{}` for a `panel`.
   */
  props: Record<string, unknown>;
  /** Sends a composed prompt to the chat, as if the user had typed it. */
  onSendPrompt?: (text: string) => void;
  /** Collapses the host message this component renders in (message surface). */
  onCollapse?: () => void;
}

/**
 * Props a host-owned anchor component receives when it renders a custom
 * markdown link protocol. Registered by protocol in {@link
 * TangentProviderProps.anchorProtocols}; a link like `entity://123` renders the
 * mapped component instead of a plain link.
 */
export interface AnchorProtocolProps {
  /** The full href, e.g. `entity://123`. */
  href: string;
  /** The protocol scheme, e.g. `entity` (the map key). */
  protocol: string;
  /** The href remainder after `<protocol>://`, e.g. `123`. */
  path: string;
  /** The link's plain-text label. */
  label: string;
}

/** Host UI components keyed by extension name. */
export type HostUIComponentMap = Record<
  string,
  ComponentType<HostUIComponentProps>
>;

/** Host anchor components keyed by protocol scheme (no `://`). */
export type AnchorProtocolMap = Record<
  string,
  ComponentType<AnchorProtocolProps>
>;

/** The extension keys forwarded to the runtime so it knows which names to slot. */
export interface HostExtensionKeys {
  uiNames: string[];
  anchorProtocols: string[];
}

/** A host-slot record the runtime exposes for the wrapper to fill (see `Chat`). */
export type HostSlotRecordLike =
  | {
      id: string;
      surface: "ui";
      /** Component name to look up in {@link HostUIComponentMap}. */
      key: string;
      props: HostUIComponentProps;
    }
  | {
      id: string;
      surface: "anchor";
      /** Protocol scheme to look up in {@link AnchorProtocolMap}. */
      key: string;
      props: AnchorProtocolProps;
    };

/** Delivery routing for a prompt, mirroring the server's `MessageDelivery`. */
export type MessageDelivery = "auto" | "steer" | "followUp";

/** What a catalogued resource is, by origin. Mirrors the server's `ResourceKind`. */
export type EmbedResourceKind =
  | "file"
  | "memory"
  | "attachment"
  | "artifact"
  | "host"
  | "mount";

/**
 * A catalogued piece of content in a session, as returned to the host. The
 * bytes live elsewhere (a workspace path or a `memory://` / host URI); this is
 * the catalog entry pointing at them.
 */
export interface EmbedResource {
  id: string;
  sessionId: string;
  kind: EmbedResourceKind;
  name: string;
  uri: string;
  authorParticipantId?: string;
  meta?: Record<string, unknown>;
  createdAt: string;
}

/**
 * A resource the host may seed at session create or add afterwards. A `memory`
 * entry writes the session (or global) memory store the agent reads; a `host`
 * entry is host-owned content (e.g. a known pipeline) whose `meta` is free-form
 * JSON the shell does not interpret; a `file` entry writes bytes into the
 * session's `uploads/` folder (its `path` is resolved strictly inside `uploads/`
 * so it can never overwrite a system file) so bundle tools can read it on disk —
 * text passes as-is, binary rides in `content` as base64. Removing a `file`
 * deletes those bytes; unlike the other kinds it is not announced to the agent.
 * A `mount` entry symlinks an existing shared folder into the session root so the
 * agent reads and writes it with its ordinary file tools; mounting is one-way.
 */
export type HostResourceInput =
  | { kind: "memory"; scope?: "session" | "global"; content: string }
  | {
      kind: "host";
      name: string;
      uri: string;
      meta?: Record<string, unknown>;
    }
  | {
      kind: "file";
      /** Relative path, resolved inside the session's `uploads/` folder. */
      path: string;
      /** File contents, decoded per `encoding` before the write. */
      content: string;
      /** How `content` is decoded. Defaults to `utf8`; use `base64` for binary. */
      encoding?: "utf8" | "base64";
      /** Catalog display name; defaults to the path basename. */
      name?: string;
      meta?: Record<string, unknown>;
    }
  | {
      kind: "mount";
      /** Id of the shared folder to symlink into the session root. */
      folderId: string;
      /** Single-segment symlink name; defaults to the folder's sanitized name. */
      mountName?: string;
    };

/**
 * Tunable knobs for a `"pi-memory"` {@link MemoryBinding}. Omitted fields keep
 * the extension's defaults (every hook and qmd update on). Mirrors the server's
 * `PiMemoryConfig`.
 */
export interface PiMemoryConfig {
  /** LLM-powered exit summary on session end. Default `true`. */
  exitSummary?: boolean;
  /** Context-injection snapshot mode. Default `"stable"`. */
  snapshot?: "stable" | "per-turn";
  /** Background qmd index update cadence. Default `"background"`. */
  qmdUpdate?: "background" | "manual" | "off";
  /** Whether `memory_search` (qmd) is offered. Default `true`. */
  search?: boolean;
  /** `provider/model` override for the exit summary; defaults to the session model. */
  exitSummaryModel?: string;
}

/**
 * Declarative memory configuration for a session, overriding the bundle's
 * default. A leaf's optional `root` is a session-root-relative POSIX path; point
 * it into a mounted shared folder (e.g. `"<mountName>/pi-memory"`) to share the
 * store across every session that mounts the folder. Mirrors the server's
 * `MemoryBinding`.
 */
export type MemoryBinding =
  | { kind: "simple-md"; root?: string }
  | { kind: "pi-memory"; root?: string; config?: PiMemoryConfig }
  | { kind: "bundle-kb" }
  | { kind: "composite"; children: MemoryBinding[] };

/** Host-driven theme inputs forwarded to `<tangent-provider>`. */
export interface TangentThemeInputs {
  /** `system` follows the host's `prefers-color-scheme`. Defaults to `light`. */
  colorScheme?: ColorScheme;
  /**
   * One-off token overrides keyed by Tangent's internal custom-property names.
   * Unstable escape hatch — pins the host to our token names.
   */
  tokens?: Record<string, string>;
}

/** Options for {@link Tangent.newSession}. */
export interface NewSessionOptions {
  /** Session display name; the server defaults to `Session N` when omitted. */
  name?: string;
  /** Initial model for Prime, applied after the socket joins. */
  model?: string;
  /** Initial thinking depth for Prime (e.g. `off`, `low`, `medium`, `high`). */
  thinkingDepth?: string;
  /** Delivery routing for the opening prompt. */
  delivery?: MessageDelivery;
  /** Attachments to send with the opening prompt. */
  attachments?: unknown[];
  /**
   * Resources to seed the session with. Applied server-side before the agent
   * spawns, so memory seeds and host entries are standing context from the
   * first turn.
   */
  resources?: HostResourceInput[];
  /**
   * Session-scoped environment variables injected into every agent process the
   * bundle spawns, so its tools and shell commands (e.g. `tangle-deploy`
   * reading `TANGLE_ROOT_CONFIG`) can read them. Stored server-side only.
   */
  env?: Record<string, string>;
  /**
   * Selector tags (e.g. `projectId:<GUID>`) routed to selector-scoped remote
   * hosts so every session in the project can reach them. Stored server-side.
   */
  tags?: string[];
  /**
   * Memory binding for the session, overriding the bundle's default. Resolved
   * after `resources` are seeded, so a `root` may point into a `mount`.
   */
  memory?: MemoryBinding;
}

export interface NewSessionResult {
  sessionId: string;
}

/** The runtime surface `<tangent-provider>` exposes on its DOM element. */
export interface EmbedRuntimeHandle {
  newSession(
    prompt: string,
    bundleId: string,
    options?: NewSessionOptions,
  ): Promise<NewSessionResult>;
  listResources(sessionId: string): Promise<EmbedResource[]>;
  addResource(
    sessionId: string,
    input: HostResourceInput,
  ): Promise<EmbedResource>;
  removeResource(sessionId: string, uri: string): Promise<void>;
}

export interface TangentProviderElementLike extends HTMLElement {
  config: {
    apiBase?: string;
    socketUrl?: string;
    socketPath?: string;
    getToken?: () => string | undefined | Promise<string | undefined>;
  };
  theme: TangentThemeInputs;
  hostExtensions: HostExtensionKeys;
  runtime?: EmbedRuntimeHandle | null;
}

export interface ChatMessageLinkProps {
  /** Build a message URL. Without a target, use this chat. A target with no agent opens its session's Prime. */
  getMessageLink?: (
    messageId: string,
    target?: { sessionId?: string; agentId?: string },
  ) => string | undefined;
  /** Scroll to this message when the thread has loaded. */
  targetMessageId?: string;
  /** On Prime, open the linked sub-agent through `onOpenAgent`. */
  targetAgentId?: string;
}

export interface TangentChatElementLike
  extends HTMLElement, ChatMessageLinkProps {
  sessionId: string;
  agentId?: string;
  initialPrompt?: string;
  /** Focuses the composer once it accepts input (`auto-focus` as an attribute). */
  autoFocus: boolean;
  references?: EmbedReference[];
  commands?: EmbedCommand[];
  /** Current host-slot records to project as light-DOM children. */
  getHostSlots?: () => HostSlotRecordLike[];
  /** Subscribes to host-slot changes; returns an unsubscribe. */
  subscribeHostSlots?: (listener: () => void) => () => void;
}

export interface TangentSessionListElementLike extends HTMLElement {
  selectedId: string;
}

export interface TangentArtifactViewerElementLike extends HTMLElement {
  sessionId: string;
  url: string;
  title: string;
}

export interface TangentBundledUiElementLike extends HTMLElement {
  moduleUrl: string;
  kind: "message" | "panel";
  props?: Record<string, unknown>;
  stateNamespace?: string;
}

export interface TangentAgentListElementLike extends HTMLElement {
  sessionId: string;
  selectedId: string;
}

export interface TangentAssetListElementLike extends HTMLElement {
  sessionId: string;
  selectedId: string;
}

export interface TangentResourceListElementLike extends HTMLElement {
  sessionId: string;
  agentId: string;
}

export interface TangentParticipantListElementLike extends HTMLElement {
  sessionId: string;
  agentId: string;
}

/**
 * Something the composer's `#` picker can reference. A pick is sent as the
 * markdown link `[label](href)`, so use an `href` the agent can act on and
 * register an anchor protocol for its scheme to show it as a chip. The picker
 * keeps the order given within each kind, so list the most recent first.
 */
export interface EmbedReference {
  kind: "pipeline" | "document" | "run";
  label: string;
  href: string;
  /** Secondary text in the picker, e.g. a run's status. */
  detail?: string;
}

/** A slash command the chat box offers, e.g. `/runs`. */
export interface EmbedCommand {
  /**
   * Typed after the slash; lowercase, no spaces. Up to 64 letters, digits,
   * `-`, `_`, `.` or `:` — a result under any other name is posted as an
   * ordinary message.
   */
  name: string;
  /** Shown beside the name in the picker. Keep it short. */
  description: string;
  /** What to type after the name, e.g. `<pipeline ids>`. */
  argumentHint?: string;
  /**
   * Runs the command with what followed its name. The markdown it returns is
   * posted in the chat for everyone, and the agent is sent it with the next
   * message. Throw to keep the draft and show the error instead.
   */
  run: (args: string, authorId?: string) => Promise<string> | string;
}

/** An agent row emitted by `<AgentList onOpen>`. */
export interface EmbedAgent {
  id: string;
  name: string;
  kind: "prime" | "subagent";
  status: string;
  conversationId: string;
}

/** A resource row emitted by `<ResourceList onOpen>`. */
export interface EmbedResourceRow {
  id: string;
  kind: EmbedResourceKind;
  name: string;
  uri: string;
  /** The viewable file API url, resolved for a `file`/`artifact`. */
  url: string;
  authorParticipantId?: string;
}

/** A mute toggle emitted by `<ParticipantList onToggleMute>`. */
export interface EmbedMuteToggle {
  participantId: string;
  conversationId: string;
  muted: boolean;
}

/** An asset row emitted by `<AssetList onOpen>`. */
export type EmbedAsset =
  | {
      kind: "page" | "file";
      id: string;
      title: string;
      url: string;
      path: string;
    }
  | {
      kind: "trigger";
      id: string;
      title: string;
      triggerKind: string;
      enabled: boolean;
    };
