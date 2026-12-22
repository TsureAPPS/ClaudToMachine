import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { createAcpAgentManager, type AcpAgentController } from './acp-client.ts';
import { detectShell, executeCommand } from './executor.ts';
import { handleMcpJsonRpcRequest, type McpExecutionBridge } from './mcp.ts';
import { clearActiveSession, writeActiveSession } from './session-store.ts';
import {
  APP_NAME,
  APP_VERSION,
  type BridgeSnapshot,
  type CommandJob,
  type ExecuteRequest,
  type ExecuteResponse,
  type HealthResponse,
  type McpAutoApproveMode,
  type McpTaskItem,
  type McpToolCallEvent,
  type RemoteClaudeState,
  type RemoteOutboxMessage,
  type ServerConfig,
  type TimedAutoApproveMode,
} from './types.ts';

const MAX_HISTORY = 50;
const MAX_OUTGOING = 15;
const MAX_MCP_EVENTS = 40;
const MAX_MCP_TASKS = 30;
const APPROVAL_TIMEOUT_MS = 120_000;

interface PendingApproval {
  job: CommandJob;
  resolveDecision: (approved: boolean, reason?: string) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WsClientData {
  origin: string | null;
  connectedAt: string;
}

export interface BridgeController {
  readonly server: ReturnType<typeof Bun.serve<WsClientData>>;
  readonly acp: AcpAgentController;
  getSnapshot(): BridgeSnapshot;
  subscribe(listener: (snapshot: BridgeSnapshot) => void): () => void;
  approveJob(jobId: string): boolean;
  rejectJob(jobId: string, reason?: string): boolean;
  setAutoApprove(enabled: boolean): boolean;
  setCliAutoApproveMode(mode: TimedAutoApproveMode): TimedAutoApproveMode;
  toggleAutoApprove(): boolean;
  clearHistory(): void;
  sendRemoteMessage(
    text: string,
    options?: { mode?: 'append' | 'replace'; autoSend?: boolean; prependProtocol?: boolean },
  ): { ok: boolean; id?: string; error?: string };
  sendRemotePrompt(): { ok: boolean; id?: string; error?: string };
  sendRemoteDockAction(
    action: 'approve' | 'reject' | 'pause' | 'reset' | 'resume',
    itemId?: string,
  ): boolean;
  requestRemoteSync(): void;
  clearRemoteOutgoing(): void;
  setMcpEnabled(enabled: boolean): boolean;
  toggleMcpEnabled(): boolean;
  toggleMcpRequireAuth(): boolean;
  setMcpAutoApproveMode(mode: McpAutoApproveMode): McpAutoApproveMode;
  clearMcpHistory(): void;
  stop(): void;
}

export function generateSessionToken(): string {
  return `ctm_${randomBytes(12).toString('hex')}`;
}

function safeTokenEquals(expected: string, candidate: string | null): boolean {
  if (!candidate) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(candidate, 'utf8');
  if (a.byteLength !== b.byteLength) return false;
  return timingSafeEqual(a, b);
}

function extractToken(req: Request, url: URL): string | null {
  const auth = req.headers.get('authorization');
  if (auth && auth.toLowerCase().startsWith('bearer ')) {
    return auth.slice(7).trim();
  }
  const headerToken = req.headers.get('x-ctm-token');
  if (headerToken) return headerToken.trim();
  return url.searchParams.get('token');
}

function isExtensionOrigin(origin: string | null): boolean {
  if (!origin) return false;
  return origin.startsWith('chrome-extension://') || origin.startsWith('moz-extension://');
}

function isAllowedOrigin(origin: string | null): boolean {
  if (!origin) return true;
  if (origin === 'null') return true;
  return (
    isExtensionOrigin(origin) ||
    origin.startsWith('http://127.0.0.1') ||
    origin.startsWith('http://localhost')
  );
}

function buildCorsHeaders(origin: string | null): Record<string, string> {
  const headers: Record<string, string> = {
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-CTM-Token, X-CTM-MCP-Transport',
    'Access-Control-Max-Age': '600',
    Vary: 'Origin',
  };

  if (origin && isAllowedOrigin(origin)) {
    headers['Access-Control-Allow-Origin'] = origin;
  }

  return headers;
}

function jsonResponse(
  body: unknown,
  origin: string | null,
  status = 200,
): Response {
  return new Response(JSON.stringify(body, null, 2), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      ...buildCorsHeaders(origin),
    },
  });
}

function sanitizeRemoteState(raw: unknown): RemoteClaudeState | null {
  if (!raw || typeof raw !== 'object') return null;
  const src = raw as Record<string, unknown>;
  const rawMessages = Array.isArray(src.messages) ? src.messages : [];
  const messages = rawMessages
    .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
    .slice(-25)
    .map((m, idx) => ({
      id: typeof m.id === 'string' && m.id ? m.id : `msg_${idx}`,
      role: m.role === 'human' ? ('human' as const) : ('assistant' as const),
      text: typeof m.text === 'string' ? m.text.slice(0, 24_000) : '',
      streaming: Boolean(m.streaming),
      turnKey: typeof m.turnKey === 'string' ? m.turnKey : undefined,
    }));

  let pendingConfirm: RemoteClaudeState['pendingConfirm'] = null;
  if (src.pendingConfirm && typeof src.pendingConfirm === 'object') {
    const pc = src.pendingConfirm as Record<string, unknown>;
    if (typeof pc.itemId === 'string' && typeof pc.command === 'string') {
      pendingConfirm = {
        itemId: pc.itemId,
        command: pc.command,
        reason: typeof pc.reason === 'string' ? pc.reason : '',
        confirmReason: typeof pc.confirmReason === 'string' ? pc.confirmReason : 'Requiere confirmación',
      };
    }
  }

  return {
    connected: Boolean(src.connected),
    claudeReady: Boolean(src.claudeReady),
    convId: typeof src.convId === 'string' ? src.convId : null,
    convTitle: typeof src.convTitle === 'string' && src.convTitle.trim() ? src.convTitle.trim() : 'Claude',
    url: typeof src.url === 'string' ? src.url : '',
    streaming: Boolean(src.streaming),
    messages,
    pendingConfirm,
    chainPausedReason: typeof src.chainPausedReason === 'string' ? src.chainPausedReason : null,
    chainSteps: typeof src.chainSteps === 'number' && Number.isFinite(src.chainSteps) ? src.chainSteps : 0,
    maxChainSteps:
      typeof src.maxChainSteps === 'number' && Number.isFinite(src.maxChainSteps) ? src.maxChainSteps : 5,
    updatedAt: new Date().toISOString(),
  };
}

export function createBridgeServer(config: ServerConfig): BridgeController {
  const startedAt = Date.now();
  const shellInfo = detectShell();
  let cliAutoApproveMode: TimedAutoApproveMode = config.autoApprove ? 'always' : 'none';
  let cliAutoApproveExpiresAt: number | null = null;
  let cliAutoApproveTimer: ReturnType<typeof setTimeout> | null = null;
  let pairedOrigin: string | null = null;
  let lastExtensionSeenAt: string | null = null;
  let totalExecuted = 0;

  let mcpEnabled = true;
  let mcpRequireAuth = true;
  let mcpAutoApproveMode: McpAutoApproveMode = 'none';
  let mcpAutoApproveExpiresAt: number | null = null;
  let mcpAutoApproveTimer: ReturnType<typeof setTimeout> | null = null;
  let mcpCallCount = 0;

  function clearCliAutoApproveTimer(): void {
    if (cliAutoApproveTimer) {
      clearTimeout(cliAutoApproveTimer);
      cliAutoApproveTimer = null;
    }
  }

  function isCliAutoApproveActive(): boolean {
    if (cliAutoApproveMode === 'always') return true;
    if (cliAutoApproveMode === 'none') return false;
    if (cliAutoApproveExpiresAt !== null && Date.now() < cliAutoApproveExpiresAt) {
      return true;
    }
    cliAutoApproveMode = 'none';
    cliAutoApproveExpiresAt = null;
    clearCliAutoApproveTimer();
    return false;
  }

  function clearMcpAutoApproveTimer(): void {
    if (mcpAutoApproveTimer) {
      clearTimeout(mcpAutoApproveTimer);
      mcpAutoApproveTimer = null;
    }
  }

  function isMcpAutoApproveActive(): boolean {
    if (mcpAutoApproveMode === 'always') return true;
    if (mcpAutoApproveMode === 'none') return false;
    if (mcpAutoApproveExpiresAt !== null && Date.now() < mcpAutoApproveExpiresAt) {
      return true;
    }
    // Expirado: volver a 'none' automáticamente
    mcpAutoApproveMode = 'none';
    mcpAutoApproveExpiresAt = null;
    clearMcpAutoApproveTimer();
    return false;
  }

  function setMcpAutoApproveMode(nextMode: McpAutoApproveMode): McpAutoApproveMode {
    clearMcpAutoApproveTimer();
    mcpAutoApproveMode = nextMode;
    mcpAutoApproveExpiresAt = null;

    const durationMap: Record<Exclude<McpAutoApproveMode, 'none' | 'always'>, number> = {
      '10m': 10 * 60_000,
      '30m': 30 * 60_000,
      '1h': 60 * 60_000,
    };

    if (nextMode === '10m' || nextMode === '30m' || nextMode === '1h') {
      const ms = durationMap[nextMode];
      mcpAutoApproveExpiresAt = Date.now() + ms;
      mcpAutoApproveTimer = setTimeout(() => {
        mcpAutoApproveTimer = null;
        mcpAutoApproveMode = 'none';
        mcpAutoApproveExpiresAt = null;
        emit();
      }, ms);
    }

    if (nextMode !== 'none' && pendingMap.size > 0) {
      for (const entry of Array.from(pendingMap.values())) {
        if (entry.job.source.startsWith('mcp')) {
          entry.resolveDecision(true);
        }
      }
    }

    emit();
    return mcpAutoApproveMode;
  }

  const history: CommandJob[] = [];
  const pendingMap = new Map<string, PendingApproval>();
  const listeners = new Set<(snapshot: BridgeSnapshot) => void>();

  const wsClients = new Set<ServerWebSocket<WsClientData>>();
  let remoteState: RemoteClaudeState | null = null;
  const pendingOutgoing: RemoteOutboxMessage[] = [];
  const mcpEvents: McpToolCallEvent[] = [];
  const mcpTasks: McpTaskItem[] = [];
  const acpAgent = createAcpAgentManager(config.cwd);

  function getSnapshot(): BridgeSnapshot {
    const cliAutoActive = isCliAutoApproveActive();
    return {
      host: config.host,
      port: config.port,
      token: config.token,
      cwd: config.cwd,
      shell: shellInfo.label,
      autoApprove: cliAutoActive,
      cliAutoApproveMode: cliAutoActive ? cliAutoApproveMode : 'none',
      cliAutoApproveExpiresAt:
        cliAutoApproveExpiresAt !== null && Date.now() < cliAutoApproveExpiresAt
          ? new Date(cliAutoApproveExpiresAt).toISOString()
          : null,
      autoPair: config.autoPair,
      pairedOrigin,
      pendingJobs: Array.from(pendingMap.values()).map((entry) => ({ ...entry.job })),
      history: history.map((item) => ({ ...item })),
      lastExtensionSeenAt,
      totalExecuted,
      remoteConnected: wsClients.size > 0,
      remoteState: remoteState
        ? {
            ...remoteState,
            messages: remoteState.messages.map((m) => ({ ...m })),
            pendingConfirm: remoteState.pendingConfirm ? { ...remoteState.pendingConfirm } : null,
          }
        : null,
      pendingOutgoing: pendingOutgoing.map((m) => ({ ...m })),
      mcpEnabled,
      mcpRequireAuth,
      mcpAutoApproveMode: isMcpAutoApproveActive() ? mcpAutoApproveMode : 'none',
      mcpAutoApproveExpiresAt:
        mcpAutoApproveExpiresAt !== null && Date.now() < mcpAutoApproveExpiresAt
          ? new Date(mcpAutoApproveExpiresAt).toISOString()
          : null,
      mcpEvents: mcpEvents.map((e) => ({ ...e })),
      mcpTasks: mcpTasks.map((t) => ({ ...t })),
      mcpCallCount,
      acp: acpAgent.getSnapshot(),
    };
  }

  let acpSubscribed = false;
  function ensureAcpSubscription(): void {
    if (acpSubscribed) return;
    acpSubscribed = true;
    acpAgent.subscribe(() => {
      emit();
    });
  }

  function emit(): void {
    const snap = getSnapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  }

  function pushHistory(job: CommandJob): void {
    const idx = history.findIndex((item) => item.id === job.id);
    if (idx >= 0) {
      history[idx] = { ...job };
    } else {
      history.unshift({ ...job });
      if (history.length > MAX_HISTORY) {
        history.length = MAX_HISTORY;
      }
    }
    emit();
  }

  function broadcastWs(payload: Record<string, unknown>): boolean {
    if (wsClients.size === 0) return false;
    const raw = JSON.stringify(payload);
    let sentAny = false;
    for (const ws of Array.from(wsClients)) {
      try {
        ws.send(raw);
        sentAny = true;
      } catch {
        wsClients.delete(ws);
      }
    }
    return sentAny;
  }

  function pruneMirroredOutgoing(nextState: RemoteClaudeState): void {
    if (pendingOutgoing.length === 0) return;
    const humanTexts = nextState.messages
      .filter((m) => m.role === 'human')
      .map((m) => m.text.trim());

    for (let i = pendingOutgoing.length - 1; i >= 0; i -= 1) {
      const item = pendingOutgoing[i];
      if (!item) continue;
      if (item.status === 'sent') {
        const needle = item.text.trim().slice(0, 60);
        const alreadyInChat = needle.length > 0 && humanTexts.some((t) => t.includes(needle));
        const ageMs = Date.now() - Date.parse(item.createdAt);
        if (alreadyInChat || ageMs > 10_000) {
          pendingOutgoing.splice(i, 1);
        }
      }
    }
  }

  function applyRemoteState(next: RemoteClaudeState): void {
    remoteState = next;
    lastExtensionSeenAt = new Date().toISOString();
    pruneMirroredOutgoing(next);
    emit();
  }

  function waitForApproval(job: CommandJob): Promise<{ approved: boolean; reason?: string }> {
    return new Promise((resolveDecision) => {
      const timer = setTimeout(() => {
        pendingMap.delete(job.id);
        resolveDecision({
          approved: false,
          reason: 'Tiempo de espera de aprobación agotado en la terminal (120 s).',
        });
        emit();
      }, APPROVAL_TIMEOUT_MS);

      pendingMap.set(job.id, {
        job,
        timer,
        resolveDecision: (approved: boolean, reason?: string) => {
          clearTimeout(timer);
          pendingMap.delete(job.id);
          resolveDecision({ approved, reason });
          emit();
        },
      });

      emit();
    });
  }

  async function executeManagedCommand(body: ExecuteRequest): Promise<{
    status: number;
    payload: ExecuteResponse;
  }> {
    const command = typeof body.command === 'string' ? body.command.trim() : '';
    if (!command) {
      return {
        status: 400,
        payload: {
          id: 'err_empty',
          ok: false,
          error: 'El campo "command" no puede estar vacío.',
          command: '',
          cwd: config.cwd,
          shell: shellInfo.label,
          exitCode: -1,
          stdout: '',
          stderr: '',
          timedOut: false,
          truncated: false,
          durationMs: 0,
          formattedForClaude: '',
          timestamp: new Date().toISOString(),
        },
      };
    }

    const targetCwd =
      typeof body.cwd === 'string' && body.cwd.trim().length > 0
        ? resolve(config.cwd, body.cwd.trim())
        : config.cwd;

    if (!existsSync(targetCwd) || !statSync(targetCwd).isDirectory()) {
      return {
        status: 400,
        payload: {
          id: 'err_cwd',
          ok: false,
          error: `El directorio de trabajo no existe: ${targetCwd}`,
          command,
          cwd: targetCwd,
          shell: shellInfo.label,
          exitCode: -1,
          stdout: '',
          stderr: '',
          timedOut: false,
          truncated: false,
          durationMs: 0,
          formattedForClaude: '',
          timestamp: new Date().toISOString(),
        },
      };
    }

    const jobSource = typeof body.source === 'string' && body.source ? body.source : 'chrome-extension';
    const shouldAutoApprove =
      isCliAutoApproveActive() || (jobSource.startsWith('mcp') && isMcpAutoApproveActive());

    const jobId = `job_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    const job: CommandJob = {
      id: jobId,
      command,
      cwd: targetCwd,
      source: jobSource,
      status: shouldAutoApprove ? 'running' : 'pending_approval',
      createdAt: new Date().toISOString(),
    };

    pushHistory(job);

    if (!shouldAutoApprove) {
      const decision = await waitForApproval(job);
      if (!decision.approved) {
        job.status = 'rejected';
        job.finishedAt = new Date().toISOString();
        job.error = decision.reason ?? 'Comando rechazado.';
        pushHistory(job);

        return {
          status: 403,
          payload: {
            id: job.id,
            ok: false,
            rejected: true,
            error: job.error,
            command: job.command,
            cwd: job.cwd,
            shell: shellInfo.label,
            exitCode: -1,
            stdout: '',
            stderr: job.error,
            timedOut: false,
            truncated: false,
            durationMs: 0,
            formattedForClaude: `Comando rechazado por el usuario:\n\`\`\`text\n${job.command}\n\`\`\``,
            timestamp: job.finishedAt,
          },
        };
      }
    }

    job.status = 'running';
    pushHistory(job);

    try {
      const result = await executeCommand(command, {
        cwd: targetCwd,
        timeoutMs: typeof body.timeoutMs === 'number' ? body.timeoutMs : config.timeoutMs,
      });

      totalExecuted += 1;
      job.status = result.exitCode === 0 && !result.timedOut ? 'completed' : 'failed';
      job.finishedAt = new Date().toISOString();
      job.exitCode = result.exitCode;
      job.durationMs = result.durationMs;
      job.stdout = result.stdout;
      job.stderr = result.stderr;
      job.timedOut = result.timedOut;
      job.formattedForClaude = result.formattedForClaude;
      pushHistory(job);

      return {
        status: 200,
        payload: {
          ...result,
          id: job.id,
          ok: result.exitCode === 0 && !result.timedOut,
          command: job.command,
          timestamp: job.finishedAt,
        },
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      job.status = 'failed';
      job.finishedAt = new Date().toISOString();
      job.error = message;
      pushHistory(job);

      return {
        status: 500,
        payload: {
          id: job.id,
          ok: false,
          command: job.command,
          cwd: job.cwd,
          shell: shellInfo.label,
          exitCode: -1,
          stdout: '',
          stderr: message,
          timedOut: false,
          truncated: false,
          durationMs: 0,
          formattedForClaude: '',
          error: message,
          timestamp: job.finishedAt,
        },
      };
    }
  }

  function approveJob(jobId: string): boolean {
    const entry = pendingMap.get(jobId);
    if (!entry) return false;
    entry.resolveDecision(true);
    return true;
  }

  function rejectJob(jobId: string, reason = 'Comando rechazado por el usuario en la terminal.'): boolean {
    const entry = pendingMap.get(jobId);
    if (!entry) return false;
    entry.resolveDecision(false, reason);
    return true;
  }

  function broadcastCliAutoApproveSync(): void {
    const active = isCliAutoApproveActive();
    broadcastWs({
      type: 'cli_auto_approve_sync',
      enabled: active,
      mode: active ? cliAutoApproveMode : 'none',
      expiresAt:
        cliAutoApproveExpiresAt !== null && Date.now() < cliAutoApproveExpiresAt
          ? new Date(cliAutoApproveExpiresAt).toISOString()
          : null,
    });
  }

  function setCliAutoApproveMode(nextMode: TimedAutoApproveMode): TimedAutoApproveMode {
    clearCliAutoApproveTimer();
    cliAutoApproveMode = nextMode;
    cliAutoApproveExpiresAt = null;

    const durationMap: Record<Exclude<TimedAutoApproveMode, 'none' | 'always'>, number> = {
      '10m': 10 * 60_000,
      '30m': 30 * 60_000,
      '1h': 60 * 60_000,
    };

    if (nextMode === '10m' || nextMode === '30m' || nextMode === '1h') {
      const ms = durationMap[nextMode];
      cliAutoApproveExpiresAt = Date.now() + ms;
      cliAutoApproveTimer = setTimeout(() => {
        cliAutoApproveTimer = null;
        cliAutoApproveMode = 'none';
        cliAutoApproveExpiresAt = null;
        broadcastCliAutoApproveSync();
        emit();
      }, ms);
    }

    if (nextMode !== 'none' && pendingMap.size > 0) {
      for (const entry of Array.from(pendingMap.values())) {
        entry.resolveDecision(true);
      }
    }

    broadcastCliAutoApproveSync();
    emit();
    return cliAutoApproveMode;
  }

  function setAutoApprove(enabled: boolean): boolean {
    setCliAutoApproveMode(enabled ? 'always' : 'none');
    return isCliAutoApproveActive();
  }

  function sendRemoteMessage(
    text: string,
    options?: { mode?: 'append' | 'replace'; autoSend?: boolean; prependProtocol?: boolean },
  ): { ok: boolean; id?: string; error?: string } {
    const clean = text.trim();
    if (!clean) return { ok: false, error: 'El mensaje está vacío.' };
    if (wsClients.size === 0) {
      return {
        ok: false,
        error: 'Extensión de Chrome no conectada por WebSocket. Abre https://claude.ai en Chrome.',
      };
    }

    const id = `rem_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    const entry: RemoteOutboxMessage = {
      id,
      text: clean,
      status: 'sending',
      createdAt: new Date().toISOString(),
    };
    pendingOutgoing.push(entry);
    if (pendingOutgoing.length > MAX_OUTGOING) {
      pendingOutgoing.splice(0, pendingOutgoing.length - MAX_OUTGOING);
    }

    const sent = broadcastWs({
      type: 'remote_send',
      id,
      text: clean,
      mode: options?.mode ?? 'replace',
      autoSend: options?.autoSend !== false,
      prependProtocol: Boolean(options?.prependProtocol),
    });

    if (!sent) {
      entry.status = 'failed';
      entry.error = 'No se pudo enviar al puente de Chrome.';
      emit();
      return { ok: false, id, error: entry.error };
    }

    emit();
    return { ok: true, id };
  }

  function sendRemotePrompt(): { ok: boolean; id?: string; error?: string } {
    if (wsClients.size === 0) {
      return {
        ok: false,
        error: 'Extensión de Chrome no conectada. Abre https://claude.ai primero.',
      };
    }
    const id = `rem_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    const sent = broadcastWs({
      type: 'remote_send_prompt',
      id,
    });
    if (!sent) {
      return { ok: false, id, error: 'No se pudo solicitar el envío del protocolo CTM.' };
    }
    return { ok: true, id };
  }

  function sendRemoteDockAction(
    action: 'approve' | 'reject' | 'pause' | 'reset' | 'resume',
    itemId?: string,
  ): boolean {
    return broadcastWs({
      type: 'remote_dock_action',
      action,
      itemId: itemId ?? null,
    });
  }

  function requestRemoteSync(): void {
    broadcastWs({ type: 'remote_request_sync' });
  }

  async function waitForClaudeReplyFromMcp(
    baseAssistantCount: number,
    baseLastId: string | null,
    timeoutMs: number,
  ): Promise<{ ok: boolean; reply?: string; error?: string }> {
    const clampedTimeout = Math.min(180_000, Math.max(5_000, timeoutMs));
    const deadline = Date.now() + clampedTimeout;
    let sawNewOrStreaming = false;
    let settledAt = 0;

    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 350));
      const rs = remoteState;
      if (!rs) continue;

      const assistants = rs.messages.filter((m) => m.role === 'assistant');
      const lastAssistant = assistants[assistants.length - 1] ?? null;
      const hasNew =
        assistants.length > baseAssistantCount ||
        Boolean(lastAssistant && lastAssistant.id !== baseLastId);

      if (rs.streaming || hasNew) {
        sawNewOrStreaming = true;
      }

      const runningCmd = history.some((j) => j.status === 'running' || j.status === 'pending_approval');

      if (sawNewOrStreaming && !rs.streaming && !runningCmd && lastAssistant && lastAssistant.text.trim()) {
        if (!settledAt) {
          settledAt = Date.now();
        } else if (Date.now() - settledAt >= 1200) {
          return { ok: true, reply: lastAssistant.text.trim() };
        }
      } else {
        settledAt = 0;
      }
    }

    const fallbackAssistants = (remoteState?.messages ?? []).filter((m) => m.role === 'assistant');
    const last = fallbackAssistants[fallbackAssistants.length - 1];
    if (sawNewOrStreaming && last?.text.trim()) {
      return { ok: true, reply: last.text.trim() };
    }
    return { ok: false, error: 'Tiempo de espera agotado esperando la respuesta de Claude.' };
  }

  const mcpBridge: McpExecutionBridge = {
    getSnapshot,
    async executeCommandFromMcp(params) {
      const { payload } = await executeManagedCommand({
        command: params.command,
        cwd: params.cwd,
        timeoutMs: params.timeoutMs,
        source: params.source,
      });
      return payload;
    },
    async sendTaskToClaude(params) {
      const prevAssistants = (remoteState?.messages ?? []).filter((m) => m.role === 'assistant');
      const baseCount = prevAssistants.length;
      const baseLastId = prevAssistants[prevAssistants.length - 1]?.id ?? null;

      const sent = sendRemoteMessage(params.message, { mode: 'replace', autoSend: true });
      if (!sent.ok) {
        return { ok: false, sent: false, error: sent.error };
      }

      if (!params.waitForReply) {
        return { ok: true, sent: true };
      }

      const waited = await waitForClaudeReplyFromMcp(
        baseCount,
        baseLastId,
        params.timeoutMs ?? 60_000,
      );
      return {
        ok: waited.ok,
        sent: true,
        reply: waited.reply,
        error: waited.error,
      };
    },
    sendCtmProtocol() {
      return sendRemotePrompt();
    },
    async recordTask(params) {
      const task: McpTaskItem = {
        id: `task_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`,
        title: params.title,
        instructions: params.instructions,
        command: params.command,
        status: params.executeNow || params.sendToClaude ? 'running' : 'queued',
        createdAt: new Date().toISOString(),
      };
      mcpTasks.unshift(task);
      if (mcpTasks.length > MAX_MCP_TASKS) {
        mcpTasks.length = MAX_MCP_TASKS;
      }
      emit();

      if (params.executeNow && params.command) {
        const { payload } = await executeManagedCommand({
          command: params.command,
          source: 'mcp-task',
        });
        task.status = payload.ok ? 'completed' : 'failed';
        task.finishedAt = new Date().toISOString();
        task.result = payload.ok
          ? (payload.stdout || '(sin salida)').slice(0, 800)
          : payload.error || payload.stderr || `exit ${payload.exitCode}`;
        emit();
        return { ...task };
      }

      if (params.sendToClaude) {
        const composed = `Tarea desde agente externo MCP: **${params.title}**\n\n${params.instructions}${
          params.command ? `\n\nComando sugerido:\n\`\`\`\n${params.command}\n\`\`\`` : ''
        }`;
        const sent = sendRemoteMessage(composed, { mode: 'replace', autoSend: true });
        task.status = sent.ok ? 'completed' : 'failed';
        task.finishedAt = new Date().toISOString();
        task.result = sent.ok ? 'Enviada al chat abierto de Claude.' : sent.error;
        emit();
        return { ...task };
      }

      return { ...task };
    },
    async delegateToAcpAgent(params) {
      return await acpAgent.delegateTask({
        prompt: params.prompt,
        source: 'mcp',
        maxToolCalls: params.maxToolCalls,
        stallTimeoutMs: params.stallTimeoutMs,
        autoApprovePermissions: isMcpAutoApproveActive(),
      });
    },
    logToolStart(tool, transport, summary) {
      const id = `mcp_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
      mcpCallCount += 1;
      mcpEvents.unshift({
        id,
        tool,
        transport,
        summary,
        status: 'running',
        createdAt: new Date().toISOString(),
      });
      if (mcpEvents.length > MAX_MCP_EVENTS) {
        mcpEvents.length = MAX_MCP_EVENTS;
      }
      emit();
      return id;
    },
    logToolFinish(eventId, ok, durationMs, error) {
      const ev = mcpEvents.find((e) => e.id === eventId);
      if (ev) {
        ev.status = ok ? 'ok' : 'error';
        ev.durationMs = durationMs;
        if (error) ev.error = error;
        emit();
      }
    },
  };

  const server = Bun.serve<WsClientData>({
    hostname: config.host,
    port: config.port,
    websocket: {
      open(ws) {
        wsClients.add(ws);
        lastExtensionSeenAt = new Date().toISOString();
        if (isExtensionOrigin(ws.data.origin)) {
          pairedOrigin = ws.data.origin;
        }
        try {
          ws.send(JSON.stringify({ type: 'remote_request_sync' }));
          const cliActive = isCliAutoApproveActive();
          ws.send(
            JSON.stringify({
              type: 'cli_auto_approve_sync',
              enabled: cliActive,
              mode: cliActive ? cliAutoApproveMode : 'none',
              expiresAt:
                cliAutoApproveExpiresAt !== null && Date.now() < cliAutoApproveExpiresAt
                  ? new Date(cliAutoApproveExpiresAt).toISOString()
                  : null,
            }),
          );
        } catch {
          // Ignorar
        }
        emit();
      },
      message(ws, raw) {
        lastExtensionSeenAt = new Date().toISOString();
        const text = typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8');
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }

        if (msg.type === 'ping') {
          try {
            ws.send(JSON.stringify({ type: 'pong', ts: Date.now() }));
          } catch {
            // Ignorar
          }
          return;
        }

        if (msg.type === 'remote_claude_state') {
          const parsed = sanitizeRemoteState(msg.state);
          if (parsed) {
            applyRemoteState(parsed);
          }
          return;
        }

        if (msg.type === 'remote_send_ack') {
          const id = typeof msg.id === 'string' ? msg.id : '';
          const entry = pendingOutgoing.find((item) => item.id === id);
          if (entry) {
            if (msg.ok && msg.sent) {
              entry.status = 'sent';
              entry.error = undefined;
            } else {
              entry.status = 'failed';
              entry.error =
                typeof msg.error === 'string' && msg.error
                  ? msg.error
                  : 'No se pudo enviar el mensaje a Claude.';
            }
            emit();
          }
        }
      },
      close(ws) {
        wsClients.delete(ws);
        if (wsClients.size === 0 && remoteState) {
          remoteState = {
            ...remoteState,
            connected: false,
            claudeReady: false,
            streaming: false,
            updatedAt: new Date().toISOString(),
          };
        }
        emit();
      },
    },
    async fetch(req: Request, srv): Promise<Response | undefined> {
      const url = new URL(req.url);
      const origin = req.headers.get('origin');

      if (origin && !isAllowedOrigin(origin)) {
        return jsonResponse(
          { ok: false, error: 'Origen no permitido por el servidor local.' },
          null,
          403,
        );
      }

      if (req.method === 'OPTIONS') {
        return new Response(null, {
          status: 204,
          headers: buildCorsHeaders(origin),
        });
      }

      const providedToken = extractToken(req, url);
      const authValid = safeTokenEquals(config.token, providedToken);

      if (req.method === 'GET' && url.pathname === '/api/ws') {
        if (!authValid) {
          return jsonResponse(
            { ok: false, error: 'Token inválido para WebSocket.' },
            origin,
            401,
          );
        }
        const upgraded = srv.upgrade(req, {
          data: {
            origin,
            connectedAt: new Date().toISOString(),
          },
        });
        if (upgraded) return undefined;
        return jsonResponse({ ok: false, error: 'No se pudo iniciar WebSocket.' }, origin, 400);
      }

      if (req.method === 'GET' && url.pathname === '/api/health') {
        if (isExtensionOrigin(origin) || authValid) {
          lastExtensionSeenAt = new Date().toISOString();
          emit();
        }

        const acpSnap = acpAgent.getSnapshot();
        const payload: HealthResponse = {
          ok: true,
          app: APP_NAME,
          version: APP_VERSION,
          host: config.host,
          port: config.port,
          hostname: hostname(),
          platform: process.platform,
          arch: process.arch,
          shell: shellInfo.label,
          cwd: config.cwd,
          autoApprove: isCliAutoApproveActive(),
          autoPair: config.autoPair,
          pendingCount: pendingMap.size,
          authValid,
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
          acpAvailable: acpSnap.availablePresets.length > 0,
          acpConnected: acpSnap.status !== 'disconnected' && acpSnap.status !== 'error',
          acpAgentName: acpSnap.agentName || acpSnap.availablePresets[0] || null,
          acpModel: acpSnap.currentModel || null,
          acpPresets: acpSnap.availablePresets,
        };
        return jsonResponse(payload, origin, 200);
      }

      if (req.method === 'POST' && url.pathname === '/api/pair') {
        if (!config.autoPair) {
          return jsonResponse(
            {
              ok: false,
              error: 'Auto-vinculación desactivada (--strict-token). Ingresa el token manualmente.',
            },
            origin,
            403,
          );
        }

        if (!isExtensionOrigin(origin)) {
          return jsonResponse(
            {
              ok: false,
              error: 'Solo una extensión local de navegador puede auto-vincularse.',
            },
            origin,
            403,
          );
        }

        pairedOrigin = origin;
        lastExtensionSeenAt = new Date().toISOString();
        emit();

        return jsonResponse(
          {
            ok: true,
            app: APP_NAME,
            version: APP_VERSION,
            port: config.port,
            token: config.token,
            autoApprove: isCliAutoApproveActive(),
            shell: shellInfo.label,
            cwd: config.cwd,
            platform: process.platform,
            arch: process.arch,
          },
          origin,
          200,
        );
      }

      // Endpoint MCP (Streamable HTTP JSON-RPC 2.0)
      if (url.pathname === '/mcp') {
        if (!mcpEnabled) {
          return jsonResponse(
            {
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32000,
                message: 'El servidor MCP está pausado en ClaudToMachine. Actívalo en la Opción 4 (Modo MCP).',
              },
            },
            origin,
            503,
          );
        }

        if (mcpRequireAuth && !authValid) {
          return jsonResponse(
            {
              jsonrpc: '2.0',
              id: null,
              error: {
                code: -32001,
                message: 'Token Bearer inválido o ausente para /mcp.',
              },
            },
            origin,
            401,
          );
        }

        if (req.method !== 'POST') {
          return jsonResponse(
            {
              ok: true,
              protocol: 'MCP JSON-RPC 2.0',
              endpoint: `http://${config.host}:${config.port}/mcp`,
              hint: 'Envía solicitudes JSON-RPC 2.0 vía POST o usa "claudtomachine mcp" por stdio.',
            },
            origin,
            200,
          );
        }

        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return jsonResponse(
            { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'JSON inválido.' } },
            origin,
            400,
          );
        }

        const transportHeader = req.headers.get('x-ctm-mcp-transport');
        const transport = transportHeader === 'stdio' ? 'stdio' : 'http';
        const rpcResponse = await handleMcpJsonRpcRequest(body, mcpBridge, transport);
        if (rpcResponse === null) {
          return new Response(null, { status: 202, headers: buildCorsHeaders(origin) });
        }
        return jsonResponse(rpcResponse, origin, 200);
      }

      if (!authValid) {
        return jsonResponse(
          {
            ok: false,
            error: 'Token de sesión inválido o ausente. Reconecta la extensión o copia el token.',
          },
          origin,
          401,
        );
      }

      lastExtensionSeenAt = new Date().toISOString();
      if (isExtensionOrigin(origin)) {
        pairedOrigin = origin;
      }

      if (req.method === 'POST' && url.pathname === '/api/remote/state') {
        let body: unknown;
        try {
          body = await req.json();
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }
        const parsed = sanitizeRemoteState(body);
        if (!parsed) {
          return jsonResponse({ ok: false, error: 'Estado remoto inválido.' }, origin, 400);
        }
        applyRemoteState(parsed);
        return jsonResponse({ ok: true }, origin, 200);
      }

      if (req.method === 'POST' && url.pathname === '/api/config') {
        let body: { autoApprove?: boolean };
        try {
          body = (await req.json()) as { autoApprove?: boolean };
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }

        if (typeof body.autoApprove === 'boolean') {
          setAutoApprove(body.autoApprove);
        }

        return jsonResponse(
          {
            ok: true,
            autoApprove: isCliAutoApproveActive(),
            pendingCount: pendingMap.size,
          },
          origin,
          200,
        );
      }

      if (req.method === 'GET' && url.pathname === '/api/history') {
        return jsonResponse(
          {
            ok: true,
            history: history.slice(0, 20),
          },
          origin,
          200,
        );
      }

      if (req.method === 'GET' && url.pathname === '/api/agent/status') {
        return jsonResponse({ ok: true, acp: acpAgent.getSnapshot() }, origin, 200);
      }

      if (req.method === 'POST' && url.pathname === '/api/agent/connect') {
        let body: { preset?: string; customCommand?: string; cwd?: string } = {};
        try {
          body = (await req.json()) as { preset?: string; customCommand?: string; cwd?: string };
        } catch {
          body = {};
        }
        const res = await acpAgent.connect(body);
        return jsonResponse({ ...res, acp: acpAgent.getSnapshot() }, origin, res.ok ? 200 : 500);
      }

      if (req.method === 'POST' && url.pathname === '/api/agent/disconnect') {
        acpAgent.disconnect();
        return jsonResponse({ ok: true, acp: acpAgent.getSnapshot() }, origin, 200);
      }

      if (req.method === 'POST' && url.pathname === '/api/agent/permission') {
        let body: { optionId?: string; action?: string };
        try {
          body = (await req.json()) as { optionId?: string; action?: string };
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }
        const choice = body.optionId || body.action || '';
        const ok = choice ? acpAgent.respondPermission(choice) : false;
        return jsonResponse({ ok, acp: acpAgent.getSnapshot() }, origin, ok ? 200 : 400);
      }

      if (req.method === 'POST' && url.pathname === '/api/agent/cancel') {
        acpAgent.cancelActiveTask('Cancelado vía API local.');
        return jsonResponse({ ok: true, acp: acpAgent.getSnapshot() }, origin, 200);
      }

      if (req.method === 'POST' && url.pathname === '/api/agent/delegate') {
        let body: {
          prompt?: string;
          source?: string;
          maxToolCalls?: number;
          stallTimeoutMs?: number;
        };
        try {
          body = (await req.json()) as {
            prompt?: string;
            source?: string;
            maxToolCalls?: number;
            stallTimeoutMs?: number;
          };
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }

        const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
        if (!prompt) {
          return jsonResponse({ ok: false, error: 'El campo "prompt" no puede estar vacío.' }, origin, 400);
        }

        const result = await acpAgent.delegateTask({
          prompt,
          source: typeof body.source === 'string' && body.source ? body.source : 'chrome-extension',
          maxToolCalls: typeof body.maxToolCalls === 'number' ? body.maxToolCalls : undefined,
          stallTimeoutMs: typeof body.stallTimeoutMs === 'number' ? body.stallTimeoutMs : undefined,
        });
        return jsonResponse(result, origin, result.ok ? 200 : 200);
      }

      if (req.method === 'POST' && url.pathname === '/api/execute') {
        let body: ExecuteRequest;
        try {
          body = (await req.json()) as ExecuteRequest;
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }

        const { status, payload } = await executeManagedCommand(body);
        return jsonResponse(payload, origin, status);
      }

      return jsonResponse({ ok: false, error: `Ruta no encontrada: ${url.pathname}` }, origin, 404);
    },
  });

  ensureAcpSubscription();

  writeActiveSession({
    host: config.host,
    port: config.port,
    token: config.token,
    cwd: config.cwd,
    pid: process.pid,
  });

  return {
    server,
    acp: acpAgent,
    getSnapshot,
    subscribe(listener) {
      listeners.add(listener);
      listener(getSnapshot());
      return () => {
        listeners.delete(listener);
      };
    },
    approveJob,
    rejectJob,
    setAutoApprove,
    setCliAutoApproveMode,
    toggleAutoApprove() {
      return setAutoApprove(!isCliAutoApproveActive());
    },
    clearHistory() {
      history.length = 0;
      emit();
    },
    sendRemoteMessage,
    sendRemotePrompt,
    sendRemoteDockAction,
    requestRemoteSync,
    clearRemoteOutgoing() {
      pendingOutgoing.length = 0;
      emit();
    },
    setMcpEnabled(enabled: boolean) {
      mcpEnabled = Boolean(enabled);
      emit();
      return mcpEnabled;
    },
    toggleMcpEnabled() {
      mcpEnabled = !mcpEnabled;
      emit();
      return mcpEnabled;
    },
    toggleMcpRequireAuth() {
      mcpRequireAuth = !mcpRequireAuth;
      emit();
      return mcpRequireAuth;
    },
    setMcpAutoApproveMode,
    clearMcpHistory() {
      mcpEvents.length = 0;
      mcpTasks.length = 0;
      emit();
    },
    stop() {
      clearCliAutoApproveTimer();
      clearMcpAutoApproveTimer();
      acpAgent.disconnect();
      clearActiveSession(process.pid);
      for (const entry of pendingMap.values()) {
        clearTimeout(entry.timer);
        entry.resolveDecision(false, 'Servidor detenido por el usuario.');
      }
      pendingMap.clear();
      for (const ws of Array.from(wsClients)) {
        try {
          ws.close();
        } catch {
          // Ignorar
        }
      }
      wsClients.clear();
      server.stop(true);
    },
  };
}
