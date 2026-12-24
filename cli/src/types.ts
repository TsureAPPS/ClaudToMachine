export const APP_NAME = 'ClaudToMachine';
export const APP_VERSION = '0.2.0';
export const DEFAULT_PORT = 48731;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 120_000;
export const MAX_OUTPUT_BYTES = 64 * 1024;

export type TuiMode = 'remote' | 'config' | 'install' | 'logs' | 'mcp' | 'agent' | 'skills';

export type SkillScope = 'project' | 'claudia' | 'global';

export interface InstalledSkill {
  id: string;
  name: string;
  description: string;
  filePath: string;
  dirPath: string;
  scope: SkillScope;
  enabled: boolean;
  removable: boolean;
  source?: string;
  installedAt?: string;
  extraFiles: string[];
}

export interface SkillsSnapshot {
  injectInPrompt: boolean;
  skillsDir: string;
  projectSkillsDir: string;
  skills: InstalledSkill[];
  enabledCount: number;
}

export interface HealthSkillSummary {
  name: string;
  description: string;
  path: string;
  scope: SkillScope;
}

export type AcpAgentStatus =
  | 'disconnected'
  | 'connecting'
  | 'idle'
  | 'running'
  | 'waiting_permission'
  | 'loop_detected'
  | 'stalled'
  | 'error';

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind?: string;
}

export interface AcpPendingPermission {
  requestId: string;
  sessionId: string;
  toolCallId: string;
  title: string;
  kind: string;
  rawInputPreview: string;
  options: AcpPermissionOption[];
  createdAt: string;
}

export interface AcpToolTrace {
  id: string;
  title: string;
  kind: string;
  status: string;
  startedAt: string;
}

export interface AcpTaskRecord {
  id: string;
  prompt: string;
  source: string;
  status: 'running' | 'completed' | 'loop_detected' | 'stalled' | 'cancelled' | 'failed';
  createdAt: string;
  finishedAt?: string;
  durationMs?: number;
  stopReason?: string;
  toolCallsCount: number;
  lastToolTitle?: string;
  outputPreview: string;
  diagnostic?: string;
  usageTokens?: number;
}

export interface AcpModelOption {
  value: string;
  name: string;
}

export interface AcpAgentSnapshot {
  status: AcpAgentStatus;
  preset: string;
  commandLabel: string;
  availablePresets: string[];
  agentName: string;
  agentVersion: string;
  sessionId: string | null;
  cwd: string;
  autoApprovePermissions: boolean;
  autoApproveMode: TimedAutoApproveMode;
  autoApproveExpiresAt: string | null;
  maxToolCalls: number;
  stallTimeoutMs: number;
  currentModel: string | null;
  availableModels: AcpModelOption[];
  activeTaskId: string | null;
  activePrompt: string;
  activeToolTitle: string;
  activeToolCount: number;
  activeOutputPreview: string;
  activeStartedAt: string | null;
  lastActivityAt: string | null;
  lastError: string | null;
  pendingPermission: AcpPendingPermission | null;
  recentTools: AcpToolTrace[];
  tasks: AcpTaskRecord[];
}

export type JobStatus =
  | 'pending_approval'
  | 'running'
  | 'completed'
  | 'failed'
  | 'rejected';

export interface ServerConfig {
  host: string;
  port: number;
  token: string;
  cwd: string;
  autoApprove: boolean;
  autoPair: boolean;
  timeoutMs: number;
  headless: boolean;
  initialMode?: TuiMode;
}

export interface ExecuteRequest {
  command: string;
  cwd?: string;
  timeoutMs?: number;
  source?: string;
}

export interface ExecuteResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  truncated: boolean;
  durationMs: number;
  shell: string;
  cwd: string;
  formattedForClaude: string;
}

export interface ExecuteResponse extends ExecuteResult {
  id: string;
  ok: boolean;
  command: string;
  timestamp: string;
  rejected?: boolean;
  error?: string;
}

export interface CommandJob {
  id: string;
  command: string;
  cwd: string;
  source: string;
  status: JobStatus;
  createdAt: string;
  finishedAt?: string;
  exitCode?: number;
  durationMs?: number;
  stdout?: string;
  stderr?: string;
  timedOut?: boolean;
  formattedForClaude?: string;
  error?: string;
}

export interface RemoteClaudeMessage {
  id: string;
  role: 'human' | 'assistant';
  text: string;
  streaming: boolean;
  turnKey?: string;
}

export interface RemoteConfirmRequest {
  itemId: string;
  command: string;
  reason: string;
  confirmReason: string;
}

export interface ClaudeModelOption {
  id: string;
  name: string;
  description: string;
  selected: boolean;
  inSubmenu?: boolean;
}

export interface ClaudeEffortOption {
  id: string;
  name: string;
  badge?: string;
  selected: boolean;
}

export interface ClaudeModelsState {
  loading: boolean;
  currentModel: string | null;
  currentModelName: string | null;
  currentEffort: string | null;
  models: ClaudeModelOption[];
  efforts: ClaudeEffortOption[];
  lockedCount: number;
  error: string | null;
  updatedAt: string | null;
}

export interface SavedClaudeAccount {
  id: string;
  label: string;
  plan: string;
  cookieCount: number;
  isActive: boolean;
  rateLimited?: boolean;
  rateLimitReset?: string | null;
  rateLimitedUntil?: string | null;
  savedAt: string;
}

export interface AutoRotateStatusInfo {
  status: 'idle' | 'starting' | 'completed' | 'all_exhausted';
  message: string;
  fromLabel?: string;
  toLabel?: string;
  updatedAt: string;
}

export interface ClaudeRateLimitInfo {
  reached: boolean;
  message: string;
  resetTime: string | null;
}

export interface ClaudeSessionTarget {
  sessionKey: string;
  clientId: string;
  browserLabel: string;
  tabId: number;
  windowId: number;
  convId: string | null;
  convTitle: string;
  currentModel: string | null;
  currentEffort: string | null;
  rateLimit?: ClaudeRateLimitInfo | null;
  url: string;
  claudeReady: boolean;
  streaming: boolean;
  activeInBrowser: boolean;
  messageCount: number;
  updatedAt: string;
}

export interface ClaudeUsageEstimate {
  totalMessages: number;
  humanTurns: number;
  assistantTurns: number;
  totalChars: number;
  totalWords: number;
  contextTokens: number;
  cumulativeTokens: number;
  avgDivisor: number;
}

export interface QuotaCalibrationSample {
  id: string;
  recordedAt: string;
  planBucket: 'free' | 'pro';
  convKey: string;
  model: string;
  effort: string;
  cumulativeTokens: number;
  weightedTokens: number;
  contextTokens: number;
  humanTurns: number;
  assistantTurns: number;
  resetTime: string | null;
  accountLabel: string;
}

export interface UsageCalibrationSnapshot {
  planBucket: 'free' | 'pro';
  estimatedWeightedLimit: number;
  priorWeightedLimit: number;
  sampleCount: number;
  totalStoredSamples: number;
  calibrated: boolean;
  confidence: number;
  lastSampleWeighted: number | null;
  minSampleWeighted: number | null;
  maxSampleWeighted: number | null;
  currentConvCleanEligible: boolean;
  currentConvSampleRecorded: boolean;
  recentSamples: QuotaCalibrationSample[];
}

export interface RemoteClaudeState {
  connected: boolean;
  claudeReady: boolean;
  convId: string | null;
  convTitle: string;
  currentModel?: string | null;
  currentEffort?: string | null;
  usageStats?: ClaudeUsageEstimate | null;
  rateLimit?: ClaudeRateLimitInfo | null;
  url: string;
  streaming: boolean;
  messages: RemoteClaudeMessage[];
  pendingConfirm: RemoteConfirmRequest | null;
  chainPausedReason: string | null;
  chainSteps: number;
  maxChainSteps: number;
  updatedAt: string;
}

export interface RemoteOutboxMessage {
  id: string;
  text: string;
  status: 'sending' | 'sent' | 'failed';
  error?: string;
  createdAt: string;
}

export type TimedAutoApproveMode = 'none' | 'always' | '10m' | '30m' | '1h';
export type McpAutoApproveMode = TimedAutoApproveMode;

export interface McpToolCallEvent {
  id: string;
  tool: string;
  transport: 'http' | 'stdio';
  summary: string;
  status: 'running' | 'ok' | 'error';
  createdAt: string;
  durationMs?: number;
  error?: string;
}

export interface McpTaskItem {
  id: string;
  title: string;
  instructions: string;
  command?: string;
  status: 'queued' | 'running' | 'completed' | 'failed';
  createdAt: string;
  finishedAt?: string;
  result?: string;
}

export interface HealthResponse {
  ok: boolean;
  app: string;
  version: string;
  host: string;
  port: number;
  hostname: string;
  platform: NodeJS.Platform;
  arch: string;
  shell: string;
  cwd: string;
  autoApprove: boolean;
  autoPair: boolean;
  pendingCount: number;
  authValid: boolean;
  uptimeSeconds: number;
  acpAvailable: boolean;
  acpConnected: boolean;
  acpAgentName: string | null;
  acpModel: string | null;
  acpPresets: string[];
  skillsInjectEnabled: boolean;
  skills: HealthSkillSummary[];
}

export interface BridgeSnapshot {
  host: string;
  port: number;
  token: string;
  cwd: string;
  shell: string;
  autoApprove: boolean;
  cliAutoApproveMode: TimedAutoApproveMode;
  cliAutoApproveExpiresAt: string | null;
  autoPair: boolean;
  pairedOrigin: string | null;
  pendingJobs: CommandJob[];
  history: CommandJob[];
  lastExtensionSeenAt: string | null;
  totalExecuted: number;
  remoteConnected: boolean;
  remoteState: RemoteClaudeState | null;
  claudeSessions: ClaudeSessionTarget[];
  activeSessionKey: string | null;
  savedAccounts: SavedClaudeAccount[];
  autoRotateAccount: boolean;
  autoRotateEvent: AutoRotateStatusInfo | null;
  usageCalibration: UsageCalibrationSnapshot;
  claudeModels: ClaudeModelsState;
  pendingOutgoing: RemoteOutboxMessage[];
  mcpEnabled: boolean;
  mcpRequireAuth: boolean;
  mcpAutoApproveMode: McpAutoApproveMode;
  mcpAutoApproveExpiresAt: string | null;
  mcpEvents: McpToolCallEvent[];
  mcpTasks: McpTaskItem[];
  mcpCallCount: number;
  acp: AcpAgentSnapshot;
  skills: SkillsSnapshot;
}
