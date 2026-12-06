/**
 * A2A object shapes (current spec), shared by task-manager.ts (in-memory
 * store) and persistence.ts (sqlite mirror) so neither imports the other
 * for types. task-manager.ts re-exports these for compatibility.
 */

export type TaskState =
  | 'submitted'
  | 'working'
  | 'input-required'
  | 'completed'
  | 'canceled'
  | 'failed'
  | 'rejected'
  | 'auth-required'
  | 'unknown';

export interface TaskPart {
  kind: 'text' | 'file' | 'data';
  text?: string;
  data?: unknown;
  file?: { name?: string; mimeType?: string; uri?: string; bytes?: string };
  metadata?: Record<string, unknown>;
}

export interface TaskMessage {
  role: 'user' | 'agent';
  parts: TaskPart[];
  messageId: string;
  kind: 'message';
  taskId?: string;
  contextId?: string;
  metadata?: Record<string, unknown>;
}

export interface TaskStatus {
  state: TaskState;
  message?: TaskMessage;
  timestamp: string;
}

export interface TaskArtifact {
  artifactId: string;
  name?: string;
  description?: string;
  parts: TaskPart[];
  metadata?: Record<string, unknown>;
}

export interface PushNotificationConfig {
  url: string;
  token?: string;
  authentication?: { schemes: string[]; credentials?: string };
}

export interface Task {
  id: string;
  contextId: string;
  status: TaskStatus;
  history: TaskMessage[];
  artifacts: TaskArtifact[];
  kind: 'task';
  metadata?: Record<string, unknown>;
}
