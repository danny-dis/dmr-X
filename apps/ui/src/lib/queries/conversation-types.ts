// ---------------------------------------------------------------------------
// Playground conversation wire/store types
//
// These live on the lib side (with no imports at all) so the conversations
// query hook can type its response without importing the playground store,
// and the store can import them without a lib <-> store cycle.
// PlaygroundMode lives here because Conversation.mode references it; the
// store re-exports both for compatibility with existing importers.
// ---------------------------------------------------------------------------

export type PlaygroundMode =
  | 'chat'
  | 'image'
  | 'embed'
  | 'tts'
  | 'rerank'
  | 'moderate'
  | 'agentic'
  | 'tool-loop'
  | 'godmode'
  | 'agent';

export interface Conversation {
  id: string;
  title: string;
  mode: PlaygroundMode;
  model: string;
  isTemporary: boolean;
  createdAt: string;
  updatedAt: string;
  messageCount: number;
}
