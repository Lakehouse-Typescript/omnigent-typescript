import type { ArtifactReceipt } from './artifacts.js';

export type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
export type Args = Record<string, Json>;

export interface ToolCall {
  id: string;
  name: string;
  arguments: Args;
}
export type Message =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls?: ToolCall[] }
  | { role: 'tool'; callId: string; name: string; text: string };

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}
export interface ToolContext {
  sessionId: string;
  turnId: string;
  callId: string;
  signal: AbortSignal;
}
export type Permission = 'allow' | 'ask' | 'deny';
export interface Tool extends ToolDefinition {
  permission?: Permission;
  execute: (args: Args, ctx: ToolContext) => Json | Promise<Json>;
}
export interface Usage {
  inputTokens: number;
  outputTokens: number;
  /** Millionths of a US dollar, reported by the harness. */
  costMicros?: number;
}
export interface Limits {
  maxSteps?: number;
  maxCalls?: number;
  maxTokens?: number;
  maxCostMicros?: number;
}
export interface HarnessRequest {
  sessionId: string;
  turnId: string;
  step: number;
  model: string;
  prompt: string;
  messages: Message[];
  tools: ToolDefinition[];
  signal: AbortSignal;
  remainingTokens?: number;
  remainingCostMicros?: number;
}
export interface Reply {
  text?: string;
  calls?: ToolCall[];
  usage?: Usage;
}
export type HarnessOutput = Reply | AsyncIterable<Reply>;
export type Harness = (request: HarnessRequest) => HarnessOutput | Promise<HarnessOutput>;
export interface RuntimeOptions {
  harnesses: Record<string, Harness>;
  tools?: Tool[];
  database?: string;
  policy?: (call: ToolCall, ctx: ToolContext) => Permission | Promise<Permission>;
}
export interface SessionOptions {
  harness: string;
  model?: string;
  prompt?: string;
  title?: string;
  tools?: string[];
  limits?: Limits;
}
export interface Approval {
  id: string;
  call: ToolCall;
}
export type Status = 'idle' | 'running' | 'waiting' | 'failed' | 'cancelled';
export interface Session extends Required<SessionOptions> {
  id: string;
  parentId?: string;
  status: Status;
  createdAt: number;
  updatedAt: number;
  usage: Required<Usage>;
  turns: number;
  pending?: Approval;
  lastError?: string;
}
export interface TurnResult {
  session: Session;
  turnId: string;
  text: string;
}
export interface RunOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
  onEvent?: (event: LocalEvent) => void | Promise<void>;
}
export type EventData =
  | { type: 'session.created'; parentId?: string }
  | { type: 'session.updated'; fields: string[] }
  | { type: 'turn.started'; input: string }
  | { type: 'model.started'; harness: string; model: string; step: number }
  | { type: 'response.output_text.delta'; delta: string }
  | { type: 'session.usage'; usage: Usage }
  | { type: 'tool.requested'; call: ToolCall }
  | { type: 'approval.requested'; approval: Approval }
  | { type: 'approval.resolved'; approvalId: string; decision: 'allow' | 'deny' }
  | { type: 'tool.started'; call: ToolCall }
  | { type: 'tool.completed'; callId: string; output: string; denied: boolean; artifact?: ArtifactReceipt }
  | { type: 'turn.completed'; text: string }
  | { type: 'turn.cancelled' | 'turn.failed'; error: string };
export type LocalEvent = EventData & {
  sessionId: string;
  turnId?: string;
  sequence: number;
  timestamp: number;
};
export interface ActiveTurn {
  id: string;
  messages: Message[];
  steps: number;
  calls: number;
  queue: ToolCall[];
}
export interface State extends Session {
  revision: number;
  active?: ActiveTurn;
}
