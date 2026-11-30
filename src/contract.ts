import type { SessionOrganization } from "./session-organization/contract.js";

export interface FrontendProvider {
  kind: string;
  preset: string;
  baseUrl: string;
  model: string;
  apiBackend: "chat_completions" | "anthropic_messages";
  contextWindow: number;
  /** New configurations default to text input. Older saved capabilities can be imported. */
  imageInputMode?: "enabled" | "disabled";
  /** Projected from the bound provider's effective model configuration. */
  supportsImage?: boolean;
}

export interface FrontendMessage {
  id: string;
  role: string;
  text: string;
  attachments?: Array<{ name: string; kind: "word" | "pdf" | "image" | "text" }>;
}
export interface FrontendTool {
  toolCallId: string;
  title: string;
  status: string;
  kind?: string;
  rawInput?: unknown;
  content?: unknown;
}
export interface FrontendPermission {
  requestId: string;
  toolCall: { title?: string; content?: unknown; rawInput?: unknown; kind?: string };
  options: Array<{ optionId: string; name: string; kind: string }>;
}
export interface FrontendSession {
  planning?: boolean;
  id: string;
  title: string;
  cwd: string;
  createdAt: string;
  updatedAt: string;
  status: string;
  canStop?: boolean;
  canDelete?: boolean;
  archived?: boolean;
  archiveRevision?: number;
  foregroundExecutionId?: string;
  /** 无法同步或恢复时的原因。消息和工具仍可来自上次已确认的快照。 */
  syncError?: string;
  modelProviderId?: string;
  modelProvider?: FrontendProvider;
  messages: FrontendMessage[];
  tools: FrontendTool[];
  permissions: FrontendPermission[];
}
export interface FrontendState {
  settings: {
    cwd: string;
    theme: string;
    reaEnabled: boolean;
    codexSupervisionEnabled: boolean;
    modelProvider?: FrontendProvider;
    modelProviderId?: string;
    hasApiKey: boolean;
    credentialStorage: string;
  };
  projects: Array<{ id: string; name: string; path: string }>;
  sessions: FrontendSession[];
  activeSessionId: string | null;
  engine: { status: string; version: string; message: string };
}

export interface ChatImageSubmission {
  expectedModelId: string;
  expectedProviderId: string;
  images: Array<{ id: string; mimeType: string; base64: string }>;
}

export interface LocalAgentBackend {
  getState(): FrontendState;
  subscribe(listener: (state: FrontendState) => void): () => void;
  saveSettings(input: Record<string, unknown>): Promise<void>;
  testModels(
    input: Record<string, unknown>,
  ): Promise<{ ok: boolean; models: Array<{ id: string }>; message: string }>;
  selectWorkspace(path: string): Promise<void>;
  createSession(cwd?: string): Promise<FrontendSession>;
  selectSession(sessionId: string): Promise<void>;
  organization: SessionOrganization;
  deleteSession(sessionId: string, cwd: string): Promise<void>;
  prompt(sessionId: string, text: string, originals?: ChatImageSubmission): Promise<void>;
  resolvePermission(requestId: string, optionId: string | null): Promise<void>;
  cancel(sessionId: string, expectedForegroundExecutionId?: string): Promise<void>;
  dispose(): Promise<void>;
}
