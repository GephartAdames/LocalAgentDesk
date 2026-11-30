import type { ContextLookup } from "./localGraphSessionContext.js";
import type { ChatImageSubmission, FrontendPermission, FrontendTool } from "./contract.js";

/** Provider-independent messages. Private control feedback is sent to the model only. */
export interface GraphMessage {
  role: "user" | "assistant" | "tool" | "system";
  text: string;
  images?: ChatImageSubmission["images"];
  calls?: GraphToolCall[];
  callId?: string;
  id?: string;
  internal?: boolean;
  todos?: GraphTodo[];
}
export interface GraphTodo {
  content: string;
  status: "pending" | "in_progress" | "completed";
  priority: "high" | "medium" | "low";
}
export interface GraphToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}
export interface GraphToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface GraphModelRequest {
  messages: GraphMessage[];
  tools: GraphToolDefinition[];
  signal: AbortSignal;
  onText: (delta: string) => void;
}
export interface GraphModelReply {
  text: string;
  calls: GraphToolCall[];
}
export type GraphModel = (request: GraphModelRequest) => Promise<GraphModelReply>;
export interface GraphReview {
  phase: "before" | "after" | "final";
  callId: string;
  toolName?: string;
  input?: unknown;
  output?: unknown;
}
export interface GraphVerdict {
  decision: "allow" | "block" | "revise";
  reason: string;
}
export interface GraphFileBaseline {
  file: string;
  sha256: string | null;
}
export interface GraphDraft {
  target?: string;
  uri: string;
  content: string;
  baseline: GraphFileBaseline;
}
export interface GraphImageRead {
  file: string;
  sha256: string;
  byteLength: number;
  mode: "original" | "ocr";
  modelLabel?: string;
}
export interface GraphPending {
  call: GraphToolCall;
  effective: GraphToolCall;
  baseline?: GraphFileBaseline;
  draftUri?: string;
  imageRead?: GraphImageRead;
  permission?: FrontendPermission;
}
export interface GraphTurnState {
  turnId: string;
  planning?: boolean;
  selectedTool?: string;
  todos?: GraphTodo[];
  messages: GraphMessage[];
  phase: "model" | "tools" | "waiting" | "executing" | "done";
  remaining: GraphToolCall[];
  queuedImages?: Array<{
    file: string;
    modelLabel?: string;
    image: ChatImageSubmission["images"][number];
  }>;
  rounds: number;
  pending?: GraphPending;
  drafts: GraphDraft[];
}
export interface GraphRunOptions {
  readSessionContext?: (args: ContextLookup, signal: AbortSignal) => Promise<string>;
  workspace: string;
  signal: AbortSignal;
  model: GraphModel;
  review?: (step: GraphReview, signal?: AbortSignal) => Promise<GraphVerdict>;
  onText?: (messageId: string, delta: string) => void;
  onTool?: (tool: FrontendTool) => void;
  onCheckpoint?: (state: GraphTurnState) => void | Promise<void>;
  toolsEnabled?: boolean;
  supportsImage?: boolean;
  modelLabel?: string;
  contextWindow?: number;
}
export interface GraphApproval {
  requestId: string;
  optionId: string | null;
}
