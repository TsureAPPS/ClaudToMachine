export const APP_NAME = 'ClaudToMachine';
export const APP_VERSION = '0.2.0';
export const DEFAULT_PORT = 48731;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_TIMEOUT_MS = 120_000;
export const MAX_OUTPUT_BYTES = 64 * 1024;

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
}

export interface BridgeSnapshot {
  host: string;
  port: number;
  token: string;
  cwd: string;
  shell: string;
  autoApprove: boolean;
  autoPair: boolean;
  pairedOrigin: string | null;
  pendingJobs: CommandJob[];
  history: CommandJob[];
  lastExtensionSeenAt: string | null;
  totalExecuted: number;
}
