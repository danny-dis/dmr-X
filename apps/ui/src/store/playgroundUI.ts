import { StateCreator } from 'zustand';
import type { PlaygroundConfig, PlaygroundMode, PlaygroundState, UISlice } from './playground-types';

export type { UISlice };

export const createUISlice: StateCreator<PlaygroundState, [], [], UISlice> = (set, get) => ({
  mode: 'chat',
  model: 'auto',
  config: {
    temperature: 0.7,
    stream: true,
    tools: [],
    godmode: {
      autotune: true,
      parseltongue: true,
      parseltongueTechnique: 'leetspeak',
      parseltongueIntensity: 'medium',
      stmModules: ['hedge_reducer', 'direct_mode'],
      tier: 'fast',
    },
    agentic: {
      maxSteps: 10,
      thinkingLevel: 'medium',
      stopWhen: [],
      approvalRequired: false,
    },
  },
  costFilter: 'all',
  isTemporary: false,
  showSidebar: true,
  pendingPrompt: '',
  activeTab: 'chat',
  systemPrompt: '',
  agentInstanceId: null,

  toggleTemporary: () => {
    set(state => ({ isTemporary: !state.isTemporary }));
  },

  setMode: (mode: PlaygroundMode) => {
    set({ mode, messages: [], currentConversationId: null });
  },

  setModel: (model: string) => {
    set({ model });
  },

  setCostFilter: (filter: 'all' | 'free') => {
    set({ costFilter: filter });
  },

  setConfig: (config: Partial<PlaygroundConfig>) => {
    set(state => ({ config: { ...state.config, ...config } }));
  },

  setTools: (tools: any[]) => {
    set(state => ({ config: { ...state.config, tools } }));
  },

  setGodmodeConfig: (godmode: Partial<PlaygroundConfig['godmode']>) => {
    set(state => ({
      config: {
        ...state.config,
        godmode: { ...state.config.godmode!, ...godmode },
      },
    }));
  },

  setShowSidebar: (show: boolean) => {
    set({ showSidebar: show });
  },

  setPromptSeed: (prompt: string) => {
    set({ pendingPrompt: prompt });
  },

  consumePromptSeed: () => {
    const { pendingPrompt } = get();
    if (!pendingPrompt) return null;
    set({ pendingPrompt: '' });
    return pendingPrompt;
  },

  setActiveTab: (tab: string) => {
    set({ activeTab: tab });
  },

  setSystemPrompt: (prompt: string) => {
    set({ systemPrompt: prompt });
  },

  setAgentInstanceId: (id: string | null) => {
    set({ agentInstanceId: id });
  },
});
