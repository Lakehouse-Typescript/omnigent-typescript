export interface RequestOptions {
  signal?: AbortSignal;
  timeoutMs?: number;
}
export interface ClientOptions {
  baseUrl?: string;
  headers?: RequestInit['headers'];
  fetch?: typeof fetch;
  timeoutMs?: number;
}
export type WireObject = Record<string, unknown>;
export interface PageOptions {
  limit?: number;
  after?: string;
  before?: string;
  order?: 'asc' | 'desc';
}
export interface Page<T> {
  object: 'list';
  data: T[];
  first_id: string | null;
  last_id: string | null;
  has_more: boolean;
  page_boundary?: { id: string; created_at: number; updated_at: number } | null;
}
export interface ListOptions extends PageOptions {
  sort_by?: 'created_at' | 'updated_at';
  agent_id?: string;
  agent_name?: string;
  include_archived?: boolean;
  kind?: 'default' | 'sub_agent' | 'any';
  visibility?: 'all' | 'mine' | 'shared' | 'archived';
  search_query?: string;
  search_scope?: 'title' | 'content' | 'all';
  project?: string;
  pinned?: boolean;
  expand_families?: boolean;
}
export interface ReadOptions extends RequestOptions {
  include_items?: boolean;
  include_liveness?: boolean;
  include_live_status?: boolean;
  include_usage?: boolean;
  refresh_state?: boolean;
}
export interface LauncherOptions {
  title?: string;
  host_id?: string;
  host_type?: 'external' | 'managed';
  sandbox_provider?: string;
  sandbox_profile_id?: string;
  reasoning_effort?: string;
  workspace?: string;
  workspaces?: string[];
  model_override?: string;
}
export interface CreateOptions extends LauncherOptions {
  agent_id: string;
  labels?: Record<string, string>;
  harness_override?: string;
  parent_session_id?: string;
  project_id?: string;
  initial_input?: SessionInput;
  initial_items?: SessionInput[];
  permission_mode?: string;
}
export interface ForkOptions extends LauncherOptions {
  agent_id?: string;
  empty?: boolean;
  up_to_response_id?: string;
  side_chat?: boolean;
  continuation?: boolean;
}
export interface UpdateOptions {
  title?: string;
  archived?: boolean;
  labels?: Record<string, string>;
  model_override?: string | null;
  reasoning_effort?: string | null;
  runner_id?: string | null;
  permission_mode?: string;
  project_id?: string | null;
}
export interface RemoteSession extends WireObject {
  id: string;
  agent_id: string;
  agent_name?: string | null;
  harness?: string | null;
  title?: string | null;
  status: 'idle' | 'running' | 'waiting' | 'failed' | 'launching';
  created_at: number;
  updated_at?: number;
  labels?: Record<string, string>;
  items?: WireObject[];
  model_override?: string | null;
  archived?: boolean;
  parent_session_id?: string | null;
  active_response_id?: string | null;
  pending_elicitations?: WireObject[];
}
export interface Registration extends WireObject {
  id: string;
  name: string;
  description?: string | null;
  harness?: string | null;
  version?: number;
}
export interface Item extends WireObject {
  id: string;
  type: string;
  role?: string;
  status?: string;
  content?: WireObject[];
  response_id?: string;
  call_id?: string;
  name?: string;
  arguments?: string;
  output?: string;
}
export interface StoredFile extends WireObject {
  id: string;
  filename: string;
  bytes: number;
  created_at: number;
}
export interface JournalInput {
  kind: 'note' | 'status' | 'plan';
  content: WireObject;
  idempotency_key: string;
  step?: string;
  start_run?: boolean;
  workflow_id?: string;
}
export interface JournalEntry extends WireObject {
  id: string;
  position: number;
  created_at: number;
  kind: JournalInput['kind'] | 'dispatch' | 'dispatch_result' | 'plan_status';
  author: WireObject;
  content: WireObject;
  step?: string | null;
}
export interface SessionInput {
  type: string;
  data: WireObject;
  model_override?: string;
  tools?: WireObject[];
}
export type Input = string | WireObject[];
export interface Ack extends WireObject {
  queued: boolean;
  item_id?: string;
}
export type ElicitationResult =
  { action: 'accept'; content?: WireObject } | { action: 'decline' | 'cancel' };
export interface ServerEvent extends WireObject {
  type: string;
  sequence_number?: number | null;
  delta?: string;
  item?: WireObject;
  response?: WireObject;
  session_id?: string;
  conversation_id?: string;
  status?: string;
  error?: WireObject;
  elicitation_id?: string;
  params?: WireObject;
}
export interface ToolRequest {
  name: string;
  callId: string;
  arguments: WireObject;
  sessionId: string;
  signal: AbortSignal;
}
export interface SendOptions extends RequestOptions {
  readyTimeoutMs?: number;
  onTool?: (request: ToolRequest) => string | Promise<string>;
  onElicitation?: (
    id: string,
    params: WireObject,
    signal: AbortSignal,
  ) => ElicitationResult | Promise<ElicitationResult>;
}
export interface QueryResult {
  text: string;
  files: WireObject[];
  response?: WireObject;
}
