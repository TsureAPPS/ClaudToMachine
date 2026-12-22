import { hostname } from 'node:os';
import { readActiveSession } from './session-store.ts';
import {
  APP_NAME,
  APP_VERSION,
  DEFAULT_HOST,
  DEFAULT_PORT,
  type BridgeSnapshot,
  type ExecuteResponse,
  type McpTaskItem,
} from './types.ts';

export const MCP_PROTOCOL_VERSION = '2024-11-05';

export interface McpToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
  };
}

export const MCP_TOOL_DEFINITIONS: McpToolDefinition[] = [
  {
    name: 'run_command',
    description:
      'Ejecuta un comando de shell en la máquina local a través de ClaudToMachine (respeta el modo AUTO/CONFIRMAR y devuelve stdout, stderr y exitCode).',
    inputSchema: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'Comando de shell a ejecutar en el equipo local.',
        },
        cwd: {
          type: 'string',
          description: 'Directorio de trabajo opcional (absoluto o relativo al CWD del servidor).',
        },
        timeoutMs: {
          type: 'number',
          description: 'Tiempo máximo de ejecución en milisegundos (opcional).',
        },
      },
      required: ['command'],
    },
  },
  {
    name: 'send_task_to_claude',
    description:
      'Envía un mensaje, pregunta o tarea al chat abierto de Claude Web en Chrome. Puede esperar la respuesta completa de Claude (incluyendo comandos [CTM:RUN] que Claude ejecute).',
    inputSchema: {
      type: 'object',
      properties: {
        message: {
          type: 'string',
          description: 'Texto de la tarea o mensaje a enviar al chat abierto de Claude.',
        },
        waitForReply: {
          type: 'boolean',
          description: 'Si es true, espera hasta que Claude termine de responder y devuelve su respuesta (default: false).',
        },
        timeoutMs: {
          type: 'number',
          description: 'Tiempo máximo de espera en ms cuando waitForReply es true (default: 60000, máx: 180000).',
        },
      },
      required: ['message'],
    },
  },
  {
    name: 'get_claude_chat',
    description:
      'Obtiene los mensajes recientes, el título y el estado actual (streaming, listo, confirmaciones pendientes) del chat abierto en claude.ai.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: {
          type: 'number',
          description: 'Cantidad máxima de mensajes recientes a devolver (default: 10, máx: 25).',
        },
      },
    },
  },
  {
    name: 'send_ctm_protocol',
    description:
      'Envía al chat abierto de Claude el prompt estándar del protocolo [CTM:RUN] para habilitar la ejecución automática de comandos.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'queue_task',
    description:
      'Registra una tarea estructurada en ClaudToMachine (visible en el panel Modo MCP). Opcionalmente puede ejecutar un comando local o enviarla al chat de Claude.',
    inputSchema: {
      type: 'object',
      properties: {
        title: {
          type: 'string',
          description: 'Título corto de la tarea.',
        },
        instructions: {
          type: 'string',
          description: 'Descripción o instrucciones detalladas de la tarea.',
        },
        command: {
          type: 'string',
          description: 'Comando opcional asociado a la tarea.',
        },
        executeNow: {
          type: 'boolean',
          description: 'Si es true y se proporcionó command, ejecuta el comando inmediatamente.',
        },
        sendToClaude: {
          type: 'boolean',
          description: 'Si es true, envía la tarea al chat abierto de Claude en Chrome.',
        },
      },
      required: ['title', 'instructions'],
    },
  },
  {
    name: 'list_tasks',
    description: 'Lista las tareas recibidas desde clientes MCP y su estado actual.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'delegate_to_agent',
    description:
      'Delega una tarea compleja a la IA de terminal conectada por protocolo ACP (ej. OpenCode) con control estructurado de estado, permisos y detección de ciclos/bloqueos.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Instrucción completa de la tarea a delegar al agente local ACP.',
        },
        maxToolCalls: {
          type: 'number',
          description: 'Límite máximo de llamadas a herramientas para evitar ciclos (default: 30).',
        },
        stallTimeoutMs: {
          type: 'number',
          description: 'Tiempo máximo sin actividad en ms antes de cancelar por bloqueo (default: 90000).',
        },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'get_machine_status',
    description:
      'Devuelve el estado del puente local ClaudToMachine: sistema operativo, shell, CWD, modo AUTO/CONFIRMAR, estado de Chrome/Claude y últimos comandos.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
];

export interface McpExecutionBridge {
  getSnapshot(): BridgeSnapshot;
  executeCommandFromMcp(params: {
    command: string;
    cwd?: string;
    timeoutMs?: number;
    source: string;
  }): Promise<ExecuteResponse>;
  sendTaskToClaude(params: {
    message: string;
    waitForReply?: boolean;
    timeoutMs?: number;
  }): Promise<{ ok: boolean; sent?: boolean; reply?: string; error?: string }>;
  sendCtmProtocol(): { ok: boolean; id?: string; error?: string };
  recordTask(params: {
    title: string;
    instructions: string;
    command?: string;
    executeNow?: boolean;
    sendToClaude?: boolean;
  }): Promise<McpTaskItem>;
  delegateToAcpAgent(params: {
    prompt: string;
    maxToolCalls?: number;
    stallTimeoutMs?: number;
  }): Promise<{
    ok: boolean;
    status: string;
    stopReason: string;
    output: string;
    toolsUsed: number;
    durationMs: number;
    loopDetected: boolean;
    stalled: boolean;
    diagnostic?: string;
  }>;
  logToolStart(tool: string, transport: 'http' | 'stdio', summary: string): string;
  logToolFinish(eventId: string, ok: boolean, durationMs: number, error?: string): void;
}

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method?: string;
  params?: Record<string, unknown>;
}

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: {
    code: number;
    message: string;
    data?: unknown;
  };
}

function summarizeArgs(tool: string, args: Record<string, unknown>): string {
  if (tool === 'run_command') {
    return typeof args.command === 'string' ? args.command.trim().slice(0, 72) : '';
  }
  if (tool === 'send_task_to_claude') {
    return typeof args.message === 'string' ? args.message.trim().slice(0, 72) : '';
  }
  if (tool === 'queue_task') {
    return typeof args.title === 'string' ? args.title.trim().slice(0, 72) : '';
  }
  if (tool === 'delegate_to_agent') {
    return typeof args.prompt === 'string' ? args.prompt.trim().slice(0, 72) : '';
  }
  if (tool === 'get_claude_chat') {
    return `limit=${typeof args.limit === 'number' ? args.limit : 10}`;
  }
  return tool;
}

function mcpTextResult(data: unknown, isError = false): {
  content: Array<{ type: 'text'; text: string }>;
  isError?: boolean;
} {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return isError
    ? { content: [{ type: 'text', text }], isError: true }
    : { content: [{ type: 'text', text }] };
}

export async function handleMcpJsonRpcRequest(
  rawBody: unknown,
  bridge: McpExecutionBridge,
  transport: 'http' | 'stdio' = 'http',
): Promise<JsonRpcResponse | null> {
  if (!rawBody || typeof rawBody !== 'object') {
    return {
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600, message: 'Solicitud JSON-RPC inválida.' },
    };
  }

  const req = rawBody as JsonRpcRequest;
  const id = req.id !== undefined ? req.id : null;
  const method = typeof req.method === 'string' ? req.method : '';

  // Notificaciones sin id (por ejemplo notifications/initialized) no requieren respuesta
  if (method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'initialize') {
    const requestedVersion =
      req.params && typeof req.params.protocolVersion === 'string'
        ? req.params.protocolVersion
        : MCP_PROTOCOL_VERSION;
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: requestedVersion,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo: {
          name: 'claudtomachine',
          version: APP_VERSION,
        },
        instructions:
          'ClaudToMachine MCP bridge: usa run_command para ejecutar comandos locales, send_task_to_claude para enviar tareas al chat abierto de Claude Web y queue_task para registrar tareas en la TUI.',
      },
    };
  }

  if (method === 'ping') {
    return { jsonrpc: '2.0', id, result: {} };
  }

  if (method === 'tools/list') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        tools: MCP_TOOL_DEFINITIONS,
      },
    };
  }

  if (method === 'resources/list') {
    return { jsonrpc: '2.0', id, result: { resources: [] } };
  }

  if (method === 'prompts/list') {
    return { jsonrpc: '2.0', id, result: { prompts: [] } };
  }

  if (method === 'tools/call') {
    const params = req.params && typeof req.params === 'object' ? req.params : {};
    const toolName = typeof params.name === 'string' ? params.name : '';
    const args =
      params.arguments && typeof params.arguments === 'object'
        ? (params.arguments as Record<string, unknown>)
        : {};

    if (!toolName) {
      return {
        jsonrpc: '2.0',
        id,
        error: { code: -32602, message: 'Falta el parámetro "name" en tools/call.' },
      };
    }

    const startedAt = performance.now();
    const eventId = bridge.logToolStart(toolName, transport, summarizeArgs(toolName, args));

    try {
      let toolResult: { content: Array<{ type: 'text'; text: string }>; isError?: boolean };

      switch (toolName) {
        case 'run_command': {
          const command = typeof args.command === 'string' ? args.command.trim() : '';
          if (!command) {
            throw new Error('El parámetro "command" es obligatorio.');
          }
          const res = await bridge.executeCommandFromMcp({
            command,
            cwd: typeof args.cwd === 'string' ? args.cwd : undefined,
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
            source: `mcp-${transport}`,
          });
          toolResult = mcpTextResult(
            {
              ok: res.ok,
              exitCode: res.exitCode,
              durationMs: res.durationMs,
              cwd: res.cwd,
              shell: res.shell,
              stdout: res.stdout,
              stderr: res.stderr,
              timedOut: res.timedOut,
              rejected: Boolean(res.rejected),
              error: res.error,
            },
            !res.ok,
          );
          break;
        }

        case 'send_task_to_claude': {
          const message = typeof args.message === 'string' ? args.message.trim() : '';
          if (!message) {
            throw new Error('El parámetro "message" es obligatorio.');
          }
          const res = await bridge.sendTaskToClaude({
            message,
            waitForReply: Boolean(args.waitForReply),
            timeoutMs: typeof args.timeoutMs === 'number' ? args.timeoutMs : undefined,
          });
          toolResult = mcpTextResult(res, !res.ok);
          break;
        }

        case 'get_claude_chat': {
          const limitRaw = typeof args.limit === 'number' ? Math.floor(args.limit) : 10;
          const limit = Math.min(25, Math.max(1, limitRaw));
          const snap = bridge.getSnapshot();
          const rs = snap.remoteState;
          toolResult = mcpTextResult({
            connected: Boolean(snap.remoteConnected && rs?.connected),
            claudeReady: Boolean(snap.remoteConnected && rs?.claudeReady),
            convId: rs?.convId ?? null,
            convTitle: rs?.convTitle ?? null,
            url: rs?.url ?? '',
            streaming: Boolean(rs?.streaming),
            pendingConfirm: rs?.pendingConfirm ?? null,
            messages: (rs?.messages ?? []).slice(-limit),
          });
          break;
        }

        case 'send_ctm_protocol': {
          const res = bridge.sendCtmProtocol();
          toolResult = mcpTextResult(res, !res.ok);
          break;
        }

        case 'queue_task': {
          const title = typeof args.title === 'string' ? args.title.trim() : '';
          const instructions = typeof args.instructions === 'string' ? args.instructions.trim() : '';
          if (!title || !instructions) {
            throw new Error('Los parámetros "title" e "instructions" son obligatorios.');
          }
          const task = await bridge.recordTask({
            title,
            instructions,
            command: typeof args.command === 'string' ? args.command.trim() : undefined,
            executeNow: Boolean(args.executeNow),
            sendToClaude: Boolean(args.sendToClaude),
          });
          toolResult = mcpTextResult(task, task.status === 'failed');
          break;
        }

        case 'list_tasks': {
          const snap = bridge.getSnapshot();
          toolResult = mcpTextResult({
            total: snap.mcpTasks.length,
            tasks: snap.mcpTasks,
          });
          break;
        }

        case 'delegate_to_agent': {
          const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : '';
          if (!prompt) {
            throw new Error('El parámetro "prompt" es obligatorio.');
          }
          const res = await bridge.delegateToAcpAgent({
            prompt,
            maxToolCalls: typeof args.maxToolCalls === 'number' ? args.maxToolCalls : undefined,
            stallTimeoutMs: typeof args.stallTimeoutMs === 'number' ? args.stallTimeoutMs : undefined,
          });
          toolResult = mcpTextResult(res, !res.ok);
          break;
        }

        case 'get_machine_status': {
          const snap = bridge.getSnapshot();
          toolResult = mcpTextResult({
            app: APP_NAME,
            version: APP_VERSION,
            hostname: hostname(),
            platform: process.platform,
            arch: process.arch,
            shell: snap.shell,
            cwd: snap.cwd,
            port: snap.port,
            autoApprove: snap.autoApprove,
            mcpEnabled: snap.mcpEnabled,
            chromeConnected: Boolean(snap.remoteConnected || snap.lastExtensionSeenAt),
            claudeReady: Boolean(snap.remoteConnected && snap.remoteState?.claudeReady),
            convTitle: snap.remoteState?.convTitle ?? null,
            totalExecuted: snap.totalExecuted,
            pendingApprovals: snap.pendingJobs.length,
            recentCommands: snap.history.slice(0, 5).map((j) => ({
              id: j.id,
              command: j.command,
              status: j.status,
              exitCode: j.exitCode,
              durationMs: j.durationMs,
            })),
          });
          break;
        }

        default: {
          bridge.logToolFinish(
            eventId,
            false,
            Math.round(performance.now() - startedAt),
            `Herramienta desconocida: ${toolName}`,
          );
          return {
            jsonrpc: '2.0',
            id,
            error: { code: -32601, message: `Herramienta MCP desconocida: ${toolName}` },
          };
        }
      }

      const durationMs = Math.round(performance.now() - startedAt);
      bridge.logToolFinish(eventId, !toolResult.isError, durationMs);
      return {
        jsonrpc: '2.0',
        id,
        result: toolResult,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      bridge.logToolFinish(eventId, false, Math.round(performance.now() - startedAt), msg);
      return {
        jsonrpc: '2.0',
        id,
        result: mcpTextResult({ ok: false, error: msg }, true),
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Método MCP no soportado: ${method}` },
  };
}

export function buildMcpStdioConfigSnippet(): string {
  return JSON.stringify(
    {
      mcpServers: {
        claudtomachine: {
          command: 'claudtomachine',
          args: ['mcp'],
        },
      },
    },
    null,
    2,
  );
}

export function buildMcpHttpConfigSnippet(
  host: string,
  port: number,
  token: string,
  requireAuth: boolean,
): string {
  const entry: Record<string, unknown> = {
    url: `http://${host}:${port}/mcp`,
  };
  if (requireAuth) {
    entry.headers = {
      Authorization: `Bearer ${token}`,
    };
  }
  return JSON.stringify(
    {
      mcpServers: {
        claudtomachine: entry,
      },
    },
    null,
    2,
  );
}

// ===========================================================================
// Puente MCP por stdio (`claudtomachine mcp`) hacia la CLI activa
// ===========================================================================

function writeStdioJson(payload: JsonRpcResponse): void {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function resolveBridgeEndpoint(opts?: {
  port?: number;
  token?: string;
}): Promise<{ url: string; token: string } | null> {
  const saved = readActiveSession();
  const host = saved?.host || DEFAULT_HOST;
  const port = opts?.port ?? saved?.port ?? DEFAULT_PORT;
  const token = opts?.token ?? saved?.token ?? '';

  try {
    const res = await fetch(`http://${host}:${port}/api/health`, {
      headers: token ? { Authorization: `Bearer ${token}` } : {},
      signal: AbortSignal.timeout(1200),
    });
    if (res.ok) {
      return { url: `http://${host}:${port}/mcp`, token };
    }
  } catch {
    // Servidor no disponible en ese puerto
  }
  return null;
}

export async function runMcpStdioBridge(opts?: {
  port?: number;
  token?: string;
}): Promise<void> {
  let buffer = '';

  const processLine = async (rawLine: string): Promise<void> => {
    const trimmed = rawLine.trim();
    if (!trimmed) return;

    let req: JsonRpcRequest;
    try {
      req = JSON.parse(trimmed) as JsonRpcRequest;
    } catch {
      writeStdioJson({
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'JSON inválido en entrada stdio.' },
      });
      return;
    }

    const method = typeof req.method === 'string' ? req.method : '';
    const id = req.id !== undefined ? req.id : null;

    if (method.startsWith('notifications/')) {
      return;
    }

    // Responder handshake y listado localmente aunque la CLI principal aún no esté abierta
    if (method === 'initialize') {
      const requestedVersion =
        req.params && typeof req.params.protocolVersion === 'string'
          ? req.params.protocolVersion
          : MCP_PROTOCOL_VERSION;
      writeStdioJson({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: requestedVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'claudtomachine', version: APP_VERSION },
        },
      });
      return;
    }

    if (method === 'ping') {
      writeStdioJson({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      writeStdioJson({ jsonrpc: '2.0', id, result: { tools: MCP_TOOL_DEFINITIONS } });
      return;
    }

    if (method === 'resources/list') {
      writeStdioJson({ jsonrpc: '2.0', id, result: { resources: [] } });
      return;
    }

    if (method === 'prompts/list') {
      writeStdioJson({ jsonrpc: '2.0', id, result: { prompts: [] } });
      return;
    }

    const endpoint = await resolveBridgeEndpoint(opts);
    if (!endpoint) {
      writeStdioJson({
        jsonrpc: '2.0',
        id,
        result: mcpTextResult(
          {
            ok: false,
            error:
              'ClaudToMachine no está en ejecución. Inicia "claudtomachine" en una terminal (opción 4 · Modo MCP) y vuelve a intentar.',
          },
          true,
        ),
      });
      return;
    }

    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-CTM-MCP-Transport': 'stdio',
      };
      if (endpoint.token) {
        headers.Authorization = `Bearer ${endpoint.token}`;
      }

      const res = await fetch(endpoint.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(req),
      });

      const data = (await res.json().catch(() => null)) as JsonRpcResponse | null;
      if (data && data.jsonrpc === '2.0') {
        writeStdioJson(data);
        return;
      }

      writeStdioJson({
        jsonrpc: '2.0',
        id,
        result: mcpTextResult(
          {
            ok: false,
            error: (data as { error?: string } | null)?.error || `Error HTTP ${res.status} desde el puente local.`,
          },
          true,
        ),
      });
    } catch (err) {
      writeStdioJson({
        jsonrpc: '2.0',
        id,
        result: mcpTextResult(
          {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          },
          true,
        ),
      });
    }
  };

  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) {
    buffer += String(chunk);
    let newlineIdx = buffer.indexOf('\n');
    while (newlineIdx >= 0) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      await processLine(line);
      newlineIdx = buffer.indexOf('\n');
    }
  }
  if (buffer.trim()) {
    await processLine(buffer);
  }
}
