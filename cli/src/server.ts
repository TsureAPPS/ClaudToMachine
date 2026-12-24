import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import type { ServerWebSocket } from 'bun';
import { createAcpAgentManager, type AcpAgentController } from './acp-client.ts';
import { detectShell, executeCommand } from './executor.ts';
import { handleMcpJsonRpcRequest, type McpExecutionBridge } from './mcp.ts';
import { clearActiveSession, writeActiveSession } from './session-store.ts';
import { createSkillsManager, type SkillsController } from './skills.ts';
import { UsageCalibrationManager } from './usage-calibration.ts';
import {
  APP_NAME,
  APP_VERSION,
  type AutoRotateStatusInfo,
  type BridgeSnapshot,
  type ClaudeEffortOption,
  type ClaudeModelOption,
  type ClaudeModelsState,
  type ClaudeRateLimitInfo,
  type ClaudeSessionTarget,
  type CommandJob,
  type ExecuteRequest,
  type ExecuteResponse,
  type HealthResponse,
  type McpAutoApproveMode,
  type McpTaskItem,
  type McpToolCallEvent,
  type RemoteClaudeMessage,
  type RemoteClaudeState,
  type RemoteOutboxMessage,
  type SavedClaudeAccount,
  type ServerConfig,
  type TimedAutoApproveMode,
  type UsageCalibrationSnapshot,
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
  connId: string;
  browserIndex: number;
  origin: string | null;
  connectedAt: string;
}

interface RawBrowserTabSummary {
  tabId: number;
  windowId: number;
  convId: string | null;
  convTitle: string;
  currentModel: string | null;
  currentEffort: string | null;
  rateLimit: ClaudeRateLimitInfo | null;
  url: string;
  claudeReady: boolean;
  streaming: boolean;
  activeInBrowser: boolean;
  messageCount: number;
}

interface BrowserClientState {
  ws: ServerWebSocket<WsClientData>;
  connId: string;
  browserIndex: number;
  clientId: string;
  browserBaseLabel: string;
  activeTabId: number | null;
  tabs: RawBrowserTabSummary[];
  savedAccounts: SavedClaudeAccount[];
  autoRotateAccount: boolean;
  lastState: RemoteClaudeState | null;
  updatedAt: string;
}

export interface BridgeController {
  readonly server: ReturnType<typeof Bun.serve<WsClientData>>;
  readonly acp: AcpAgentController;
  readonly skills: SkillsController;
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
  listClaudeModels(scope?: 'all' | 'models' | 'efforts'): Promise<{
    ok: boolean;
    currentModel?: string | null;
    currentModelName?: string | null;
    currentEffort?: string | null;
    models?: ClaudeModelOption[];
    efforts?: ClaudeEffortOption[];
    lockedCount?: number;
    error?: string;
  }>;
  selectClaudeModel(params: {
    modelId?: string;
    modelName?: string;
    effort?: string;
  }): Promise<{
    ok: boolean;
    currentModel?: string | null;
    currentModelName?: string | null;
    currentEffort?: string | null;
    selectedName?: string;
    selectedEffort?: string;
    error?: string;
  }>;
  selectClaudeSession(sessionKey: string): {
    ok: boolean;
    session?: ClaudeSessionTarget;
    error?: string;
  };
  transferChatToSession(
    targetSessionKey: string,
    options?: {
      sourceSessionKey?: string;
      autoSend?: boolean;
      includeProtocol?: boolean;
    },
  ): Promise<{
    ok: boolean;
    sourceSession?: ClaudeSessionTarget;
    targetSession?: ClaudeSessionTarget;
    messageCount?: number;
    markdownLength?: number;
    autoSent?: boolean;
    error?: string;
  }>;
  switchClaudeAccount(
    accountId: string,
    options?: {
      transferCurrentChat?: boolean;
      autoSend?: boolean;
    },
  ): Promise<{
    ok: boolean;
    account?: SavedClaudeAccount | null;
    transferred?: boolean;
    transferError?: string;
    messageCount?: number;
    error?: string;
  }>;
  setAutoRotateAccount(enabled: boolean): boolean;
  resetUsageCalibration(): UsageCalibrationSnapshot;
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

function sanitizeRateLimit(raw: unknown): ClaudeRateLimitInfo | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  if (!r.reached) return null;
  return {
    reached: true,
    message:
      typeof r.message === 'string' && r.message.trim()
        ? r.message.trim().slice(0, 220)
        : 'Cuota de Claude agotada.',
    resetTime:
      typeof r.resetTime === 'string' && r.resetTime.trim() ? r.resetTime.trim() : null,
  };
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

  let usageStats: RemoteClaudeState['usageStats'] = null;
  if (src.usageStats && typeof src.usageStats === 'object') {
    const u = src.usageStats as Record<string, unknown>;
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
    usageStats = {
      totalMessages: num(u.totalMessages),
      humanTurns: num(u.humanTurns),
      assistantTurns: num(u.assistantTurns),
      totalChars: num(u.totalChars),
      totalWords: num(u.totalWords),
      contextTokens: num(u.contextTokens),
      cumulativeTokens: num(u.cumulativeTokens),
      avgDivisor: typeof u.avgDivisor === 'number' && u.avgDivisor > 0 ? u.avgDivisor : 3.5,
    };
  }

  return {
    connected: Boolean(src.connected),
    claudeReady: Boolean(src.claudeReady),
    convId: typeof src.convId === 'string' ? src.convId : null,
    convTitle: typeof src.convTitle === 'string' && src.convTitle.trim() ? src.convTitle.trim() : 'Claude',
    currentModel: typeof src.currentModel === 'string' && src.currentModel.trim() ? src.currentModel.trim() : null,
    currentEffort: typeof src.currentEffort === 'string' && src.currentEffort.trim() ? src.currentEffort.trim() : null,
    usageStats,
    rateLimit: sanitizeRateLimit(src.rateLimit),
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
  const browserClients = new Map<ServerWebSocket<WsClientData>, BrowserClientState>();
  let nextBrowserIndex = 1;
  let activeSessionKey: string | null = null;
  let remoteState: RemoteClaudeState | null = null;
  let autoRotateEvent: AutoRotateStatusInfo | null = null;
  const claudeModels: ClaudeModelsState = {
    loading: false,
    currentModel: null,
    currentModelName: null,
    currentEffort: null,
    models: [],
    efforts: [],
    lockedCount: 0,
    error: null,
    updatedAt: null,
  };
  const pendingModelRequests = new Map<
    string,
    { resolve: (payload: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const pendingSendAcks = new Map<
    string,
    { resolve: (payload: Record<string, unknown>) => void; timer: ReturnType<typeof setTimeout> }
  >();
  const pendingOutgoing: RemoteOutboxMessage[] = [];
  const mcpEvents: McpToolCallEvent[] = [];
  const mcpTasks: McpTaskItem[] = [];
  const acpAgent = createAcpAgentManager(config.cwd);
  const skillsManager = createSkillsManager(config.cwd);
  const usageCalibration = new UsageCalibrationManager();

  function sanitizeBrowserTabs(raw: unknown): RawBrowserTabSummary[] {
    if (!Array.isArray(raw)) return [];
    const out: RawBrowserTabSummary[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const tabId = typeof obj.tabId === 'number' && Number.isFinite(obj.tabId) ? obj.tabId : 0;
      if (tabId <= 0) continue;
      out.push({
        tabId,
        windowId: typeof obj.windowId === 'number' && Number.isFinite(obj.windowId) ? obj.windowId : 0,
        convId: typeof obj.convId === 'string' && obj.convId.trim() ? obj.convId.trim() : null,
        convTitle:
          typeof obj.convTitle === 'string' && obj.convTitle.trim()
            ? obj.convTitle.trim()
            : 'Chat de Claude',
        currentModel:
          typeof obj.currentModel === 'string' && obj.currentModel.trim()
            ? obj.currentModel.trim()
            : null,
        currentEffort:
          typeof obj.currentEffort === 'string' && obj.currentEffort.trim()
            ? obj.currentEffort.trim()
            : null,
        rateLimit: sanitizeRateLimit(obj.rateLimit),
        url: typeof obj.url === 'string' ? obj.url : '',
        claudeReady: Boolean(obj.claudeReady),
        streaming: Boolean(obj.streaming),
        activeInBrowser: Boolean(obj.activeInBrowser),
        messageCount:
          typeof obj.messageCount === 'number' && Number.isFinite(obj.messageCount)
            ? obj.messageCount
            : 0,
      });
    }
    return out;
  }

  function buildClaudeSessions(): ClaudeSessionTarget[] {
    const clients = Array.from(browserClients.values());
    const multiBrowser = clients.length > 1;
    const sessions: ClaudeSessionTarget[] = [];

    for (const client of clients) {
      const label = multiBrowser
        ? `${client.browserBaseLabel} #${client.browserIndex}`
        : client.browserBaseLabel;

      if (client.tabs.length > 0) {
        for (const tab of client.tabs) {
          sessions.push({
            sessionKey: `${client.clientId}:${tab.tabId}`,
            clientId: client.clientId,
            browserLabel: label,
            tabId: tab.tabId,
            windowId: tab.windowId,
            convId: tab.convId,
            convTitle: tab.convTitle,
            currentModel: tab.currentModel,
            currentEffort: tab.currentEffort,
            rateLimit: tab.rateLimit,
            url: tab.url,
            claudeReady: tab.claudeReady,
            streaming: tab.streaming,
            activeInBrowser: tab.activeInBrowser,
            messageCount: tab.messageCount,
            updatedAt: client.updatedAt,
          });
        }
      } else if (client.lastState && client.lastState.connected) {
        const tabId = client.activeTabId ?? 0;
        sessions.push({
          sessionKey: `${client.clientId}:${tabId}`,
          clientId: client.clientId,
          browserLabel: label,
          tabId,
          windowId: 0,
          convId: client.lastState.convId,
          convTitle: client.lastState.convTitle,
          currentModel: client.lastState.currentModel ?? null,
          currentEffort: client.lastState.currentEffort ?? null,
          rateLimit: client.lastState.rateLimit ?? null,
          url: client.lastState.url,
          claudeReady: client.lastState.claudeReady,
          streaming: client.lastState.streaming,
          activeInBrowser: true,
          messageCount: client.lastState.messages.length,
          updatedAt: client.updatedAt,
        });
      }
    }

    return sessions;
  }

  function findClientAndSession(
    sessionKey?: string | null,
  ): { client: BrowserClientState; session: ClaudeSessionTarget } | null {
    const sessions = buildClaudeSessions();
    if (sessions.length === 0) return null;

    let target: ClaudeSessionTarget | undefined;
    if (sessionKey) {
      target = sessions.find((s) => s.sessionKey === sessionKey);
    }
    if (!target && activeSessionKey) {
      target = sessions.find((s) => s.sessionKey === activeSessionKey);
    }
    if (!target) {
      target = sessions.find((s) => s.claudeReady) ?? sessions[0];
      if (target) {
        activeSessionKey = target.sessionKey;
      }
    }
    if (!target) return null;

    const client = Array.from(browserClients.values()).find((c) => c.clientId === target!.clientId);
    if (!client) return null;
    return { client, session: target };
  }

  function sendToTargetWs(
    payload: Record<string, unknown>,
    explicitSessionKey?: string | null,
  ): boolean {
    const resolved = findClientAndSession(explicitSessionKey);
    if (resolved) {
      const enriched =
        resolved.session.tabId > 0 && payload.targetTabId === undefined
          ? { ...payload, targetTabId: resolved.session.tabId }
          : payload;
      try {
        resolved.client.ws.send(JSON.stringify(enriched));
        return true;
      } catch {
        wsClients.delete(resolved.client.ws);
        browserClients.delete(resolved.client.ws);
      }
    }
    return broadcastWs(payload);
  }

  function sanitizeSavedAccounts(raw: unknown): SavedClaudeAccount[] {
    if (!Array.isArray(raw)) return [];
    const out: SavedClaudeAccount[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      if (!id) continue;
      out.push({
        id,
        label:
          typeof obj.label === 'string' && obj.label.trim() ? obj.label.trim() : 'Cuenta Claude',
        plan: typeof obj.plan === 'string' ? obj.plan.trim() : '',
        cookieCount:
          typeof obj.cookieCount === 'number' && Number.isFinite(obj.cookieCount)
            ? obj.cookieCount
            : 0,
        isActive: Boolean(obj.isActive),
        rateLimited: Boolean(obj.rateLimited),
        rateLimitReset:
          typeof obj.rateLimitReset === 'string' && obj.rateLimitReset.trim()
            ? obj.rateLimitReset.trim()
            : null,
        rateLimitedUntil:
          typeof obj.rateLimitedUntil === 'string' && obj.rateLimitedUntil.trim()
            ? obj.rateLimitedUntil.trim()
            : null,
        savedAt: typeof obj.savedAt === 'string' ? obj.savedAt : '',
      });
    }
    return out;
  }

  function getActiveSavedAccounts(): SavedClaudeAccount[] {
    const resolved = findClientAndSession(activeSessionKey);
    if (resolved) return resolved.client.savedAccounts.map((a) => ({ ...a }));
    const firstClient = Array.from(browserClients.values())[0];
    return firstClient ? firstClient.savedAccounts.map((a) => ({ ...a })) : [];
  }

  function getActiveAutoRotateEnabled(): boolean {
    const resolved = findClientAndSession(activeSessionKey);
    if (resolved) return resolved.client.autoRotateAccount;
    const firstClient = Array.from(browserClients.values())[0];
    return firstClient ? firstClient.autoRotateAccount : true;
  }

  function getSnapshot(): BridgeSnapshot {
    const cliAutoActive = isCliAutoApproveActive();
    const sessions = buildClaudeSessions();
    if (activeSessionKey && !sessions.some((s) => s.sessionKey === activeSessionKey)) {
      const fallback = sessions.find((s) => s.claudeReady) ?? sessions[0] ?? null;
      activeSessionKey = fallback?.sessionKey ?? null;
    } else if (!activeSessionKey && sessions.length > 0) {
      activeSessionKey = (sessions.find((s) => s.claudeReady) ?? sessions[0])!.sessionKey;
    }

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
      claudeSessions: sessions,
      activeSessionKey,
      savedAccounts: getActiveSavedAccounts(),
      autoRotateAccount: getActiveAutoRotateEnabled(),
      autoRotateEvent: autoRotateEvent ? { ...autoRotateEvent } : null,
      usageCalibration: usageCalibration.getSnapshot(),
      claudeModels: {
        ...claudeModels,
        models: claudeModels.models.map((m) => ({ ...m })),
        efforts: claudeModels.efforts.map((e) => ({ ...e })),
      },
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
      skills: skillsManager.getSnapshot(),
    };
  }

  let acpSubscribed = false;
  function ensureAcpSubscription(): void {
    if (acpSubscribed) return;
    acpSubscribed = true;
    acpAgent.subscribe(() => {
      emit();
    });
    skillsManager.subscribe(() => {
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

  function pushUsageCalibrationToWs(targetWs?: ServerWebSocket<WsClientData>): void {
    const cal = usageCalibration.getSnapshot();
    const payload = {
      type: 'remote_usage_calibration',
      calibration: {
        planBucket: cal.planBucket,
        estimatedWeightedLimit: cal.estimatedWeightedLimit,
        sampleCount: cal.sampleCount,
        calibrated: cal.calibrated,
        confidence: cal.confidence,
        lastSampleWeighted: cal.lastSampleWeighted,
        currentConvCleanEligible: cal.currentConvCleanEligible,
      },
    };
    if (targetWs) {
      try {
        targetWs.send(JSON.stringify(payload));
      } catch {
        // Ignorar
      }
      return;
    }
    broadcastWs(payload);
  }

  function applyRemoteState(next: RemoteClaudeState): void {
    remoteState = next;
    lastExtensionSeenAt = new Date().toISOString();
    pruneMirroredOutgoing(next);
    const activeAcc = getActiveSavedAccounts().find((a) => a.isActive) ?? null;
    const calRes = usageCalibration.observeRemoteState({
      state: next,
      activeAccount: activeAcc,
      sessionKey: activeSessionKey,
    });
    if (calRes.recordedSample || calRes.eligibilityChanged) {
      pushUsageCalibrationToWs();
    }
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

    const sent = sendToTargetWs({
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

    // Marcar sesión como elegible para calibración real de cuota SOLO si empezó vacía (0 mensajes) desde la terminal
    const activeAcc = getActiveSavedAccounts().find((a) => a.isActive) ?? null;
    const markedClean = usageCalibration.markTerminalPromptSent({
      currentState: remoteState,
      activeAccount: activeAcc,
      sessionKey: activeSessionKey,
    });
    if (markedClean) {
      pushUsageCalibrationToWs();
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
    const sent = sendToTargetWs({
      type: 'remote_send_prompt',
      id,
    });
    if (!sent) {
      return { ok: false, id, error: 'No se pudo solicitar el envío del protocolo CTM.' };
    }
    return { ok: true, id };
  }

  function selectClaudeSession(sessionKey: string): {
    ok: boolean;
    session?: ClaudeSessionTarget;
    error?: string;
  } {
    usageCalibration.clearPendingCleanLaunch();
    const sessions = buildClaudeSessions();
    const target = sessions.find((s) => s.sessionKey === sessionKey);
    if (!target) {
      return { ok: false, error: `Sesión no encontrada o desconectada: ${sessionKey}` };
    }
    const client = Array.from(browserClients.values()).find((c) => c.clientId === target.clientId);
    if (!client) {
      return { ok: false, error: 'El navegador de esa sesión ya no está conectado.' };
    }

    activeSessionKey = target.sessionKey;

    // Si el cliente ya tenía cargada esa misma pestaña, reflejar su último estado al instante
    if (client.activeTabId === target.tabId && client.lastState) {
      remoteState = client.lastState;
    } else {
      remoteState = {
        connected: true,
        claudeReady: target.claudeReady,
        convId: target.convId,
        convTitle: target.convTitle,
        currentModel: target.currentModel,
        currentEffort: target.currentEffort,
        url: target.url,
        streaming: target.streaming,
        messages: [],
        pendingConfirm: null,
        chainPausedReason: null,
        chainSteps: 0,
        maxChainSteps: 5,
        updatedAt: new Date().toISOString(),
      };
    }

    claudeModels.currentModel = target.currentModel;
    claudeModels.currentEffort = target.currentEffort;

    try {
      client.ws.send(
        JSON.stringify({
          type: 'remote_select_tab',
          tabId: target.tabId,
        }),
      );
    } catch {
      return { ok: false, error: 'No se pudo comunicar el cambio de pestaña al navegador.' };
    }

    emit();
    return { ok: true, session: target };
  }

  function fetchTranscriptFromSession(
    client: BrowserClientState,
    tabId: number,
  ): Promise<{
    ok: boolean;
    convTitle: string;
    url: string;
    currentModel: string | null;
    messages: RemoteClaudeMessage[];
    error?: string;
  }> {
    const id = `tr_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        pendingModelRequests.delete(id);
        // Fallback al estado en memoria si es la pestaña activa del cliente
        if (client.activeTabId === tabId && client.lastState) {
          resolvePromise({
            ok: true,
            convTitle: client.lastState.convTitle,
            url: client.lastState.url,
            currentModel: client.lastState.currentModel ?? null,
            messages: client.lastState.messages,
          });
          return;
        }
        resolvePromise({
          ok: false,
          convTitle: 'Chat de Claude',
          url: '',
          currentModel: null,
          messages: [],
          error: 'Tiempo agotado extrayendo el historial del chat origen.',
        });
      }, 8_000);

      pendingModelRequests.set(id, {
        timer,
        resolve: (msg) => {
          if (!msg.ok) {
            resolvePromise({
              ok: false,
              convTitle: 'Chat de Claude',
              url: '',
              currentModel: null,
              messages: [],
              error: typeof msg.error === 'string' && msg.error ? msg.error : 'No se pudo leer el chat origen.',
            });
            return;
          }
          const rawMsgs = Array.isArray(msg.messages) ? msg.messages : [];
          const messages: RemoteClaudeMessage[] = rawMsgs
            .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
            .map((m, idx) => ({
              id: typeof m.id === 'string' && m.id ? m.id : `tr_msg_${idx}`,
              role: m.role === 'human' ? ('human' as const) : ('assistant' as const),
              text: typeof m.text === 'string' ? m.text : '',
              streaming: Boolean(m.streaming),
            }));
          resolvePromise({
            ok: true,
            convTitle:
              typeof msg.convTitle === 'string' && msg.convTitle.trim()
                ? msg.convTitle.trim()
                : 'Chat de Claude',
            url: typeof msg.url === 'string' ? msg.url : '',
            currentModel:
              typeof msg.currentModel === 'string' && msg.currentModel.trim()
                ? msg.currentModel.trim()
                : null,
            messages,
          });
        },
      });

      try {
        client.ws.send(
          JSON.stringify({
            type: 'remote_get_transcript',
            id,
            tabId,
          }),
        );
      } catch {
        clearTimeout(timer);
        pendingModelRequests.delete(id);
        resolvePromise({
          ok: false,
          convTitle: 'Chat de Claude',
          url: '',
          currentModel: null,
          messages: [],
          error: 'No se pudo solicitar el historial al navegador origen.',
        });
      }
    });
  }

  function cleanMessageForHandoff(msg: RemoteClaudeMessage): { label: string; body: string } | null {
    const raw = (msg.text || '').trim();
    if (!raw) return null;

    if (msg.role === 'human') {
      // Quitar prefijo del protocolo CTM+ACP+SKILLS si fue el primer mensaje
      const marker =
        'Primera instrucción del usuario (actúa directamente siguiendo el protocolo anterior, sin repetir las reglas):';
      const markerIdx = raw.indexOf(marker);
      if (markerIdx >= 0) {
        const cleanUser = raw.slice(markerIdx + marker.length).trim();
        return cleanUser ? { label: 'Usuario', body: cleanUser } : null;
      }

      // Omitir el envío puro del protocolo sin pregunta
      if (
        raw.startsWith('Estás conectado a mi máquina mediante el puente local ClaudToMachine.') &&
        raw.includes('Confirma brevemente en una frase que entendiste el protocolo')
      ) {
        return null;
      }

      // Compactar carga de skills para no duplicar 20KB de SKILL.md
      const skillLoadMatch = raw.match(/^Skill cargada:\s*([^\n(]+)/i);
      if (skillLoadMatch) {
        return {
          label: 'Sistema (Skill)',
          body: `_Skill cargada en la sesión anterior: \`${skillLoadMatch[1]!.trim()}\`_`,
        };
      }

      if (
        /^Inspecci[oó]n de pesta[ñn]a\b/i.test(raw) ||
        /^Pesta[ñn]as abiertas en Chrome\b/i.test(raw) ||
        /^Puntito rojo mostrado\b/i.test(raw)
      ) {
        const firstLine = raw.split('\n')[0] || 'Inspección de pestaña';
        return { label: 'Navegador', body: `_${firstLine}_` };
      }

      // Compactar salidas automáticas de comandos/delegación
      if (
        /^Comando ejecutado\b/i.test(raw) ||
        /^Resultados del lote\b/i.test(raw) ||
        /^Resultado del agente delegado\b/i.test(raw) ||
        /^Comando agot[oó] el tiempo l[ií]mite/i.test(raw)
      ) {
        const compact =
          raw.length > 1400 ? `${raw.slice(0, 1400).trimEnd()}\n... [salida resumida]` : raw;
        return { label: 'Resultado local', body: compact };
      }

      return { label: 'Usuario', body: raw.slice(0, 4000) };
    }

    // Turno de Claude: quitar bloques [CTM:SKILL] / [CTM:RUN] crudos para no re-dispararlos en el chat destino
    let cleaned = raw
      .replace(/\[CTM:RUN[^\]]*\][\s\S]*?\[\/CTM:RUN\]/gi, '_(ejecutó comando en terminal)_')
      .replace(/\[CTM:DELEGATE[^\]]*\][\s\S]*?\[\/CTM:DELEGATE\]/gi, '_(delegó tarea al agente ACP)_')
      .replace(/\[CTM:SKILL[^\]]*\][\s\S]*?\[\/CTM:SKILL\]/gi, '_(cargó skill local)_')
      .replace(/\[CTM:TAB[^\]]*\][\s\S]*?\[\/CTM:TAB\]/gi, '_(inspeccionó pestaña del navegador)_')
      .replace(/\[CTM:POINT[^\]]*\][\s\S]*?\[\/CTM:POINT\]/gi, '_(señaló elemento en pantalla)_')
      .replace(/\n{3,}/g, '\n\n')
      .trim();

    if (!cleaned) return null;
    if (cleaned.length > 4500) {
      cleaned = `${cleaned.slice(0, 4500).trimEnd()}\n... [respuesta resumida]`;
    }
    return { label: 'Claude', body: cleaned };
  }

  function buildChatHandoffMarkdown(params: {
    sourceSession: ClaudeSessionTarget;
    convTitle: string;
    currentModel: string | null;
    messages: RemoteClaudeMessage[];
  }): { markdown: string; includedTurns: number } {
    const MAX_MD_CHARS = 22_000;
    const entries: Array<{ label: string; body: string }> = [];

    for (const msg of params.messages) {
      const cleaned = cleanMessageForHandoff(msg);
      if (cleaned) entries.push(cleaned);
    }

    // Construir de atrás hacia adelante si excede el presupuesto, priorizando los turnos más recientes
    const chosen: Array<{ label: string; body: string }> = [];
    let usedChars = 0;
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const item = entries[i]!;
      const cost = item.body.length + 40;
      if (chosen.length > 0 && usedChars + cost > MAX_MD_CHARS) {
        break;
      }
      chosen.unshift(item);
      usedChars += cost;
    }

    const omittedCount = entries.length - chosen.length;
    const nowStr = new Date().toLocaleString('es-ES', { hour12: false });
    const lines: string[] = [
      '# Contexto trasladado desde otra sesión de Claude',
      '',
      `- **Conversación origen:** ${params.convTitle || params.sourceSession.convTitle}`,
      `- **Sesión origen:** ${params.sourceSession.browserLabel}${params.currentModel ? ` (${params.currentModel})` : ''}`,
      `- **Directorio de trabajo:** \`${config.cwd}\``,
      `- **Fecha de traslado:** ${nowStr}`,
      `- **Turnos incluidos:** ${chosen.length}${omittedCount > 0 ? ` (${omittedCount} turnos antiguos omitidos por tamaño)` : ''}`,
      '',
      '---',
      '',
      '## Resumen cronológico de la conversación',
      '',
    ];

    chosen.forEach((item, idx) => {
      lines.push(`### ${idx + 1}. ${item.label}`, '', item.body, '');
    });

    lines.push(
      '---',
      '',
      '## Continuidad',
      'Retoma esta conversación exactamente donde quedó, respetando las decisiones, archivos y resultados anteriores sin repetir trabajo ya hecho. Confirma brevemente en una frase que recibiste el contexto trasladado y estás listo para continuar.',
    );

    return {
      markdown: lines.join('\n'),
      includedTurns: chosen.length,
    };
  }

  async function transferChatToSession(
    targetSessionKey: string,
    options?: {
      sourceSessionKey?: string;
      autoSend?: boolean;
      includeProtocol?: boolean;
    },
  ): Promise<{
    ok: boolean;
    sourceSession?: ClaudeSessionTarget;
    targetSession?: ClaudeSessionTarget;
    messageCount?: number;
    markdownLength?: number;
    autoSent?: boolean;
    error?: string;
  }> {
    const sourceResolved = findClientAndSession(options?.sourceSessionKey ?? activeSessionKey);
    const targetResolved = findClientAndSession(targetSessionKey);

    if (!sourceResolved) {
      return { ok: false, error: 'No hay una sesión origen activa para recopilar el chat.' };
    }
    if (!targetResolved) {
      return { ok: false, error: 'La sesión destino ya no está conectada.' };
    }
    if (sourceResolved.session.sessionKey === targetResolved.session.sessionKey) {
      return {
        ok: false,
        error: 'Elige una ventana, navegador o pestaña destino diferente a la sesión actual.',
      };
    }

    // 1) Obtener historial fresco del chat origen
    let sourceMessages: RemoteClaudeMessage[] = [];
    let convTitle = sourceResolved.session.convTitle;
    let currentModel = sourceResolved.session.currentModel;

    const fetched = await fetchTranscriptFromSession(
      sourceResolved.client,
      sourceResolved.session.tabId,
    );
    if (fetched.ok && fetched.messages.length > 0) {
      sourceMessages = fetched.messages;
      convTitle = fetched.convTitle || convTitle;
      currentModel = fetched.currentModel || currentModel;
    } else if (
      sourceResolved.session.sessionKey === activeSessionKey &&
      remoteState &&
      remoteState.messages.length > 0
    ) {
      sourceMessages = remoteState.messages;
      convTitle = remoteState.convTitle || convTitle;
    }

    if (sourceMessages.length === 0) {
      return {
        ok: false,
        error: 'La conversación origen no tiene mensajes todavía para trasladar.',
      };
    }

    // 2) Compilar Markdown limpio
    const { markdown, includedTurns } = buildChatHandoffMarkdown({
      sourceSession: sourceResolved.session,
      convTitle,
      currentModel,
      messages: sourceMessages,
    });

    if (includedTurns === 0) {
      return {
        ok: false,
        error: 'No se encontraron mensajes útiles de usuario/Claude para trasladar.',
      };
    }

    // 3) Determinar si conviene anteponer el protocolo CTM+ACP+SKILLS en el destino
    const targetIsNewOrEmpty =
      targetResolved.session.messageCount === 0 ||
      !targetResolved.session.convId ||
      /\/new(?:[/?#]|$)/i.test(targetResolved.session.url || '');
    const prependProtocol =
      typeof options?.includeProtocol === 'boolean'
        ? options.includeProtocol
        : targetIsNewOrEmpty;
    const autoSend = options?.autoSend !== false;

    const sendId = `xfer_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;

    const ackResult = await new Promise<{ ok: boolean; sent: boolean; error?: string }>(
      (resolveAck) => {
        const timer = setTimeout(() => {
          pendingSendAcks.delete(sendId);
          resolveAck({
            ok: false,
            sent: false,
            error: 'Tiempo agotado inyectando el Markdown en la sesión destino.',
          });
        }, 12_000);

        pendingSendAcks.set(sendId, {
          timer,
          resolve: (ackMsg) => {
            resolveAck({
              ok: Boolean(ackMsg.ok),
              sent: Boolean(ackMsg.sent),
              error: typeof ackMsg.error === 'string' && ackMsg.error ? ackMsg.error : undefined,
            });
          },
        });

        try {
          targetResolved.client.ws.send(
            JSON.stringify({
              type: 'remote_send',
              id: sendId,
              targetTabId: targetResolved.session.tabId,
              text: markdown,
              mode: 'replace',
              autoSend,
              prependProtocol,
            }),
          );
        } catch {
          clearTimeout(timer);
          pendingSendAcks.delete(sendId);
          resolveAck({
            ok: false,
            sent: false,
            error: 'No se pudo enviar el contexto al navegador destino.',
          });
        }
      },
    );

    if (!ackResult.ok) {
      return {
        ok: false,
        sourceSession: sourceResolved.session,
        targetSession: targetResolved.session,
        error: ackResult.error || 'No se pudo inyectar el chat en la sesión destino.',
      };
    }

    // 4) Cambiar automáticamente la sesión activa al destino
    selectClaudeSession(targetResolved.session.sessionKey);

    return {
      ok: true,
      sourceSession: sourceResolved.session,
      targetSession: targetResolved.session,
      messageCount: includedTurns,
      markdownLength: markdown.length,
      autoSent: ackResult.sent,
    };
  }

  async function switchClaudeAccount(
    accountId: string,
    options?: {
      transferCurrentChat?: boolean;
      autoSend?: boolean;
    },
  ): Promise<{
    ok: boolean;
    account?: SavedClaudeAccount | null;
    transferred?: boolean;
    transferError?: string;
    messageCount?: number;
    error?: string;
  }> {
    usageCalibration.clearPendingCleanLaunch();
    const resolved = findClientAndSession(activeSessionKey);
    const client = resolved?.client ?? Array.from(browserClients.values())[0];
    if (!client) {
      return {
        ok: false,
        error: 'Extensión de Chrome no conectada. Abre https://claude.ai primero.',
      };
    }

    let transferMarkdown = '';
    let includedTurns = 0;

    if (options?.transferCurrentChat && resolved) {
      let sourceMessages: RemoteClaudeMessage[] = [];
      let convTitle = resolved.session.convTitle;
      let currentModel = resolved.session.currentModel;

      const fetched = await fetchTranscriptFromSession(client, resolved.session.tabId);
      if (fetched.ok && fetched.messages.length > 0) {
        sourceMessages = fetched.messages;
        convTitle = fetched.convTitle || convTitle;
        currentModel = fetched.currentModel || currentModel;
      } else if (remoteState && remoteState.messages.length > 0) {
        sourceMessages = remoteState.messages;
        convTitle = remoteState.convTitle || convTitle;
      }

      if (sourceMessages.length > 0) {
        const compiled = buildChatHandoffMarkdown({
          sourceSession: resolved.session,
          convTitle,
          currentModel,
          messages: sourceMessages,
        });
        transferMarkdown = compiled.markdown;
        includedTurns = compiled.includedTurns;
      }
    }

    const reqId = `accsw_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    const timeoutMs = transferMarkdown ? 26_000 : 12_000;

    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        pendingModelRequests.delete(reqId);
        resolvePromise({
          ok: false,
          error: 'Tiempo agotado cambiando la sesión de Claude en Chrome.',
        });
      }, timeoutMs);

      pendingModelRequests.set(reqId, {
        timer,
        resolve: (msg) => {
          if (Array.isArray(msg.accounts)) {
            client.savedAccounts = sanitizeSavedAccounts(msg.accounts);
          }
          emit();
          if (!msg.ok) {
            resolvePromise({
              ok: false,
              error:
                typeof msg.error === 'string' && msg.error
                  ? msg.error
                  : 'No se pudo cambiar la cuenta de Claude.',
            });
            return;
          }
          const acct =
            msg.account && typeof msg.account === 'object'
              ? sanitizeSavedAccounts([msg.account])[0] ?? null
              : null;
          resolvePromise({
            ok: true,
            account: acct,
            transferred: Boolean(msg.transferred),
            transferError:
              typeof msg.transferError === 'string' && msg.transferError
                ? msg.transferError
                : undefined,
            messageCount: includedTurns || undefined,
          });
        },
      });

      try {
        client.ws.send(
          JSON.stringify({
            type: 'remote_switch_account',
            id: reqId,
            accountId,
            targetTabId: resolved?.session.tabId ?? null,
            transferMarkdown,
            autoSend: options?.autoSend !== false,
            prependProtocol: true,
          }),
        );
      } catch {
        clearTimeout(timer);
        pendingModelRequests.delete(reqId);
        resolvePromise({
          ok: false,
          error: 'No se pudo enviar la solicitud de cambio de cuenta a Chrome.',
        });
      }
    });
  }

  function sanitizeModelOptions(raw: unknown): ClaudeModelOption[] {
    if (!Array.isArray(raw)) return [];
    const out: ClaudeModelOption[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      const name = typeof obj.name === 'string' ? obj.name.trim() : id;
      if (!id && !name) continue;
      out.push({
        id: id || name,
        name: name || id,
        description: typeof obj.description === 'string' ? obj.description.trim() : '',
        selected: Boolean(obj.selected),
        inSubmenu: Boolean(obj.inSubmenu),
      });
    }
    return out;
  }

  function sanitizeEffortOptions(raw: unknown): ClaudeEffortOption[] {
    if (!Array.isArray(raw)) return [];
    const out: ClaudeEffortOption[] = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === 'string' ? obj.id.trim() : '';
      const name = typeof obj.name === 'string' ? obj.name.trim() : id;
      if (!id && !name) continue;
      out.push({
        id: id || name,
        name: name || id,
        badge: typeof obj.badge === 'string' && obj.badge.trim() ? obj.badge.trim() : undefined,
        selected: Boolean(obj.selected),
      });
    }
    return out;
  }

  async function listClaudeModels(scope: 'all' | 'models' | 'efforts' = 'all'): Promise<{
    ok: boolean;
    currentModel?: string | null;
    currentModelName?: string | null;
    currentEffort?: string | null;
    models?: ClaudeModelOption[];
    efforts?: ClaudeEffortOption[];
    lockedCount?: number;
    error?: string;
  }> {
    if (wsClients.size === 0) {
      claudeModels.loading = false;
      claudeModels.error = 'Extensión de Chrome no conectada. Abre https://claude.ai primero.';
      emit();
      return { ok: false, error: claudeModels.error };
    }

    const id = `mdl_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    claudeModels.loading = true;
    claudeModels.error = null;
    emit();

    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        pendingModelRequests.delete(id);
        claudeModels.loading = false;
        claudeModels.error = 'Tiempo agotado consultando modelos en claude.ai.';
        emit();
        resolvePromise({ ok: false, error: claudeModels.error });
      }, 12_000);

      pendingModelRequests.set(id, {
        timer,
        resolve: (msg) => {
          claudeModels.loading = false;
          if (!msg.ok) {
            const err =
              typeof msg.error === 'string' && msg.error
                ? msg.error
                : 'No se pudieron consultar los modelos en claude.ai.';
            claudeModels.error = err;
            emit();
            resolvePromise({ ok: false, error: err });
            return;
          }
          const models = sanitizeModelOptions(msg.models);
          const efforts = sanitizeEffortOptions(msg.efforts);
          claudeModels.currentModel =
            typeof msg.currentModel === 'string' && msg.currentModel ? msg.currentModel : claudeModels.currentModel;
          claudeModels.currentModelName =
            typeof msg.currentModelName === 'string' && msg.currentModelName
              ? msg.currentModelName
              : claudeModels.currentModelName;
          claudeModels.currentEffort =
            typeof msg.currentEffort === 'string' && msg.currentEffort ? msg.currentEffort : claudeModels.currentEffort;
          if (scope !== 'efforts') {
            claudeModels.models = models;
            claudeModels.lockedCount = typeof msg.lockedCount === 'number' ? msg.lockedCount : 0;
          }
          if (scope !== 'models') {
            claudeModels.efforts = efforts;
          }
          claudeModels.error = null;
          claudeModels.updatedAt = new Date().toISOString();
          emit();
          resolvePromise({
            ok: true,
            currentModel: claudeModels.currentModel,
            currentModelName: claudeModels.currentModelName,
            currentEffort: claudeModels.currentEffort,
            models: claudeModels.models,
            efforts: claudeModels.efforts,
            lockedCount: claudeModels.lockedCount,
          });
        },
      });

      const sent = sendToTargetWs({ type: 'remote_list_models', id, scope });
      if (!sent) {
        clearTimeout(timer);
        pendingModelRequests.delete(id);
        claudeModels.loading = false;
        claudeModels.error = 'No se pudo enviar la solicitud de modelos a Chrome.';
        emit();
        resolvePromise({ ok: false, error: claudeModels.error });
      }
    });
  }

  async function selectClaudeModel(params: {
    modelId?: string;
    modelName?: string;
    effort?: string;
  }): Promise<{
    ok: boolean;
    currentModel?: string | null;
    currentModelName?: string | null;
    currentEffort?: string | null;
    selectedName?: string;
    selectedEffort?: string;
    error?: string;
  }> {
    if (wsClients.size === 0) {
      return {
        ok: false,
        error: 'Extensión de Chrome no conectada. Abre https://claude.ai primero.',
      };
    }

    const id = `msel_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
    claudeModels.loading = true;
    claudeModels.error = null;
    emit();

    return new Promise((resolvePromise) => {
      const timer = setTimeout(() => {
        pendingModelRequests.delete(id);
        claudeModels.loading = false;
        claudeModels.error = 'Tiempo agotado cambiando el modelo en claude.ai.';
        emit();
        resolvePromise({ ok: false, error: claudeModels.error });
      }, 12_000);

      pendingModelRequests.set(id, {
        timer,
        resolve: (msg) => {
          claudeModels.loading = false;
          if (!msg.ok) {
            const err =
              typeof msg.error === 'string' && msg.error
                ? msg.error
                : 'No se pudo cambiar el modelo en claude.ai.';
            claudeModels.error = err;
            emit();
            resolvePromise({ ok: false, error: err });
            return;
          }
          const currentModel =
            typeof msg.currentModel === 'string' && msg.currentModel ? msg.currentModel : null;
          const currentModelName =
            typeof msg.currentModelName === 'string' && msg.currentModelName
              ? msg.currentModelName
              : null;
          const currentEffort =
            typeof msg.currentEffort === 'string' && msg.currentEffort ? msg.currentEffort : null;
          const selectedName = typeof msg.selectedName === 'string' ? msg.selectedName : '';
          const selectedEffort = typeof msg.selectedEffort === 'string' ? msg.selectedEffort : '';

          if (currentModel) claudeModels.currentModel = currentModel;
          if (currentModelName) claudeModels.currentModelName = currentModelName;
          if (currentEffort) claudeModels.currentEffort = currentEffort;
          if (params.modelId || selectedName) {
            const targetId = (params.modelId || '').toLowerCase();
            const targetName = (selectedName || currentModelName || '').toLowerCase();
            claudeModels.models = claudeModels.models.map((m) => ({
              ...m,
              selected:
                (targetId && m.id.toLowerCase() === targetId) ||
                (targetName && m.name.toLowerCase() === targetName) ||
                false,
            }));
          }
          if (params.effort || selectedEffort) {
            const effQ = (params.effort || selectedEffort || '').toLowerCase();
            claudeModels.efforts = claudeModels.efforts.map((e) => ({
              ...e,
              selected:
                e.id.toLowerCase() === effQ ||
                e.name.toLowerCase() === effQ ||
                (selectedEffort && e.name.toLowerCase() === selectedEffort.toLowerCase()) ||
                false,
            }));
          }
          claudeModels.error = null;
          claudeModels.updatedAt = new Date().toISOString();
          emit();

          resolvePromise({
            ok: true,
            currentModel,
            currentModelName,
            currentEffort,
            selectedName,
            selectedEffort,
          });
        },
      });

      const sent = sendToTargetWs({
        type: 'remote_select_model',
        id,
        modelId: params.modelId ?? '',
        modelName: params.modelName ?? '',
        effort: params.effort ?? '',
      });
      if (!sent) {
        clearTimeout(timer);
        pendingModelRequests.delete(id);
        claudeModels.loading = false;
        claudeModels.error = 'No se pudo enviar la selección de modelo a Chrome.';
        emit();
        resolvePromise({ ok: false, error: claudeModels.error });
      }
    });
  }

  function setAutoRotateAccount(enabled: boolean): boolean {
    const next = Boolean(enabled);
    for (const client of browserClients.values()) {
      client.autoRotateAccount = next;
    }
    const sent = broadcastWs({ type: 'remote_set_auto_rotate', enabled: next });
    emit();
    return sent;
  }

  function sendRemoteDockAction(
    action: 'approve' | 'reject' | 'pause' | 'reset' | 'resume',
    itemId?: string,
  ): boolean {
    return sendToTargetWs({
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
        browserClients.set(ws, {
          ws,
          connId: ws.data.connId,
          browserIndex: ws.data.browserIndex,
          clientId: ws.data.connId,
          browserBaseLabel: 'Chrome',
          activeTabId: null,
          tabs: [],
          savedAccounts: [],
          autoRotateAccount: true,
          lastState: null,
          updatedAt: new Date().toISOString(),
        });
        lastExtensionSeenAt = new Date().toISOString();
        if (isExtensionOrigin(ws.data.origin)) {
          pairedOrigin = ws.data.origin;
        }
        try {
          ws.send(JSON.stringify({ type: 'remote_request_sync' }));
          pushUsageCalibrationToWs(ws);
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
            const rawState =
              msg.state && typeof msg.state === 'object'
                ? (msg.state as Record<string, unknown>)
                : {};
            const client = browserClients.get(ws);
            if (client) {
              const incomingClientId =
                typeof rawState.clientId === 'string' && rawState.clientId.trim()
                  ? rawState.clientId.trim()
                  : client.clientId;
              const prevClientId = client.clientId;
              client.clientId = incomingClientId;
              if (
                prevClientId !== incomingClientId &&
                activeSessionKey &&
                activeSessionKey.startsWith(`${prevClientId}:`)
              ) {
                activeSessionKey = `${incomingClientId}:${activeSessionKey.slice(prevClientId.length + 1)}`;
              }
              if (typeof rawState.browserLabel === 'string' && rawState.browserLabel.trim()) {
                client.browserBaseLabel = rawState.browserLabel.trim();
              }
              const activeTabId =
                typeof rawState.activeTabId === 'number' && Number.isFinite(rawState.activeTabId)
                  ? rawState.activeTabId
                  : null;
              client.activeTabId = activeTabId;
              client.tabs = sanitizeBrowserTabs(rawState.tabs);
              if (Array.isArray(rawState.savedAccounts)) {
                client.savedAccounts = sanitizeSavedAccounts(rawState.savedAccounts);
              }
              if (typeof rawState.autoRotateAccount === 'boolean') {
                client.autoRotateAccount = rawState.autoRotateAccount;
              }
              client.lastState = parsed;
              client.updatedAt = new Date().toISOString();

              const stateSessionKey = `${client.clientId}:${activeTabId ?? 0}`;
              const allSessions = buildClaudeSessions();
              const activeStillExists =
                Boolean(activeSessionKey) &&
                allSessions.some((s) => s.sessionKey === activeSessionKey);

              if (!activeSessionKey || !activeStillExists) {
                activeSessionKey = stateSessionKey;
              }

              // Solo actualiza remoteState si corresponde a la sesión activa seleccionada
              if (
                activeSessionKey === stateSessionKey ||
                (activeTabId === null && activeSessionKey.startsWith(`${client.clientId}:`))
              ) {
                applyRemoteState(parsed);
              } else {
                emit();
              }
            } else {
              applyRemoteState(parsed);
            }
          }
          return;
        }

        if (msg.type === 'remote_auto_rotate_event') {
          const client = browserClients.get(ws);
          if (client && Array.isArray(msg.accounts)) {
            client.savedAccounts = sanitizeSavedAccounts(msg.accounts);
          }
          const st =
            msg.status === 'starting' || msg.status === 'completed' || msg.status === 'all_exhausted'
              ? msg.status
              : 'idle';
          const fromLabel = typeof msg.fromLabel === 'string' ? msg.fromLabel : 'Cuenta anterior';
          const toLabel = typeof msg.toLabel === 'string' ? msg.toLabel : '';
          const turns = typeof msg.messageCount === 'number' ? msg.messageCount : 0;
          const resetTime = typeof msg.resetTime === 'string' && msg.resetTime ? msg.resetTime : '';
          const summaryProvider =
            typeof msg.summaryProvider === 'string' && msg.summaryProvider ? msg.summaryProvider : '';
          const summarySavedPct =
            typeof msg.summarySavedPct === 'number' && msg.summarySavedPct > 0
              ? msg.summarySavedPct
              : 0;
          const compTag = summaryProvider
            ? ` (-${summarySavedPct}% tokens vía ${summaryProvider})`
            : '';
          let message = '';
          if (st === 'starting') {
            message = msg.summarizing
              ? `Cuota agotada en "${fromLabel}" → comprimiendo historial (${turns} turnos) con IA gratuita...`
              : `Cuota agotada en "${fromLabel}" → cambiando automáticamente a "${toLabel}"${compTag}...`;
          } else if (st === 'completed') {
            message = msg.transferred
              ? `✓ Cambio automático: "${fromLabel}" → "${toLabel}" (chat trasladado${compTag})`
              : `✓ Cuenta cambiada automáticamente a "${toLabel}"${typeof msg.transferError === 'string' && msg.transferError ? ` (${msg.transferError})` : ''}`;
          } else if (st === 'all_exhausted') {
            message = `Todas las cuentas guardadas están en límite de cuota${resetTime ? ` (próximo reinicio ~${resetTime})` : ''}.`;
          }
          autoRotateEvent = {
            status: st,
            message,
            fromLabel,
            toLabel: toLabel || undefined,
            updatedAt: new Date().toISOString(),
          };
          emit();
          return;
        }

        if (
          msg.type === 'remote_models_result' ||
          msg.type === 'remote_model_select_ack' ||
          msg.type === 'remote_transcript_result' ||
          msg.type === 'remote_account_switch_ack'
        ) {
          const id = typeof msg.id === 'string' ? msg.id : '';
          const pending = pendingModelRequests.get(id);
          if (pending) {
            clearTimeout(pending.timer);
            pendingModelRequests.delete(id);
            pending.resolve(msg);
          }
          return;
        }

        if (msg.type === 'remote_send_ack') {
          const id = typeof msg.id === 'string' ? msg.id : '';
          const pendingAck = pendingSendAcks.get(id);
          if (pendingAck) {
            clearTimeout(pendingAck.timer);
            pendingSendAcks.delete(id);
            pendingAck.resolve(msg);
          }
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
        const closedClient = browserClients.get(ws);
        wsClients.delete(ws);
        browserClients.delete(ws);

        if (wsClients.size === 0) {
          activeSessionKey = null;
          if (remoteState) {
            remoteState = {
              ...remoteState,
              connected: false,
              claudeReady: false,
              streaming: false,
              updatedAt: new Date().toISOString(),
            };
          }
        } else if (
          closedClient &&
          activeSessionKey &&
          activeSessionKey.startsWith(`${closedClient.clientId}:`)
        ) {
          const remaining = buildClaudeSessions();
          const next = remaining.find((s) => s.claudeReady) ?? remaining[0] ?? null;
          if (next) {
            selectClaudeSession(next.sessionKey);
            return;
          }
          activeSessionKey = null;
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
        const connId = `conn_${randomBytes(4).toString('hex')}`;
        const browserIndex = nextBrowserIndex++;
        const upgraded = srv.upgrade(req, {
          data: {
            connId,
            browserIndex,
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
        const healthSkills = skillsManager.getHealthSkills();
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
          skillsInjectEnabled: healthSkills.injectInPrompt,
          skills: healthSkills.skills,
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

      if (req.method === 'GET' && url.pathname === '/api/accounts') {
        return jsonResponse({ ok: true, accounts: getActiveSavedAccounts() }, origin, 200);
      }

      if (req.method === 'POST' && url.pathname === '/api/accounts/switch') {
        let body: { accountId?: string; transferCurrentChat?: boolean; autoSend?: boolean };
        try {
          body = (await req.json()) as {
            accountId?: string;
            transferCurrentChat?: boolean;
            autoSend?: boolean;
          };
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }
        const accountId = typeof body.accountId === 'string' ? body.accountId.trim() : '';
        if (!accountId) {
          return jsonResponse({ ok: false, error: 'El campo "accountId" es obligatorio.' }, origin, 400);
        }
        const res = await switchClaudeAccount(accountId, {
          transferCurrentChat: Boolean(body.transferCurrentChat),
          autoSend: typeof body.autoSend === 'boolean' ? body.autoSend : undefined,
        });
        return jsonResponse(res, origin, res.ok ? 200 : 400);
      }

      if (req.method === 'GET' && url.pathname === '/api/sessions') {
        return jsonResponse(
          {
            ok: true,
            activeSessionKey,
            sessions: buildClaudeSessions(),
          },
          origin,
          200,
        );
      }

      if (req.method === 'POST' && url.pathname === '/api/sessions/select') {
        let body: { sessionKey?: string };
        try {
          body = (await req.json()) as { sessionKey?: string };
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }
        const key = typeof body.sessionKey === 'string' ? body.sessionKey.trim() : '';
        if (!key) {
          return jsonResponse({ ok: false, error: 'El campo "sessionKey" es obligatorio.' }, origin, 400);
        }
        const res = selectClaudeSession(key);
        return jsonResponse(res, origin, res.ok ? 200 : 404);
      }

      if (req.method === 'POST' && url.pathname === '/api/sessions/transfer') {
        let body: {
          targetSessionKey?: string;
          sourceSessionKey?: string;
          autoSend?: boolean;
          includeProtocol?: boolean;
        };
        try {
          body = (await req.json()) as {
            targetSessionKey?: string;
            sourceSessionKey?: string;
            autoSend?: boolean;
            includeProtocol?: boolean;
          };
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }
        const targetKey =
          typeof body.targetSessionKey === 'string' ? body.targetSessionKey.trim() : '';
        if (!targetKey) {
          return jsonResponse(
            { ok: false, error: 'El campo "targetSessionKey" es obligatorio.' },
            origin,
            400,
          );
        }
        const res = await transferChatToSession(targetKey, {
          sourceSessionKey:
            typeof body.sourceSessionKey === 'string' ? body.sourceSessionKey : undefined,
          autoSend: typeof body.autoSend === 'boolean' ? body.autoSend : undefined,
          includeProtocol:
            typeof body.includeProtocol === 'boolean' ? body.includeProtocol : undefined,
        });
        return jsonResponse(res, origin, res.ok ? 200 : 400);
      }

      if (req.method === 'GET' && url.pathname === '/api/claude/models') {
        const res = await listClaudeModels();
        return jsonResponse(res, origin, res.ok ? 200 : 503);
      }

      if (req.method === 'POST' && url.pathname === '/api/claude/model') {
        let body: { modelId?: string; modelName?: string; effort?: string };
        try {
          body = (await req.json()) as { modelId?: string; modelName?: string; effort?: string };
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }
        const res = await selectClaudeModel(body);
        return jsonResponse(res, origin, res.ok ? 200 : 400);
      }

      if (req.method === 'GET' && url.pathname === '/api/skills') {
        return jsonResponse({ ok: true, ...skillsManager.getSnapshot() }, origin, 200);
      }

      if (req.method === 'POST' && url.pathname === '/api/skills/read') {
        let body: { name?: string };
        try {
          body = (await req.json()) as { name?: string };
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) {
          return jsonResponse({ ok: false, error: 'El campo "name" es obligatorio.' }, origin, 400);
        }
        const result = skillsManager.readSkill(name);
        return jsonResponse(result, origin, result.ok ? 200 : 404);
      }

      if (req.method === 'POST' && url.pathname === '/api/skills/install') {
        let body: { source?: string; scope?: 'claudia' | 'project'; skillFilter?: string };
        try {
          body = (await req.json()) as {
            source?: string;
            scope?: 'claudia' | 'project';
            skillFilter?: string;
          };
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }
        const source = typeof body.source === 'string' ? body.source.trim() : '';
        if (!source) {
          return jsonResponse({ ok: false, error: 'El campo "source" es obligatorio.' }, origin, 400);
        }
        const result = await skillsManager.install(source, {
          scope: body.scope === 'project' ? 'project' : 'claudia',
          skillFilter: typeof body.skillFilter === 'string' ? body.skillFilter : undefined,
        });
        return jsonResponse(result, origin, result.ok ? 200 : 400);
      }

      if (req.method === 'POST' && url.pathname === '/api/skills/toggle') {
        let body: { name?: string; enabled?: boolean; injectInPrompt?: boolean };
        try {
          body = (await req.json()) as { name?: string; enabled?: boolean; injectInPrompt?: boolean };
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }
        if (typeof body.injectInPrompt === 'boolean') {
          skillsManager.setInjectInPrompt(body.injectInPrompt);
        }
        if (typeof body.name === 'string' && body.name.trim()) {
          const res =
            typeof body.enabled === 'boolean'
              ? skillsManager.setSkillEnabled(body.name, body.enabled)
              : skillsManager.toggleSkillEnabled(body.name);
          return jsonResponse({ ...res, snapshot: skillsManager.getSnapshot() }, origin, res.ok ? 200 : 404);
        }
        return jsonResponse({ ok: true, snapshot: skillsManager.getSnapshot() }, origin, 200);
      }

      if (req.method === 'POST' && url.pathname === '/api/skills/remove') {
        let body: { name?: string };
        try {
          body = (await req.json()) as { name?: string };
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }
        const name = typeof body.name === 'string' ? body.name.trim() : '';
        if (!name) {
          return jsonResponse({ ok: false, error: 'El campo "name" es obligatorio.' }, origin, 400);
        }
        const res = skillsManager.remove(name);
        return jsonResponse({ ...res, snapshot: skillsManager.getSnapshot() }, origin, res.ok ? 200 : 400);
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
    skills: skillsManager,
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
    listClaudeModels,
    selectClaudeModel,
    selectClaudeSession,
    transferChatToSession,
    switchClaudeAccount,
    setAutoRotateAccount,
    resetUsageCalibration() {
      usageCalibration.reset();
      pushUsageCalibrationToWs();
      emit();
      return usageCalibration.getSnapshot();
    },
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
      for (const pending of pendingModelRequests.values()) {
        clearTimeout(pending.timer);
        pending.resolve({ ok: false, error: 'Servidor detenido por el usuario.' });
      }
      pendingModelRequests.clear();
      for (const pending of pendingSendAcks.values()) {
        clearTimeout(pending.timer);
        pending.resolve({ ok: false, sent: false, error: 'Servidor detenido por el usuario.' });
      }
      pendingSendAcks.clear();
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
