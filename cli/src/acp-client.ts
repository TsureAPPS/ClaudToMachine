import { randomBytes } from 'node:crypto';
import {
  APP_VERSION,
  type AcpAgentSnapshot,
  type AcpAgentStatus,
  type AcpModelOption,
  type AcpPendingPermission,
  type AcpPermissionOption,
  type AcpTaskRecord,
  type AcpToolTrace,
  type TimedAutoApproveMode,
} from './types.ts';

const MAX_TASKS = 25;
const MAX_RECENT_TOOLS = 20;
const DEFAULT_MAX_TOOL_CALLS = 30;
const DEFAULT_STALL_TIMEOUT_MS = 90_000;
const MAX_OUTPUT_CHARS = 24_000;

export interface AcpPresetDef {
  id: string;
  label: string;
  bin: string;
  buildArgs: (cwd: string) => string[];
}

export const ACP_PRESETS: AcpPresetDef[] = [
  {
    id: 'opencode',
    label: 'OpenCode (ACP)',
    bin: 'opencode',
    buildArgs: (cwd) => ['acp', '--cwd', cwd],
  },
  {
    id: 'agy',
    label: 'Antigravity CLI (agy acp)',
    bin: 'agy',
    buildArgs: () => ['acp'],
  },
  {
    id: 'gemini',
    label: 'Gemini CLI (ACP)',
    bin: 'gemini',
    buildArgs: () => ['--experimental-acp'],
  },
  {
    id: 'claude-acp',
    label: 'Claude Code (ACP)',
    bin: 'claude-code-acp',
    buildArgs: () => [],
  },
  {
    id: 'codex-acp',
    label: 'Codex (ACP)',
    bin: 'codex-acp',
    buildArgs: () => [],
  },
];

export interface AcpDelegateResult {
  ok: boolean;
  taskId: string;
  status: AcpTaskRecord['status'];
  stopReason: string;
  output: string;
  toolsUsed: number;
  durationMs: number;
  loopDetected: boolean;
  stalled: boolean;
  diagnostic?: string;
  usageTokens?: number;
  formattedForClaude: string;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingPermissionWaiter {
  rpcId: string | number;
  info: AcpPendingPermission;
}

export interface AcpAgentController {
  getSnapshot(): AcpAgentSnapshot;
  subscribe(listener: (snap: AcpAgentSnapshot) => void): () => void;
  connect(options?: { preset?: string; customCommand?: string; cwd?: string }): Promise<{
    ok: boolean;
    error?: string;
  }>;
  disconnect(): void;
  delegateTask(params: {
    prompt: string;
    source?: string;
    maxToolCalls?: number;
    stallTimeoutMs?: number;
    autoApprovePermissions?: boolean;
  }): Promise<AcpDelegateResult>;
  respondPermission(optionIdOrAction: string): boolean;
  cancelActiveTask(reason?: string): void;
  toggleAutoApprovePermissions(): boolean;
  setAutoApprovePermissions(enabled: boolean): boolean;
  setAutoApproveMode(mode: TimedAutoApproveMode): TimedAutoApproveMode;
  setModel(modelValue: string): Promise<boolean>;
  cycleModel(): Promise<string | null>;
  clearTasks(): void;
}

export function detectInstalledAcpPresets(): string[] {
  return ACP_PRESETS.filter((p) => Boolean(Bun.which(p.bin))).map((p) => p.id);
}

function summarizeRawInput(raw: unknown): string {
  if (raw === undefined || raw === null) return '';
  if (typeof raw === 'string') return raw.replace(/\s+/g, ' ').trim().slice(0, 140);
  try {
    const obj = raw as Record<string, unknown>;
    if (typeof obj.command === 'string') return obj.command.replace(/\s+/g, ' ').trim().slice(0, 140);
    if (typeof obj.path === 'string') return obj.path.slice(0, 140);
    if (typeof obj.filePath === 'string') return obj.filePath.slice(0, 140);
    if (typeof obj.pattern === 'string') return obj.pattern.slice(0, 140);
    return JSON.stringify(raw).slice(0, 140);
  } catch {
    return '';
  }
}

function formatAcpResultForClaude(params: {
  agentName: string;
  model: string | null;
  status: AcpTaskRecord['status'];
  stopReason: string;
  toolsUsed: number;
  durationMs: number;
  output: string;
  diagnostic?: string;
}): string {
  const header = `Resultado del agente delegado (${params.agentName}${params.model ? ` · ${params.model}` : ''}) — estado: ${params.status}, tools: ${params.toolsUsed}, ${params.durationMs}ms:`;
  const parts: string[] = [header];

  if (params.diagnostic) {
    parts.push('', `Aviso de supervisión: ${params.diagnostic}`);
  }

  const trimmed = params.output.trim();
  if (trimmed) {
    const clipped =
      trimmed.length > 12_000
        ? `${trimmed.slice(0, 12_000)}\n\n[... respuesta recortada a 12 KB ...]`
        : trimmed;
    parts.push('', clipped);
  } else {
    parts.push('', '_(El agente no devolvió texto de salida)_');
  }

  return parts.join('\n');
}

function parseCustomCommand(cmd: string): string[] {
  const parts: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i] ?? '';
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) {
        parts.push(current);
        current = '';
      }
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

export function createAcpAgentManager(initialCwd: string): AcpAgentController {
  const availablePresets = detectInstalledAcpPresets();
  let preset = availablePresets[0] ?? 'opencode';
  let commandLabel = preset === 'opencode' ? 'opencode acp' : preset;
  let cwd = initialCwd;

  let status: AcpAgentStatus = 'disconnected';
  let agentName = '';
  let agentVersion = '';
  let sessionId: string | null = null;
  let autoApproveMode: TimedAutoApproveMode = 'none';
  let autoApproveExpiresAt: number | null = null;
  let autoApproveTimer: ReturnType<typeof setTimeout> | null = null;
  let maxToolCalls = DEFAULT_MAX_TOOL_CALLS;
  let stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS;
  let currentModel: string | null = null;
  let availableModels: AcpModelOption[] = [];

  let activeTaskId: string | null = null;
  let activePrompt = '';
  let activeToolTitle = '';
  let activeToolCount = 0;
  let activeOutput = '';
  let activeStartedAt: string | null = null;
  let lastActivityAt: string | null = null;
  let lastError: string | null = null;

  let pendingPermissionWaiter: PendingPermissionWaiter | null = null;
  const recentTools: AcpToolTrace[] = [];
  const tasks: AcpTaskRecord[] = [];
  const listeners = new Set<(snap: AcpAgentSnapshot) => void>();

  // Estado del proceso y JSON-RPC
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let nextRpcId = 1;
  const pendingRpc = new Map<number, PendingRpc>();
  let watchdogTimer: ReturnType<typeof setInterval> | null = null;

  // Watchdog anti-ciclos por tarea activa
  let activeTaskAbortReason: { status: 'loop_detected' | 'stalled' | 'cancelled'; diagnostic: string } | null = null;
  let activeTaskAutoApprove = false;
  let activeMaxToolsForTask = DEFAULT_MAX_TOOL_CALLS;
  let activeStallMsForTask = DEFAULT_STALL_TIMEOUT_MS;
  let lastActivityEpoch = 0;
  const recentFingerprints: string[] = [];
  let consecutiveFailedSameTool = 0;
  let lastFailedToolKey = '';
  const toolInfoById = new Map<string, { title: string; kind: string; fingerprint: string }>();

  function getAbortReason(): { status: 'loop_detected' | 'stalled' | 'cancelled'; diagnostic: string } | null {
    return activeTaskAbortReason;
  }

  function getCurrentStatus(): AcpAgentStatus {
    return status;
  }

  function clearAutoApproveTimer(): void {
    if (autoApproveTimer) {
      clearTimeout(autoApproveTimer);
      autoApproveTimer = null;
    }
  }

  function isAutoApproveActive(): boolean {
    if (autoApproveMode === 'always') return true;
    if (autoApproveMode === 'none') return false;
    if (autoApproveExpiresAt !== null && Date.now() < autoApproveExpiresAt) {
      return true;
    }
    autoApproveMode = 'none';
    autoApproveExpiresAt = null;
    clearAutoApproveTimer();
    return false;
  }

  function setAutoApproveMode(nextMode: TimedAutoApproveMode): TimedAutoApproveMode {
    clearAutoApproveTimer();
    autoApproveMode = nextMode;
    autoApproveExpiresAt = null;

    const durationMap: Record<Exclude<TimedAutoApproveMode, 'none' | 'always'>, number> = {
      '10m': 10 * 60_000,
      '30m': 30 * 60_000,
      '1h': 60 * 60_000,
    };

    if (nextMode === '10m' || nextMode === '30m' || nextMode === '1h') {
      const ms = durationMap[nextMode];
      autoApproveExpiresAt = Date.now() + ms;
      autoApproveTimer = setTimeout(() => {
        autoApproveTimer = null;
        autoApproveMode = 'none';
        autoApproveExpiresAt = null;
        emit();
      }, ms);
    }

    if (nextMode !== 'none' && pendingPermissionWaiter) {
      respondPermission('allow');
    } else {
      emit();
    }
    return autoApproveMode;
  }

  function getSnapshot(): AcpAgentSnapshot {
    const autoActive = isAutoApproveActive();
    return {
      status,
      preset,
      commandLabel,
      availablePresets: [...availablePresets],
      agentName,
      agentVersion,
      sessionId,
      cwd,
      autoApprovePermissions: autoActive,
      autoApproveMode: autoActive ? autoApproveMode : 'none',
      autoApproveExpiresAt:
        autoApproveExpiresAt !== null && Date.now() < autoApproveExpiresAt
          ? new Date(autoApproveExpiresAt).toISOString()
          : null,
      maxToolCalls,
      stallTimeoutMs,
      currentModel,
      availableModels: availableModels.map((m) => ({ ...m })),
      activeTaskId,
      activePrompt,
      activeToolTitle,
      activeToolCount,
      activeOutputPreview: activeOutput.slice(-1600),
      activeStartedAt,
      lastActivityAt,
      lastError,
      pendingPermission: pendingPermissionWaiter
        ? {
            ...pendingPermissionWaiter.info,
            options: pendingPermissionWaiter.info.options.map((o) => ({ ...o })),
          }
        : null,
      recentTools: recentTools.map((t) => ({ ...t })),
      tasks: tasks.map((t) => ({ ...t })),
    };
  }

  function emit(): void {
    const snap = getSnapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  }

  function touchActivity(): void {
    lastActivityEpoch = Date.now();
    lastActivityAt = new Date(lastActivityEpoch).toISOString();
  }

  function writeRpc(payload: Record<string, unknown>): boolean {
    if (!proc || !proc.stdin || typeof proc.stdin === 'number') return false;
    try {
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function sendRpcRequest(method: string, params: Record<string, unknown>, timeoutMs = 30_000): Promise<unknown> {
    return new Promise((resolveReq, rejectReq) => {
      if (!proc) {
        rejectReq(new Error('El agente ACP no está conectado.'));
        return;
      }
      const id = nextRpcId++;
      const timer = setTimeout(() => {
        pendingRpc.delete(id);
        rejectReq(new Error(`Timeout esperando respuesta ACP para "${method}".`));
      }, timeoutMs);

      pendingRpc.set(id, { resolve: resolveReq, reject: rejectReq, timer });
      const ok = writeRpc({ jsonrpc: '2.0', id, method, params });
      if (!ok) {
        clearTimeout(timer);
        pendingRpc.delete(id);
        rejectReq(new Error('No se pudo escribir en stdin del agente ACP.'));
      }
    });
  }

  function sendCancelNotification(): void {
    if (!sessionId) return;
    writeRpc({
      jsonrpc: '2.0',
      method: 'session/cancel',
      params: { sessionId },
    });
  }

  function triggerWatchdogAbort(
    nextStatus: 'loop_detected' | 'stalled' | 'cancelled',
    diagnostic: string,
  ): void {
    if (!activeTaskId || activeTaskAbortReason) return;
    activeTaskAbortReason = { status: nextStatus, diagnostic };
    if (pendingPermissionWaiter) {
      // Cancelar permiso pendiente si se cancela la tarea
      writeRpc({
        jsonrpc: '2.0',
        id: pendingPermissionWaiter.rpcId,
        result: { outcome: { outcome: 'cancelled' } },
      });
      pendingPermissionWaiter = null;
    }
    status = nextStatus === 'cancelled' ? 'idle' : nextStatus;
    lastError = nextStatus === 'cancelled' ? null : diagnostic;
    sendCancelNotification();
    emit();
  }

  function startWatchdog(): void {
    stopWatchdog();
    watchdogTimer = setInterval(() => {
      if (!activeTaskId || activeTaskAbortReason) return;
      // No contar como stall mientras espera permiso del usuario
      if (status === 'waiting_permission' || pendingPermissionWaiter) {
        touchActivity();
        return;
      }
      if (lastActivityEpoch > 0 && Date.now() - lastActivityEpoch > activeStallMsForTask) {
        triggerWatchdogAbort(
          'stalled',
          `Sin actividad del agente durante ${Math.round(activeStallMsForTask / 1000)}s; tarea cancelada automáticamente.`,
        );
      }
    }, 3_000);
  }

  function stopWatchdog(): void {
    if (watchdogTimer) {
      clearInterval(watchdogTimer);
      watchdogTimer = null;
    }
  }

  function pickPreferredOptionId(options: AcpPermissionOption[], allow: boolean): string | null {
    if (!options || options.length === 0) return null;
    if (allow) {
      const exact =
        options.find((o) => o.kind === 'allow_once') ||
        options.find((o) => o.kind === 'allow_always') ||
        options.find((o) => /allow|approve|permit|acept|sí|yes/i.test(o.name)) ||
        options[0];
      return exact?.optionId ?? null;
    }
    const reject =
      options.find((o) => o.kind === 'reject_once') ||
      options.find((o) => o.kind === 'reject_always') ||
      options.find((o) => /reject|deny|cancel|rechaz|deneg|no/i.test(o.name));
    return reject?.optionId ?? null;
  }

  function handleAgentPermissionRequest(rpcId: string | number, params: Record<string, unknown>): void {
    const toolCall =
      params.toolCall && typeof params.toolCall === 'object'
        ? (params.toolCall as Record<string, unknown>)
        : {};
    const rawOptions = Array.isArray(params.options) ? params.options : [];
    const options: AcpPermissionOption[] = rawOptions
      .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
      .map((o, idx) => ({
        optionId: typeof o.optionId === 'string' ? o.optionId : `opt_${idx}`,
        name: typeof o.name === 'string' ? o.name : `Opción ${idx + 1}`,
        kind: typeof o.kind === 'string' ? o.kind : undefined,
      }));

    if (isAutoApproveActive() || activeTaskAutoApprove) {
      const allowId = pickPreferredOptionId(options, true);
      writeRpc({
        jsonrpc: '2.0',
        id: rpcId,
        result: allowId
          ? { outcome: { outcome: 'selected', optionId: allowId } }
          : { outcome: { outcome: 'cancelled' } },
      });
      touchActivity();
      return;
    }

    const info: AcpPendingPermission = {
      requestId: `perm_${Date.now().toString(36)}_${randomBytes(2).toString('hex')}`,
      sessionId: typeof params.sessionId === 'string' ? params.sessionId : sessionId || '',
      toolCallId: typeof toolCall.toolCallId === 'string' ? toolCall.toolCallId : '',
      title: typeof toolCall.title === 'string' && toolCall.title ? toolCall.title : 'Solicitud de permiso',
      kind: typeof toolCall.kind === 'string' && toolCall.kind ? toolCall.kind : 'tool',
      rawInputPreview: summarizeRawInput(toolCall.rawInput),
      options,
      createdAt: new Date().toISOString(),
    };

    pendingPermissionWaiter = { rpcId, info };
    status = 'waiting_permission';
    touchActivity();
    emit();
  }

  function handleSessionUpdate(params: Record<string, unknown>): void {
    const update =
      params.update && typeof params.update === 'object'
        ? (params.update as Record<string, unknown>)
        : null;
    if (!update) return;

    const kind = typeof update.sessionUpdate === 'string' ? update.sessionUpdate : '';
    touchActivity();

    if (kind === 'agent_message_chunk') {
      const content =
        update.content && typeof update.content === 'object'
          ? (update.content as Record<string, unknown>)
          : null;
      const chunk = content && typeof content.text === 'string' ? content.text : '';
      if (chunk) {
        activeOutput += chunk;
        if (activeOutput.length > MAX_OUTPUT_CHARS) {
          activeOutput = activeOutput.slice(activeOutput.length - MAX_OUTPUT_CHARS);
        }
        emit();
      }
      return;
    }

    if (kind === 'tool_call') {
      const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : `tool_${Date.now()}`;
      const title = typeof update.title === 'string' && update.title ? update.title : 'Herramienta';
      const toolKind = typeof update.kind === 'string' && update.kind ? update.kind : 'tool';
      const inputPreview = summarizeRawInput(update.rawInput);
      const fingerprint = `${toolKind}|${title}|${inputPreview}`.toLowerCase();

      activeToolCount += 1;
      activeToolTitle = inputPreview ? `${title}: ${inputPreview}` : title;
      toolInfoById.set(toolId, { title, kind: toolKind, fingerprint });

      recentTools.unshift({
        id: toolId,
        title: activeToolTitle,
        kind: toolKind,
        status: typeof update.status === 'string' ? update.status : 'in_progress',
        startedAt: new Date().toISOString(),
      });
      if (recentTools.length > MAX_RECENT_TOOLS) {
        recentTools.length = MAX_RECENT_TOOLS;
      }

      // Watchdog 1: Límite máximo de herramientas por tarea
      if (activeTaskId && activeToolCount > activeMaxToolsForTask) {
        triggerWatchdogAbort(
          'loop_detected',
          `Se superó el límite de ${activeMaxToolsForTask} llamadas a herramientas; posible ciclo infinito.`,
        );
        return;
      }

      // Watchdog 2: Detección de repeticiones consecutivas idénticas
      recentFingerprints.push(fingerprint);
      if (recentFingerprints.length > 8) recentFingerprints.shift();
      const window6 = recentFingerprints.slice(-6);
      const sameCount = window6.filter((fp) => fp === fingerprint).length;
      if (activeTaskId && sameCount >= 4) {
        triggerWatchdogAbort(
          'loop_detected',
          `Ciclo detectado: el agente repitió "${title}" ${sameCount} veces seguidas.`,
        );
        return;
      }

      emit();
      return;
    }

    if (kind === 'tool_call_update') {
      const toolId = typeof update.toolCallId === 'string' ? update.toolCallId : '';
      const nextStatus = typeof update.status === 'string' ? update.status : '';
      const existing = recentTools.find((t) => t.id === toolId);
      if (existing && nextStatus) {
        existing.status = nextStatus;
      }

      // Watchdog 3: Detección de fallos repetidos en la misma herramienta
      const meta = toolInfoById.get(toolId);
      if (nextStatus === 'failed' && meta) {
        const failKey = `${meta.kind}|${meta.title}`;
        if (failKey === lastFailedToolKey) {
          consecutiveFailedSameTool += 1;
        } else {
          lastFailedToolKey = failKey;
          consecutiveFailedSameTool = 1;
        }
        if (activeTaskId && consecutiveFailedSameTool >= 3) {
          triggerWatchdogAbort(
            'loop_detected',
            `Ciclo de errores detectado: "${meta.title}" falló ${consecutiveFailedSameTool} veces consecutivas.`,
          );
          return;
        }
      } else if (nextStatus === 'completed') {
        consecutiveFailedSameTool = 0;
        lastFailedToolKey = '';
      }

      emit();
    }
  }

  function handleIncomingRpcLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;

    let msg: Record<string, unknown>;
    try {
      msg = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      return;
    }

    // Respuesta a una solicitud nuestra
    if (typeof msg.id === 'number' && !msg.method) {
      const waiter = pendingRpc.get(msg.id);
      if (!waiter) return;
      clearTimeout(waiter.timer);
      pendingRpc.delete(msg.id);

      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as Record<string, unknown>;
        waiter.reject(
          new Error(typeof errObj.message === 'string' ? errObj.message : 'Error ACP desconocido.'),
        );
      } else {
        waiter.resolve(msg.result);
      }
      return;
    }

    const method = typeof msg.method === 'string' ? msg.method : '';
    const params =
      msg.params && typeof msg.params === 'object'
        ? (msg.params as Record<string, unknown>)
        : {};

    if (method === 'session/update') {
      handleSessionUpdate(params);
      return;
    }

    if (method === 'session/request_permission' && (typeof msg.id === 'number' || typeof msg.id === 'string')) {
      handleAgentPermissionRequest(msg.id, params);
      return;
    }

    // Si el agente pide otro método cliente no habilitado, responder error limpio
    if (typeof msg.id === 'number' || typeof msg.id === 'string') {
      writeRpc({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32601, message: `Método cliente ACP no soportado: ${method}` },
      });
    }
  }

  function cleanupProcess(errorMessage?: string): void {
    stopWatchdog();
    for (const [id, waiter] of pendingRpc.entries()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error(errorMessage || 'El proceso del agente ACP finalizó.'));
      pendingRpc.delete(id);
    }
    pendingPermissionWaiter = null;
    if (proc) {
      try {
        proc.kill();
      } catch {
        // Ignorar
      }
      proc = null;
    }
    sessionId = null;
    activeTaskId = null;
    activeToolTitle = '';
    status = errorMessage ? 'error' : 'disconnected';
    lastError = errorMessage || null;
    emit();
  }

  async function pumpStdout(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl = buffer.indexOf('\n');
        while (nl >= 0) {
          const line = buffer.slice(0, nl);
          buffer = buffer.slice(nl + 1);
          handleIncomingRpcLine(line);
          nl = buffer.indexOf('\n');
        }
      }
      if (buffer.trim()) handleIncomingRpcLine(buffer);
    } catch {
      // Stream cerrado al terminar proceso
    }
  }

  async function connect(options?: {
    preset?: string;
    customCommand?: string;
    cwd?: string;
  }): Promise<{ ok: boolean; error?: string }> {
    const switchingAgent =
      Boolean(options?.customCommand && options.customCommand.trim()) ||
      Boolean(options?.preset && options.preset !== preset);

    if (
      !switchingAgent &&
      proc &&
      sessionId &&
      (status === 'idle' || status === 'running' || status === 'waiting_permission')
    ) {
      return { ok: true };
    }

    cleanupProcess();

    if (options?.cwd) cwd = options.cwd;
    const chosenPreset = options?.preset || preset || availablePresets[0] || 'opencode';

    let cmdParts: string[] = [];
    if (options?.customCommand && options.customCommand.trim()) {
      cmdParts = parseCustomCommand(options.customCommand.trim());
      preset = 'custom';
      commandLabel = options.customCommand.trim();
    } else {
      const def = ACP_PRESETS.find((p) => p.id === chosenPreset) ?? ACP_PRESETS[0]!;
      if (!Bun.which(def.bin)) {
        const msg = `No se encontró el binario "${def.bin}" en el PATH.`;
        status = 'error';
        lastError = msg;
        emit();
        return { ok: false, error: msg };
      }
      preset = def.id;
      cmdParts = [def.bin, ...def.buildArgs(cwd)];
      commandLabel = `${def.bin} ${def.buildArgs(cwd).slice(0, 1).join(' ')}`.trim();
    }

    status = 'connecting';
    lastError = null;
    emit();

    try {
      const child = Bun.spawn(cmdParts, {
        cwd,
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
        env: process.env,
      });
      proc = child;

      if (child.stdout && typeof child.stdout !== 'number') {
        void pumpStdout(child.stdout);
      }

      void child.exited.then((code) => {
        if (proc === child) {
          cleanupProcess(code === 0 ? undefined : `Agente ACP terminó con código ${code}.`);
        }
      });

      const initRes = (await sendRpcRequest(
        'initialize',
        {
          protocolVersion: 1,
          clientCapabilities: {
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: 'claudtomachine', version: APP_VERSION },
        },
        15_000,
      )) as Record<string, unknown>;

      const info =
        initRes?.agentInfo && typeof initRes.agentInfo === 'object'
          ? (initRes.agentInfo as Record<string, unknown>)
          : {};
      agentName = typeof info.name === 'string' && info.name ? info.name : preset;
      agentVersion = typeof info.version === 'string' ? info.version : '';

      const sessRes = (await sendRpcRequest(
        'session/new',
        {
          cwd,
          mcpServers: [],
        },
        15_000,
      )) as Record<string, unknown>;

      if (!sessRes || typeof sessRes.sessionId !== 'string') {
        throw new Error('El agente ACP no devolvió un sessionId válido.');
      }

      sessionId = sessRes.sessionId;

      // Extraer modelos disponibles si el agente expone configOptions
      availableModels = [];
      currentModel = null;
      const cfgOpts = Array.isArray(sessRes.configOptions) ? sessRes.configOptions : [];
      const modelCfg = cfgOpts.find(
        (c): c is Record<string, unknown> =>
          Boolean(c && typeof c === 'object' && ((c as Record<string, unknown>).id === 'model' || (c as Record<string, unknown>).category === 'model')),
      );
      if (modelCfg) {
        if (typeof modelCfg.currentValue === 'string') {
          currentModel = modelCfg.currentValue;
        }
        if (Array.isArray(modelCfg.options)) {
          availableModels = modelCfg.options
            .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === 'object'))
            .map((o) => ({
              value: typeof o.value === 'string' ? o.value : '',
              name: typeof o.name === 'string' ? o.name : String(o.value ?? ''),
            }))
            .filter((o) => o.value.length > 0);
        }
      } else if (sessRes.models && typeof sessRes.models === 'object') {
        const modelsObj = sessRes.models as Record<string, unknown>;
        if (typeof modelsObj.currentModelId === 'string') {
          currentModel = modelsObj.currentModelId;
        }
        if (Array.isArray(modelsObj.availableModels)) {
          availableModels = modelsObj.availableModels
            .filter((m): m is Record<string, unknown> => Boolean(m && typeof m === 'object'))
            .map((m) => ({
              value: typeof m.modelId === 'string' ? m.modelId : '',
              name: typeof m.name === 'string' ? m.name : String(m.modelId ?? ''),
            }))
            .filter((m) => m.value.length > 0);
        }
      }

      status = 'idle';
      touchActivity();
      emit();
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      cleanupProcess(msg);
      return { ok: false, error: msg };
    }
  }

  function disconnect(): void {
    clearAutoApproveTimer();
    cleanupProcess();
  }

  async function delegateTask(params: {
    prompt: string;
    source?: string;
    maxToolCalls?: number;
    stallTimeoutMs?: number;
    autoApprovePermissions?: boolean;
  }): Promise<AcpDelegateResult> {
    const cleanPrompt = params.prompt.trim();
    const taskId = `acp_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;

    if (!cleanPrompt) {
      return {
        ok: false,
        taskId,
        status: 'failed',
        stopReason: 'empty_prompt',
        output: '',
        toolsUsed: 0,
        durationMs: 0,
        loopDetected: false,
        stalled: false,
        diagnostic: 'La instrucción para delegar está vacía.',
        formattedForClaude: 'Error al delegar tarea: la instrucción estaba vacía.',
      };
    }

    if (!proc || !sessionId) {
      const conn = await connect();
      if (!conn.ok) {
        return {
          ok: false,
          taskId,
          status: 'failed',
          stopReason: 'connect_failed',
          output: '',
          toolsUsed: 0,
          durationMs: 0,
          loopDetected: false,
          stalled: false,
          diagnostic: conn.error,
          formattedForClaude: `No se pudo conectar el agente local ACP: ${conn.error}`,
        };
      }
    }

    if (activeTaskId) {
      return {
        ok: false,
        taskId,
        status: 'failed',
        stopReason: 'busy',
        output: '',
        toolsUsed: 0,
        durationMs: 0,
        loopDetected: false,
        stalled: false,
        diagnostic: 'El agente ACP ya está ejecutando otra tarea.',
        formattedForClaude: 'El agente local ACP está ocupado con otra tarea en este momento.',
      };
    }

    const startedMs = Date.now();
    activeTaskId = taskId;
    activePrompt = cleanPrompt;
    activeToolTitle = '';
    activeToolCount = 0;
    activeOutput = '';
    activeStartedAt = new Date(startedMs).toISOString();
    activeTaskAbortReason = null;
    activeTaskAutoApprove = Boolean(params.autoApprovePermissions);
    activeMaxToolsForTask = params.maxToolCalls ?? maxToolCalls;
    activeStallMsForTask = params.stallTimeoutMs ?? stallTimeoutMs;
    recentFingerprints.length = 0;
    consecutiveFailedSameTool = 0;
    lastFailedToolKey = '';
    toolInfoById.clear();
    status = 'running';
    lastError = null;
    touchActivity();

    const record: AcpTaskRecord = {
      id: taskId,
      prompt: cleanPrompt,
      source: params.source || 'claude-web',
      status: 'running',
      createdAt: activeStartedAt,
      toolCallsCount: 0,
      outputPreview: '',
    };
    tasks.unshift(record);
    if (tasks.length > MAX_TASKS) tasks.length = MAX_TASKS;

    startWatchdog();
    emit();

    try {
      const result = (await sendRpcRequest(
        'session/prompt',
        {
          sessionId,
          prompt: [{ type: 'text', text: cleanPrompt }],
        },
        10 * 60_000, // 10 min techo absoluto (watchdog de inactividad vigila stalls reales)
      )) as Record<string, unknown>;

      const durationMs = Date.now() - startedMs;
      const stopReason = typeof result?.stopReason === 'string' ? result.stopReason : 'end_turn';
      const usageObj =
        result?.usage && typeof result.usage === 'object'
          ? (result.usage as Record<string, unknown>)
          : null;
      const usageTokens =
        usageObj && typeof usageObj.totalTokens === 'number' ? usageObj.totalTokens : undefined;

      const abort = getAbortReason();
      const finalStatus: AcpTaskRecord['status'] = abort
        ? abort.status
        : stopReason === 'cancelled'
          ? 'cancelled'
          : 'completed';

      record.status = finalStatus;
      record.finishedAt = new Date().toISOString();
      record.durationMs = durationMs;
      record.stopReason = stopReason;
      record.toolCallsCount = activeToolCount;
      record.lastToolTitle = activeToolTitle || undefined;
      record.outputPreview = activeOutput.trim().slice(0, 600);
      record.diagnostic = abort?.diagnostic;
      record.usageTokens = usageTokens;

      const output = activeOutput.trim();
      const formatted = formatAcpResultForClaude({
        agentName: agentName || preset,
        model: currentModel,
        status: finalStatus,
        stopReason,
        toolsUsed: activeToolCount,
        durationMs,
        output,
        diagnostic: abort?.diagnostic,
      });

      return {
        ok: finalStatus === 'completed',
        taskId,
        status: finalStatus,
        stopReason,
        output,
        toolsUsed: activeToolCount,
        durationMs,
        loopDetected: finalStatus === 'loop_detected',
        stalled: finalStatus === 'stalled',
        diagnostic: abort?.diagnostic,
        usageTokens,
        formattedForClaude: formatted,
      };
    } catch (err) {
      const durationMs = Date.now() - startedMs;
      const msg = err instanceof Error ? err.message : String(err);
      const abort = getAbortReason();
      const finalStatus: AcpTaskRecord['status'] = abort ? abort.status : 'failed';

      record.status = finalStatus;
      record.finishedAt = new Date().toISOString();
      record.durationMs = durationMs;
      record.toolCallsCount = activeToolCount;
      record.lastToolTitle = activeToolTitle || undefined;
      record.outputPreview = activeOutput.trim().slice(0, 600);
      record.diagnostic = abort?.diagnostic || msg;

      const formatted = formatAcpResultForClaude({
        agentName: agentName || preset,
        model: currentModel,
        status: finalStatus,
        stopReason: 'error',
        toolsUsed: activeToolCount,
        durationMs,
        output: activeOutput.trim(),
        diagnostic: record.diagnostic,
      });

      return {
        ok: false,
        taskId,
        status: finalStatus,
        stopReason: 'error',
        output: activeOutput.trim(),
        toolsUsed: activeToolCount,
        durationMs,
        loopDetected: finalStatus === 'loop_detected',
        stalled: finalStatus === 'stalled',
        diagnostic: record.diagnostic,
        formattedForClaude: formatted,
      };
    } finally {
      stopWatchdog();
      activeTaskId = null;
      activeTaskAutoApprove = false;
      activeToolTitle = '';
      activeStartedAt = null;
      pendingPermissionWaiter = null;
      const stNow = getCurrentStatus();
      if (proc && sessionId && stNow !== 'loop_detected' && stNow !== 'stalled') {
        status = 'idle';
      }
      emit();
    }
  }

  function respondPermission(optionIdOrAction: string): boolean {
    if (!pendingPermissionWaiter) return false;
    const { rpcId, info } = pendingPermissionWaiter;
    pendingPermissionWaiter = null;

    let selectedId: string | null = null;
    if (optionIdOrAction === 'allow') {
      selectedId = pickPreferredOptionId(info.options, true);
    } else if (optionIdOrAction === 'reject') {
      selectedId = pickPreferredOptionId(info.options, false);
    } else {
      const match = info.options.find((o) => o.optionId === optionIdOrAction);
      selectedId = match ? match.optionId : null;
    }

    writeRpc({
      jsonrpc: '2.0',
      id: rpcId,
      result: selectedId
        ? { outcome: { outcome: 'selected', optionId: selectedId } }
        : { outcome: { outcome: 'cancelled' } },
    });

    if (activeTaskId) {
      status = 'running';
    } else if (proc && sessionId) {
      status = 'idle';
    }
    touchActivity();
    emit();
    return true;
  }

  function cancelActiveTask(reason = 'Tarea cancelada manualmente por el usuario.'): void {
    if (!activeTaskId) return;
    triggerWatchdogAbort('cancelled', reason);
  }

  async function setModel(modelValue: string): Promise<boolean> {
    if (!proc || !sessionId || !modelValue) return false;
    try {
      await sendRpcRequest(
        'session/set_config_option',
        {
          sessionId,
          configId: 'model',
          value: modelValue,
        },
        10_000,
      );
      currentModel = modelValue;
      emit();
      return true;
    } catch {
      return false;
    }
  }

  async function cycleModel(): Promise<string | null> {
    if (availableModels.length === 0) return null;
    const idx = availableModels.findIndex((m) => m.value === currentModel);
    const next = availableModels[(idx + 1) % availableModels.length];
    if (!next) return null;
    const ok = await setModel(next.value);
    return ok ? next.value : null;
  }

  return {
    getSnapshot,
    subscribe(listener) {
      listeners.add(listener);
      listener(getSnapshot());
      return () => {
        listeners.delete(listener);
      };
    },
    connect,
    disconnect,
    delegateTask,
    respondPermission,
    cancelActiveTask,
    toggleAutoApprovePermissions() {
      const next: TimedAutoApproveMode = isAutoApproveActive() ? 'none' : 'always';
      setAutoApproveMode(next);
      return next !== 'none';
    },
    setAutoApprovePermissions(enabled: boolean) {
      setAutoApproveMode(enabled ? 'always' : 'none');
      return enabled;
    },
    setAutoApproveMode,
    setModel,
    cycleModel,
    clearTasks() {
      tasks.length = 0;
      recentTools.length = 0;
      emit();
    },
  };
}
