import type { Conversation, PlaygroundMode } from '@/lib/queries/conversation-types';

export type { Conversation, PlaygroundMode } from '@/lib/queries/conversation-types';

// ---------------------------------------------------------------------------
// Shared playground store types.
//
// Every slice interface and PlaygroundState live here, with no imports from
// the slice files (or usePlaygroundStore), so the slice creators can type
// their StateCreator against PlaygroundState without importing the store
// module that composes them. usePlaygroundStore and each slice file
// re-export their slice types for compatibility.
// ---------------------------------------------------------------------------

export interface StreamingEvent {
  name: string;
  data: any;
}

export interface PlaygroundConfig {
  temperature: number;
  maxTokens?: number;
  stream: boolean;
  tools: any[];
  // Advanced sampling / generation params (OpenAI-style). All optional;
  // only sent on the wire when non-default — see _buildRequest.
  topP?: number;
  topK?: number;
  repeatPenalty?: number;
  seed?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  stop?: string[];
  responseFormat?: { type: 'text' | 'json_object' } | null;
  // Agent mode (`/v1/agents/:instanceId/chat`) — bounds enforced server-side
  // by AgentChatRequestSchema (maxSteps 1-50, max_cost_budget > 0).
  maxSteps?: number;
  maxCostBudget?: number;
  godmode?: {
    autotune: boolean;
    parseltongue: boolean;
    parseltongueTechnique: string;
    parseltongueIntensity: 'light' | 'medium' | 'heavy';
    stmModules: string[];
    customSystemPrompt?: string;
    tier?: 'fast' | 'standard' | 'smart' | 'power' | 'ultra';
  };
  agentic?: {
    maxSteps: number;
    maxTokensBudget?: number;
    maxCostBudget?: number;
    thinkingLevel: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh';
    stopWhen: Array<{ type: 'step_count' | 'tool_call' | 'text_match'; value: string }>;
    approvalRequired: boolean;
    toolChoice?: string;
  };
}

export interface Message {
  id: string;
  conversationId: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  audioUrl?: string;
  imageUrl?: string;
  /** Set by video generation flows (GenerateButtons, VideoView). */
  videoUrl?: string;
  embeddingData?: string;
  model?: string;
  provider?: string;
  tokensInput?: number;
  tokensOutput?: number;
  cost?: number;
  latencyMs?: number;
  routingDecision?: string;
  metadata?: Record<string, unknown>;
  createdAt: string;
  isStreaming?: boolean;
  events?: StreamingEvent[];
}

export interface ConversationsSlice {
  currentConversationId: string | null;
  conversations: Conversation[];
  createConversation: () => Promise<string>;
  loadConversation: (id: string) => Promise<void>;
  deleteConversation: (id: string) => Promise<void>;
  renameConversation: (id: string, title: string) => Promise<void>;
}

export interface MessagesSlice {
  messages: Message[];
  sendMessage: (content: string) => Promise<void>;
  regenerateMessage: (messageId: string) => Promise<void>;
  clearMessages: () => void;
  updateMessageContent: (messageId: string, content: string) => void;
  deleteMessage: (messageId: string) => void;
  setMessageRole: (messageId: string, role: 'user' | 'assistant' | 'system') => void;
  insertMessageAfter: (messageId: string, role: 'user' | 'assistant') => string;
  _createAssistantPlaceholder: (conversationId: string) => Message;
  _buildRequest: (opts: {
    content: string;
    history: Message[];
    mode: PlaygroundState['mode'];
    model: string;
    config: PlaygroundState['config'];
    agentInstanceId?: string | null;
  }) => { endpoint: string; body: any };
  _streamToEndpoint: (opts: {
    endpoint: string;
    body: any;
    mode: PlaygroundState['mode'];
    model: string;
    config: PlaygroundState['config'];
    conversationId: string;
    assistantMessageId: string;
  }) => Promise<void>;
  addMessagesBatch: (conversationId: string, messages: Message[]) => Promise<void>;
  /**
   * Append an already-formed message to the transcript without triggering a
   * completion. Used by flows that produce their own content (image/video
   * generation) and just need it rendered in the conversation.
   */
  appendMessage: (
    message: Pick<Message, 'role' | 'content'> & Partial<Omit<Message, 'role' | 'content'>>,
  ) => Promise<void>;
}

export interface StreamingSlice {
  isStreaming: boolean;
  abortController: AbortController | null;
  streamingEvents: StreamingEvent[];
  cancelStreaming: () => void;
  updateStreamingMessage: (content: string) => void;
  addStreamingEvent: (event: StreamingEvent) => void;
  clearStreamingEvents: () => void;
}

export interface UISlice {
  mode: PlaygroundMode;
  model: string;
  config: PlaygroundConfig;
  costFilter: 'all' | 'free';
  isTemporary: boolean;
  showSidebar: boolean;
  pendingPrompt: string;
  /** Top-level playground view — controls which full-page tab is shown. */
  activeTab: string;
  /** System prompt for chat mode (persisted). */
  systemPrompt: string;
  /**
   * Selected agent instance for `agent` mode (`/v1/agents/:instanceId/chat`).
   * Seeded from the `?instance=` search param when arriving via
   * `/playground/agent?instance=<id>` (AgentsPage's "Chat" button).
   */
  agentInstanceId: string | null;
  toggleTemporary: () => void;
  setMode: (mode: PlaygroundMode) => void;
  setModel: (model: string) => void;
  setCostFilter: (filter: 'all' | 'free') => void;
  setConfig: (config: Partial<PlaygroundConfig>) => void;
  setTools: (tools: any[]) => void;
  setGodmodeConfig: (godmode: Partial<PlaygroundConfig['godmode']>) => void;
  setShowSidebar: (show: boolean) => void;
  setPromptSeed: (prompt: string) => void;
  consumePromptSeed: () => string | null;
  setActiveTab: (tab: string) => void;
  setSystemPrompt: (prompt: string) => void;
  setAgentInstanceId: (id: string | null) => void;
}

export type PlaygroundState = ConversationsSlice & MessagesSlice & StreamingSlice & UISlice;
