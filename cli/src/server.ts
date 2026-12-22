import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { detectShell, executeCommand } from './executor.ts';
import {
  APP_NAME,
  APP_VERSION,
  type BridgeSnapshot,
  type CommandJob,
  type ExecuteRequest,
  type ExecuteResponse,
  type HealthResponse,
  type ServerConfig,
} from './types.ts';

const MAX_HISTORY = 50;
const APPROVAL_TIMEOUT_MS = 120_000;

interface PendingApproval {
  job: CommandJob;
  resolveDecision: (approved: boolean, reason?: string) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface BridgeController {
  readonly server: ReturnType<typeof Bun.serve>;
  getSnapshot(): BridgeSnapshot;
  subscribe(listener: (snapshot: BridgeSnapshot) => void): () => void;
  approveJob(jobId: string): boolean;
  rejectJob(jobId: string, reason?: string): boolean;
  setAutoApprove(enabled: boolean): boolean;
  toggleAutoApprove(): boolean;
  clearHistory(): void;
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
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-CTM-Token',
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

export function createBridgeServer(config: ServerConfig): BridgeController {
  const startedAt = Date.now();
  const shellInfo = detectShell();
  let autoApprove = config.autoApprove;
  let pairedOrigin: string | null = null;
  let lastExtensionSeenAt: string | null = null;
  let totalExecuted = 0;

  const history: CommandJob[] = [];
  const pendingMap = new Map<string, PendingApproval>();
  const listeners = new Set<(snapshot: BridgeSnapshot) => void>();

  function getSnapshot(): BridgeSnapshot {
    return {
      host: config.host,
      port: config.port,
      token: config.token,
      cwd: config.cwd,
      shell: shellInfo.label,
      autoApprove,
      autoPair: config.autoPair,
      pairedOrigin,
      pendingJobs: Array.from(pendingMap.values()).map((entry) => ({ ...entry.job })),
      history: history.map((item) => ({ ...item })),
      lastExtensionSeenAt,
      totalExecuted,
    };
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

  function setAutoApprove(enabled: boolean): boolean {
    autoApprove = Boolean(enabled);
    if (autoApprove && pendingMap.size > 0) {
      for (const entry of Array.from(pendingMap.values())) {
        entry.resolveDecision(true);
      }
    }
    emit();
    return autoApprove;
  }

  const server = Bun.serve({
    hostname: config.host,
    port: config.port,
    async fetch(req: Request): Promise<Response> {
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

      if (req.method === 'GET' && url.pathname === '/api/health') {
        if (isExtensionOrigin(origin) || authValid) {
          lastExtensionSeenAt = new Date().toISOString();
          emit();
        }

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
          autoApprove,
          autoPair: config.autoPair,
          pendingCount: pendingMap.size,
          authValid,
          uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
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
            autoApprove,
            shell: shellInfo.label,
            cwd: config.cwd,
            platform: process.platform,
            arch: process.arch,
          },
          origin,
          200,
        );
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
            autoApprove,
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

      if (req.method === 'POST' && url.pathname === '/api/execute') {
        let body: ExecuteRequest;
        try {
          body = (await req.json()) as ExecuteRequest;
        } catch {
          return jsonResponse({ ok: false, error: 'Cuerpo JSON inválido.' }, origin, 400);
        }

        const command = typeof body.command === 'string' ? body.command.trim() : '';
        if (!command) {
          return jsonResponse(
            { ok: false, error: 'El campo "command" no puede estar vacío.' },
            origin,
            400,
          );
        }

        const targetCwd =
          typeof body.cwd === 'string' && body.cwd.trim().length > 0
            ? resolve(config.cwd, body.cwd.trim())
            : config.cwd;

        if (!existsSync(targetCwd) || !statSync(targetCwd).isDirectory()) {
          return jsonResponse(
            { ok: false, error: `El directorio de trabajo no existe: ${targetCwd}` },
            origin,
            400,
          );
        }

        const jobId = `job_${Date.now().toString(36)}_${randomBytes(3).toString('hex')}`;
        const job: CommandJob = {
          id: jobId,
          command,
          cwd: targetCwd,
          source: typeof body.source === 'string' && body.source ? body.source : 'chrome-extension',
          status: autoApprove ? 'running' : 'pending_approval',
          createdAt: new Date().toISOString(),
        };

        pushHistory(job);

        if (!autoApprove) {
          const decision = await waitForApproval(job);
          if (!decision.approved) {
            job.status = 'rejected';
            job.finishedAt = new Date().toISOString();
            job.error = decision.reason ?? 'Comando rechazado.';
            pushHistory(job);

            const rejectedPayload: ExecuteResponse = {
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
            };
            return jsonResponse(rejectedPayload, origin, 403);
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

          const responsePayload: ExecuteResponse = {
            ...result,
            id: job.id,
            ok: result.exitCode === 0 && !result.timedOut,
            command: job.command,
            timestamp: job.finishedAt,
          };
          return jsonResponse(responsePayload, origin, 200);
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          job.status = 'failed';
          job.finishedAt = new Date().toISOString();
          job.error = message;
          pushHistory(job);

          return jsonResponse(
            {
              id: job.id,
              ok: false,
              command: job.command,
              error: message,
              timestamp: job.finishedAt,
            },
            origin,
            500,
          );
        }
      }

      return jsonResponse({ ok: false, error: `Ruta no encontrada: ${url.pathname}` }, origin, 404);
    },
  });

  return {
    server,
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
    toggleAutoApprove() {
      return setAutoApprove(!autoApprove);
    },
    clearHistory() {
      history.length = 0;
      emit();
    },
    stop() {
      for (const entry of pendingMap.values()) {
        clearTimeout(entry.timer);
        entry.resolveDecision(false, 'Servidor detenido por el usuario.');
      }
      pendingMap.clear();
      server.stop(true);
    },
  };
}
