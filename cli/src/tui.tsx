import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useApp, useInput, useStdout } from 'ink';
import { homedir } from 'node:os';
import { copyToClipboard } from './clipboard.ts';
import { ACP_PRESETS } from './acp-client.ts';
import {
  installExtensionToUserDir,
  openDirectoryInExplorer,
  type ExtensionInstallResult,
} from './extension-installer.ts';
import {
  buildMcpHttpConfigSnippet,
  buildMcpStdioConfigSnippet,
  MCP_TOOL_DEFINITIONS,
} from './mcp.ts';
import type { BridgeController } from './server.ts';
import {
  APP_NAME,
  APP_VERSION,
  type BridgeSnapshot,
  type CommandJob,
  type TuiMode,
} from './types.ts';

interface AppProps {
  controller: BridgeController;
  initialMode?: TuiMode;
}

interface TranscriptLine {
  key: string;
  prefix?: string;
  prefixColor?: string;
  text: string;
  color?: string;
  bold?: boolean;
  dimColor?: boolean;
}

// Paleta inspirada en OpenCode TUI
const THEME = {
  accent: '#fab283',     // durazno/coral característico de OpenCode
  ai: '#7aa2f7',         // azul suave para Claude / streaming
  ok: '#9ece6a',         // verde suave
  warn: '#e0af68',       // ámbar/oro para confirmaciones
  err: '#f7768e',        // rojo suave
  tag: '#bb9af7',        // violeta para etiquetas [CTM:RUN]
  text: '#e6edf3',       // texto principal claro
  muted: '#7c8499',      // texto secundario
  border: '#3b4261',     // líneas sutiles
} as const;

const LOGO_WIDE = [
  '█▀▀ █   ▄▀█ █ █ █▀▄   ▀█▀ █▀█   █▀▄▀█ ▄▀█ █▀▀ █ █ █ █▄ █ █▀▀',
  '█▄▄ █▄▄ █▀█ █▄█ █▄▀    █  █▄█   █ ▀ █ █▀█ █▄▄ █▀█ █ █ ▀█ ██▄',
];

const MENU_OPTIONS: Array<{
  key: string;
  mode: Exclude<TuiMode, 'menu'>;
  title: string;
  subtitle: string;
  tag: string;
}> = [
  {
    key: '1',
    mode: 'install',
    title: 'Instalar extensión Chrome',
    subtitle: 'Extrae o actualiza los archivos embebidos y abre la guía paso a paso',
    tag: 'setup',
  },
  {
    key: '2',
    mode: 'logs',
    title: 'Modo Log Listening',
    subtitle: 'Monitor del puente local, aprobaciones manuales y salidas en vivo',
    tag: 'monitor',
  },
  {
    key: '3',
    mode: 'remote',
    title: 'Modo Remote Web',
    subtitle: 'Terminal interactiva conectada al chat abierto de Claude + ejecución [CTM:RUN]',
    tag: 'chat',
  },
  {
    key: '4',
    mode: 'mcp',
    title: 'Modo MCP',
    subtitle: 'Expone herramientas MCP (stdio y HTTP) para que otra IA envíe tareas y comandos',
    tag: 'mcp',
  },
  {
    key: '5',
    mode: 'agent',
    title: 'Modo Agente ACP',
    subtitle: 'Conecta una IA de terminal (OpenCode/ACP) para delegar tareas con control de permisos y ciclos',
    tag: 'acp',
  },
];

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('es-ES', { hour12: false });
  } catch {
    return '--:--:--';
  }
}

function shortenPath(fullPath: string, maxLen = 48): string {
  const home = homedir();
  const normalized = home && fullPath.startsWith(home) ? `~${fullPath.slice(home.length)}` : fullPath;
  if (normalized.length <= maxLen) return normalized;
  return `…${normalized.slice(normalized.length - Math.max(8, maxLen - 1))}`;
}

function truncateLine(text: string, maxLen = 78): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, Math.max(1, maxLen - 1))}…`;
}

function wrapText(text: string, maxWidth: number): string[] {
  const width = Math.max(16, maxWidth);
  const result: string[] = [];
  const rawLines = text.replace(/\r\n/g, '\n').replace(/\t/g, '  ').split('\n');

  for (const rawLine of rawLines) {
    if (rawLine.length === 0) {
      result.push('');
      continue;
    }

    let remaining = rawLine;
    while (remaining.length > width) {
      let splitAt = remaining.lastIndexOf(' ', width);
      if (splitAt < Math.floor(width * 0.35)) {
        splitAt = width;
      }
      result.push(remaining.slice(0, splitAt));
      remaining = remaining.slice(splitAt).replace(/^ /, '');
    }
    result.push(remaining);
  }

  return result;
}

function isAutoCommandResultMessage(text: string): boolean {
  const trimmed = text.trim();
  return (
    /^Comando ejecutado\b/i.test(trimmed) ||
    /^Comando agot[oó] el tiempo l[ií]mite/i.test(trimmed) ||
    /^Resultados del lote\b/i.test(trimmed) ||
    /^Resultado del agente delegado\b/i.test(trimmed) ||
    /^El usuario rechaz[oó] ejecutar este comando/i.test(trimmed)
  );
}

// Spinner + barra animada deslizante (estilo bloque clásico)
const SPINNER_FRAMES = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] as const;

function buildAnimatedProgressBar(tick: number, width = 24): string {
  const safeWidth = Math.max(12, width);
  const seg = '▓████▓';
  const segLen = seg.length;
  const travel = Math.max(1, safeWidth - segLen);
  const cycle = travel * 2;
  const rawPos = tick % cycle;
  const pos = rawPos <= travel ? rawPos : cycle - rawPos;
  return `${'░'.repeat(pos)}${seg}${'░'.repeat(safeWidth - segLen - pos)}`;
}

function getStatusBadge(job: CommandJob): { symbol: string; color: string; label: string } {
  switch (job.status) {
    case 'pending_approval':
      return { symbol: '?', color: THEME.warn, label: 'pend' };
    case 'running':
      return { symbol: '●', color: THEME.ai, label: 'run ' };
    case 'completed':
      return { symbol: '✓', color: THEME.ok, label: 'ok  ' };
    case 'rejected':
      return { symbol: '⊘', color: THEME.tag, label: 'rech' };
    case 'failed':
      return { symbol: '✗', color: THEME.err, label: 'err ' };
  }
}

function stripCtmRunBlocks(text: string): {
  cleaned: string;
  hasCtmBlock: boolean;
  streamingCtmBlock: boolean;
} {
  const hasCtmBlock = /\[CTM:(?:RUN|DELEGATE)/i.test(text);
  if (!hasCtmBlock) {
    return { cleaned: text.trim(), hasCtmBlock: false, streamingCtmBlock: false };
  }

  // 1) Elimina bloques completos [CTM:RUN...] ... [/CTM:RUN] y [CTM:DELEGATE...] ... [/CTM:DELEGATE]
  let cleaned = text.replace(/\[CTM:RUN[^\]]*\][\s\S]*?\[\/CTM:RUN\]/gi, '');
  cleaned = cleaned.replace(/\[CTM:DELEGATE[^\]]*\][\s\S]*?\[\/CTM:DELEGATE\]/gi, '');
  // 2) Detecta y oculta bloques abiertos aún en streaming
  const streamingCtmBlock = /\[CTM:(?:RUN|DELEGATE)/i.test(cleaned);
  cleaned = cleaned.replace(/\[CTM:(?:RUN|DELEGATE)[^\]]*\][\s\S]*$/gi, '');
  // 3) Oculta bloques de código inline "# [CTM:RUN]"
  cleaned = cleaned.replace(/```[^\n]*\n\s*#\s*\[CTM:RUN[^\]]*\][\s\S]*?(?:```|$)/gi, '');
  cleaned = cleaned.replace(/\n{3,}/g, '\n\n').trim();

  return { cleaned, hasCtmBlock, streamingCtmBlock };
}

function buildRemoteTranscriptLines(
  snapshot: BridgeSnapshot,
  maxWidth: number,
  hiddenMessageCount: number,
): TranscriptLine[] {
  const lines: TranscriptLine[] = [];
  const messages = snapshot.remoteState?.messages ?? [];
  const visibleMessages = hiddenMessageCount > 0 ? messages.slice(hiddenMessageCount) : messages;

  let seq = 0;
  const pushLine = (line: Omit<TranscriptLine, 'key'>) => {
    seq += 1;
    lines.push({ key: `ln_${seq}`, ...line });
  };

  for (const msg of visibleMessages) {
    if (msg.role === 'human') {
      // Oculta las respuestas automáticas de salida de comandos enviadas por el puente
      if (isAutoCommandResultMessage(msg.text)) {
        continue;
      }

      // Si es el primer mensaje enviado con el protocolo CTM+ACP antepuesto, mostramos limpio solo el mensaje del usuario
      const autoProtoMarker = 'Primera instrucción del usuario (actúa directamente siguiendo el protocolo anterior, sin repetir las reglas):';
      let displayHumanText = msg.text;
      let hasAutoProtoTag = false;
      const markerIdx = msg.text.indexOf(autoProtoMarker);
      if (markerIdx >= 0) {
        displayHumanText = msg.text.slice(markerIdx + autoProtoMarker.length).trim();
        hasAutoProtoTag = true;
      }

      const wrapped = wrapText(displayHumanText, maxWidth - 4);
      wrapped.forEach((line, idx) => {
        pushLine({
          prefix: '┃ ',
          prefixColor: THEME.accent,
          text: idx === 0 && hasAutoProtoTag ? `[CTM+ACP] ${line}` : line,
          color: THEME.text,
          bold: idx === 0,
        });
      });
      pushLine({ text: '' });
      continue;
    }

    const stripped = stripCtmRunBlocks(msg.text);
    // Si el turno solo contenía un bloque [CTM:RUN], se oculta y solo se ve la barra de carga
    if (!stripped.cleaned) {
      continue;
    }

    pushLine({
      prefix: '◆ ',
      prefixColor: THEME.ai,
      text: msg.streaming ? 'Claude  ·  generando...' : 'Claude',
      color: THEME.ai,
      bold: true,
    });

    const body = stripped.cleaned;
    let inCodeBlock = false;
    for (const rawLine of body.split('\n')) {
      const trimmedLine = rawLine.trim();
      if (trimmedLine.startsWith('```')) {
        inCodeBlock = !inCodeBlock;
        const lang = trimmedLine.slice(3).trim();
        pushLine({
          prefix: '  │ ',
          prefixColor: THEME.border,
          text: inCodeBlock ? (lang ? `── ${lang}` : '── code') : '──',
          color: THEME.muted,
        });
        continue;
      }

      for (const wrapped of wrapText(rawLine, maxWidth - (inCodeBlock ? 5 : 3))) {
        if (inCodeBlock) {
          pushLine({
            prefix: '  │ ',
            prefixColor: THEME.border,
            text: wrapped,
            color: THEME.warn,
          });
        } else {
          pushLine({
            prefix: '  ',
            text: wrapped,
            color: THEME.text,
          });
        }
      }
    }
    pushLine({ text: '' });
  }

  for (const out of snapshot.pendingOutgoing) {
    const statusLabel =
      out.status === 'sending'
        ? 'enviando...'
        : out.status === 'failed'
          ? `error: ${out.error || 'no enviado'}`
          : 'enviado';
    const barColor = out.status === 'failed' ? THEME.err : THEME.accent;
    const wrapped = wrapText(out.text, maxWidth - 4);
    wrapped.forEach((line, idx) => {
      pushLine({
        prefix: '┃ ',
        prefixColor: barColor,
        text: idx === 0 ? `${line}  (${statusLabel})` : line,
        color: out.status === 'failed' ? THEME.err : THEME.text,
        dimColor: out.status === 'sending',
      });
    });
    pushLine({ text: '' });
  }

  while (lines.length > 0 && lines[lines.length - 1]?.text === '' && !lines[lines.length - 1]?.prefix) {
    lines.pop();
  }

  return lines;
}

export function ClaudToMachineApp({
  controller,
  initialMode = 'menu',
}: AppProps): React.ReactElement {
  const { exit } = useApp();
  const { stdout } = useStdout();

  const [termSize, setTermSize] = useState(() => ({
    rows: stdout?.rows ?? 30,
    columns: stdout?.columns ?? 100,
  }));

  const [snapshot, setSnapshot] = useState<BridgeSnapshot>(() => controller.getSnapshot());
  const [mode, setMode] = useState<TuiMode>(initialMode);
  const [menuIndex, setMenuIndex] = useState<number>(0);
  const [notice, setNotice] = useState<string>('Listo');

  // Estado del instalador de extensión
  const [extensionGuide, setExtensionGuide] = useState<ExtensionInstallResult | null>(null);
  const [isExtractingExt, setIsExtractingExt] = useState<boolean>(false);

  // Estado del modo Remote Web
  const [inputValue, setInputValue] = useState<string>('');
  const [cursorPos, setCursorPos] = useState<number>(0);
  const [promptHistory, setPromptHistory] = useState<string[]>([]);
  const [historyCursor, setHistoryCursor] = useState<number>(-1);
  const [scrollOffset, setScrollOffset] = useState<number>(0);
  const [hiddenMessageCount, setHiddenMessageCount] = useState<number>(0);
  const [awaitingReplyBaseCount, setAwaitingReplyBaseCount] = useState<number | null>(null);
  const [animTick, setAnimTick] = useState<number>(0);
  const [loadingStartedAt, setLoadingStartedAt] = useState<number | null>(null);
  const [approvalChoice, setApprovalChoice] = useState<0 | 1>(0);
  const [mcpViewTab, setMcpViewTab] = useState<'tools' | 'config'>('tools');
  const [acpPermChoice, setAcpPermChoice] = useState<number>(0);
  const [acpInputOpen, setAcpInputOpen] = useState<boolean>(false);
  const [acpInputText, setAcpInputText] = useState<string>('');
  const [acpActionIndex, setAcpActionIndex] = useState<number>(0);
  const [acpModelPickerOpen, setAcpModelPickerOpen] = useState<boolean>(false);
  const [acpModelIndex, setAcpModelIndex] = useState<number>(0);
  const [acpAgentPickerOpen, setAcpAgentPickerOpen] = useState<boolean>(false);
  const [acpAgentIndex, setAcpAgentIndex] = useState<number>(0);
  const [acpCustomCmdOpen, setAcpCustomCmdOpen] = useState<boolean>(false);
  const [acpCustomCmdText, setAcpCustomCmdText] = useState<string>('');

  useEffect(() => {
    return controller.subscribe((next) => {
      setSnapshot(next);
    });
  }, [controller]);

  useEffect(() => {
    if (!stdout) return;
    const onResize = () => {
      setTermSize({
        rows: stdout.rows ?? 30,
        columns: stdout.columns ?? 100,
      });
    };
    stdout.on('resize', onResize);
    return () => {
      stdout.off('resize', onResize);
    };
  }, [stdout]);

  const currentConvId = snapshot.remoteState?.convId ?? null;
  useEffect(() => {
    setHiddenMessageCount(0);
    setScrollOffset(0);
    setAwaitingReplyBaseCount(null);
  }, [currentConvId]);

  const assistantMsgCount = useMemo(
    () => (snapshot.remoteState?.messages ?? []).filter((m) => m.role === 'assistant').length,
    [snapshot.remoteState?.messages],
  );

  useEffect(() => {
    if (awaitingReplyBaseCount === null) return;
    const isStreamingNow = Boolean(snapshot.remoteState?.streaming);
    const hasFailedOutgoing = snapshot.pendingOutgoing.some((o) => o.status === 'failed');
    if (isStreamingNow || assistantMsgCount > awaitingReplyBaseCount || hasFailedOutgoing) {
      setAwaitingReplyBaseCount(null);
      return;
    }
    const timer = setTimeout(() => {
      setAwaitingReplyBaseCount(null);
    }, 25_000);
    return () => clearTimeout(timer);
  }, [awaitingReplyBaseCount, assistantMsgCount, snapshot.remoteState?.streaming, snapshot.pendingOutgoing]);

  const triggerInstallExtension = () => {
    if (isExtractingExt) return;
    setIsExtractingExt(true);
    setNotice('Extrayendo extensión...');
    void installExtensionToUserDir({ copyPath: true })
      .then((res) => {
        setExtensionGuide(res);
        setNotice(
          res.copiedPath
            ? `Extensión v${res.version} extraída y ruta copiada`
            : `Extensión v${res.version} lista en ${shortenPath(res.dir, 36)}`,
        );
      })
      .catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        setNotice(`Error al extraer: ${msg}`);
      })
      .finally(() => {
        setIsExtractingExt(false);
      });
  };

  const openMode = (next: TuiMode) => {
    setMode(next);
    if (next === 'install') {
      if (!extensionGuide) {
        triggerInstallExtension();
      } else {
        setNotice('Guía de extensión Chrome');
      }
      return;
    }
    if (next === 'logs') {
      setNotice('Log Listening activo');
      return;
    }
    if (next === 'remote') {
      setScrollOffset(0);
      controller.requestRemoteSync();
      setNotice('Remote Web listo · usa /help para ver comandos');
      return;
    }
    if (next === 'mcp') {
      controller.requestRemoteSync();
      setNotice('Modo MCP listo · otra IA puede conectarse por stdio o HTTP');
      return;
    }
    if (next === 'agent') {
      setAcpInputOpen(false);
      setAcpModelPickerOpen(false);
      setAcpAgentPickerOpen(false);
      setAcpCustomCmdOpen(false);
      setAcpActionIndex(0);
      setNotice('Modo Agente ACP · usa ↑/↓ + Enter para elegir acción');
      return;
    }
    setNotice('Menú principal');
  };

  useEffect(() => {
    if (initialMode === 'install' && !extensionGuide) {
      triggerInstallExtension();
    } else if (initialMode === 'remote') {
      controller.requestRemoteSync();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const activeCliPending = snapshot.pendingJobs[0] ?? null;
  const activeExtConfirm = snapshot.remoteState?.pendingConfirm ?? null;
  const activeAcpPerm = snapshot.acp.pendingPermission ?? null;
  const hasAnyPendingApproval = Boolean(activeCliPending || activeExtConfirm);
  const activePendingKey = activeCliPending?.id ?? activeExtConfirm?.itemId ?? null;
  const activeAcpPermKey = activeAcpPerm?.requestId ?? null;

  useEffect(() => {
    setApprovalChoice(0);
  }, [activePendingKey]);

  useEffect(() => {
    setAcpPermChoice(0);
  }, [activeAcpPermKey]);

  const approveActivePending = () => {
    if (activeCliPending) {
      controller.approveJob(activeCliPending.id);
      setNotice(`Aprobado: ${truncateLine(activeCliPending.command, 48)}`);
      return true;
    }
    if (activeExtConfirm) {
      const sent = controller.sendRemoteDockAction('approve', activeExtConfirm.itemId);
      setNotice(
        sent
          ? `Aprobado: ${truncateLine(activeExtConfirm.command, 48)}`
          : 'No se pudo enviar aprobación a Chrome',
      );
      return true;
    }
    return false;
  };

  const rejectActivePending = () => {
    if (activeCliPending) {
      controller.rejectJob(activeCliPending.id);
      setNotice(`Rechazado: ${truncateLine(activeCliPending.command, 48)}`);
      return true;
    }
    if (activeExtConfirm) {
      const sent = controller.sendRemoteDockAction('reject', activeExtConfirm.itemId);
      setNotice(
        sent
          ? `Rechazado: ${truncateLine(activeExtConfirm.command, 48)}`
          : 'No se pudo enviar rechazo a Chrome',
      );
      return true;
    }
    return false;
  };

  const handleRemoteSubmit = (rawText: string) => {
    const trimmed = rawText.trim();
    if (!trimmed) return;

    setInputValue('');
    setCursorPos(0);
    setHistoryCursor(-1);
    setScrollOffset(0);
    setPromptHistory((prev) => {
      if (prev[prev.length - 1] === trimmed) return prev;
      return [...prev.slice(-39), trimmed];
    });

    if (trimmed.startsWith('/')) {
      const [cmdRaw] = trimmed.split(/\s+/);
      const cmd = (cmdRaw || '').toLowerCase();

      if (cmd === '/menu' || cmd === '/back') {
        openMode('menu');
        return;
      }
      if (cmd === '/logs' || cmd === '/log') {
        openMode('logs');
        return;
      }
      if (cmd === '/install' || cmd === '/ext') {
        openMode('install');
        return;
      }
      if (cmd === '/mcp') {
        openMode('mcp');
        return;
      }
      if (cmd === '/agent' || cmd === '/acp') {
        openMode('agent');
        return;
      }
      if (cmd === '/quit' || cmd === '/exit') {
        controller.stop();
        exit();
        return;
      }
      if (cmd === '/auto') {
        const nextAuto = controller.toggleAutoApprove();
        setNotice(nextAuto ? 'Modo AUTO activado' : 'Modo CONFIRMAR activado');
        return;
      }
      if (cmd === '/prompt') {
        const res = controller.sendRemotePrompt();
        if (res.ok) setAwaitingReplyBaseCount(assistantMsgCount);
        setNotice(res.ok ? 'Protocolo [CTM:RUN] enviado' : res.error || 'Error al enviar protocolo');
        return;
      }
      if (cmd === '/sync') {
        controller.requestRemoteSync();
        setNotice('Sincronizando con Claude...');
        return;
      }
      if (cmd === '/clear') {
        setHiddenMessageCount(snapshot.remoteState?.messages.length ?? 0);
        controller.clearRemoteOutgoing();
        controller.clearHistory();
        setScrollOffset(0);
        setNotice('Vista limpiada');
        return;
      }
      if (cmd === '/resume') {
        const ok = controller.sendRemoteDockAction('resume');
        setNotice(ok ? 'Cadena reanudada' : 'Extensión no conectada');
        return;
      }
      if (cmd === '/reset') {
        const ok = controller.sendRemoteDockAction('reset');
        setNotice(ok ? 'Contador reiniciado' : 'Extensión no conectada');
        return;
      }
      if (cmd === '/stop' || cmd === '/pause') {
        const ok = controller.sendRemoteDockAction('pause');
        setNotice(ok ? 'Cadena pausada' : 'Extensión no conectada');
        return;
      }
      if (cmd === '/top') {
        setScrollOffset(maxScrollOffset);
        setNotice('Inicio de la conversación');
        return;
      }
      if (cmd === '/bottom' || cmd === '/end') {
        setScrollOffset(0);
        setNotice('Final de la conversación');
        return;
      }
      if (cmd === '/help') {
        setNotice('/prompt · /auto · /sync · /top · /bottom · /resume · /reset · /clear · /logs · /menu');
        return;
      }
    }

    const isNewEmptyChat = Boolean(
      snapshot.remoteConnected &&
        snapshot.remoteState?.claudeReady &&
        snapshot.remoteState.messages.length === 0 &&
        snapshot.pendingOutgoing.length === 0 &&
        (!snapshot.remoteState.convId || /\/new(?:[/?#]|$)/i.test(snapshot.remoteState.url || '')),
    );

    const res = controller.sendRemoteMessage(trimmed, {
      mode: 'replace',
      autoSend: true,
      prependProtocol: isNewEmptyChat,
    });
    if (res.ok) {
      setAwaitingReplyBaseCount(assistantMsgCount);
      setNotice(
        isNewEmptyChat
          ? 'Chat nuevo detectado · protocolo CTM+ACP incluido en el primer mensaje'
          : 'Mensaje enviado',
      );
    } else {
      setNotice(res.error || 'No se pudo enviar');
    }
  };

  const runningRemoteJob = snapshot.history.find((job) => job.status === 'running') ?? null;
  const hadRunningJobRef = useRef<boolean>(false);

  // Cuando termina un comando en Remote Web, mantiene la barra activa hasta que Claude responda
  useEffect(() => {
    const isRunning = Boolean(runningRemoteJob);
    if (hadRunningJobRef.current && !isRunning && mode === 'remote') {
      setAwaitingReplyBaseCount(assistantMsgCount);
    }
    hadRunningJobRef.current = isRunning;
  }, [runningRemoteJob, mode, assistantMsgCount]);

  const isStreamingCtmCommand = useMemo(() => {
    const msgs = snapshot.remoteState?.messages ?? [];
    const lastMsg = msgs[msgs.length - 1];
    if (!lastMsg || lastMsg.role !== 'assistant' || !lastMsg.streaming) return false;
    const stripped = stripCtmRunBlocks(lastMsg.text);
    return stripped.streamingCtmBlock || (stripped.hasCtmBlock && !stripped.cleaned);
  }, [snapshot.remoteState?.messages]);

  const acpIsBusy = snapshot.acp.status === 'running' || snapshot.acp.status === 'connecting';
  const sendingOutgoing = snapshot.pendingOutgoing.some((o) => o.status === 'sending');
  const remoteLoadingState = useMemo(() => {
    if (snapshot.acp.status === 'running') {
      return {
        label: `Agente ${snapshot.acp.agentName || 'ACP'} ejecutando (${snapshot.acp.activeToolCount} tools)...`,
        color: THEME.tag,
      };
    }
    if (runningRemoteJob || isStreamingCtmCommand) {
      return {
        label: 'Ejecutando comando...',
        color: THEME.accent,
      };
    }
    if (sendingOutgoing) {
      return {
        label: 'Enviando a Claude...',
        color: THEME.accent,
      };
    }
    if (snapshot.remoteState?.streaming) {
      return {
        label: 'Claude está respondiendo...',
        color: THEME.ai,
      };
    }
    if (awaitingReplyBaseCount !== null) {
      return {
        label: 'Esperando respuesta de Claude...',
        color: THEME.warn,
      };
    }
    return null;
  }, [
    snapshot.acp.status,
    snapshot.acp.agentName,
    snapshot.acp.activeToolCount,
    runningRemoteJob,
    isStreamingCtmCommand,
    sendingOutgoing,
    snapshot.remoteState?.streaming,
    awaitingReplyBaseCount,
  ]);

  useEffect(() => {
    const animateNow =
      (mode === 'remote' && Boolean(remoteLoadingState)) || (mode === 'agent' && acpIsBusy);
    if (!animateNow) {
      setLoadingStartedAt(null);
      return;
    }
    setLoadingStartedAt((prev) => prev ?? Date.now());
    const timer = setInterval(() => {
      setAnimTick((prev) => (prev + 1) % 10_000);
    }, 85);
    return () => clearInterval(timer);
  }, [mode, remoteLoadingState, acpIsBusy]);

  const contentWidth = Math.max(40, termSize.columns - 4);
  // Reservamos 2 columnas a la derecha para la barra de scroll y margen de seguridad contra auto-wrap
  const transcriptTextWidth = Math.max(28, contentWidth - 4);
  const remoteTranscriptLines = useMemo(
    () => buildRemoteTranscriptLines(snapshot, transcriptTextWidth, hiddenMessageCount),
    [snapshot, transcriptTextWidth, hiddenMessageCount],
  );

  const composerInputWidth = Math.max(20, contentWidth - 4);
  const composerInputRows = Math.max(1, Math.ceil((inputValue.length + 1) / composerInputWidth));
  const reservedRemoteRows =
    2 + // cabecera con borde inferior
    1 + // marginTop del área de conversación
    (activeAcpPerm || hasAnyPendingApproval ? 5 : 0) +
    (snapshot.remoteState?.chainPausedReason === 'limit' && !hasAnyPendingApproval && !activeAcpPerm ? 2 : 0) +
    (remoteLoadingState ? 2 : 0) +
    (1 + composerInputRows + 1) + // marginTop + líneas de input + fila de metadata del composer
    1 + // pie de estado
    1; // margen de seguridad inferior de Ink
  const remoteViewportRows = Math.max(5, termSize.rows - reservedRemoteRows);
  const maxScrollOffset = Math.max(0, remoteTranscriptLines.length - remoteViewportRows);
  const clampedScrollOffset = Math.min(scrollOffset, maxScrollOffset);

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      controller.stop();
      exit();
      return;
    }

    // -----------------------------------------------------------------------
    // 1) MENÚ DE INICIO
    // -----------------------------------------------------------------------
    if (mode === 'menu') {
      if (key.upArrow || input === 'k') {
        setMenuIndex((prev) => (prev + MENU_OPTIONS.length - 1) % MENU_OPTIONS.length);
        return;
      }
      if (key.downArrow || input === 'j') {
        setMenuIndex((prev) => (prev + 1) % MENU_OPTIONS.length);
        return;
      }
      if (key.return) {
        const selected = MENU_OPTIONS[menuIndex];
        if (selected) openMode(selected.mode);
        return;
      }
      if (input === '1') {
        setMenuIndex(0);
        openMode('install');
        return;
      }
      if (input === '2') {
        setMenuIndex(1);
        openMode('logs');
        return;
      }
      if (input === '3') {
        setMenuIndex(2);
        openMode('remote');
        return;
      }
      if (input === '4') {
        setMenuIndex(3);
        openMode('mcp');
        return;
      }
      if (input === '5') {
        setMenuIndex(4);
        openMode('agent');
        return;
      }
      if (hasAnyPendingApproval) {
        if (input.toLowerCase() === 'y') {
          approveActivePending();
          return;
        }
        if (input.toLowerCase() === 'n') {
          rejectActivePending();
          return;
        }
      }
      if (input.toLowerCase() === 'a') {
        const nextAuto = controller.toggleAutoApprove();
        setNotice(nextAuto ? 'Modo AUTO activado' : 'Modo CONFIRMAR activado');
        return;
      }
      if (key.escape || input.toLowerCase() === 'q') {
        controller.stop();
        exit();
      }
      return;
    }

    // -----------------------------------------------------------------------
    // 2) PANEL INSTALAR EXTENSIÓN
    // -----------------------------------------------------------------------
    if (mode === 'install') {
      if (key.escape || input.toLowerCase() === 'm' || input.toLowerCase() === 'b') {
        openMode('menu');
        return;
      }
      if (input.toLowerCase() === 'q') {
        controller.stop();
        exit();
        return;
      }
      if (input.toLowerCase() === 'r') {
        triggerInstallExtension();
        return;
      }
      if (!extensionGuide) return;

      if (input.toLowerCase() === 'c') {
        void copyToClipboard(extensionGuide.dir).then((ok) => {
          setNotice(ok ? 'Ruta copiada al portapapeles' : 'No se pudo copiar la ruta');
        });
        return;
      }
      if (input.toLowerCase() === 'u') {
        void copyToClipboard('chrome://extensions').then((ok) => {
          setNotice(ok ? 'chrome://extensions copiada' : 'No se pudo copiar la URL');
        });
        return;
      }
      if (input.toLowerCase() === 'o') {
        const opened = openDirectoryInExplorer(extensionGuide.dir);
        setNotice(opened ? 'Carpeta abierta en explorador' : 'No se pudo abrir explorador');
      }
      return;
    }

    // -----------------------------------------------------------------------
    // 3) PANEL MODO LOG LISTENING
    // -----------------------------------------------------------------------
    if (mode === 'logs') {
      if (hasAnyPendingApproval) {
        if (input.toLowerCase() === 'y' || key.return) {
          approveActivePending();
          return;
        }
        if (input.toLowerCase() === 'n') {
          rejectActivePending();
          return;
        }
      }

      if (key.escape || input.toLowerCase() === 'm') {
        openMode('menu');
        return;
      }
      if (key.tab || input === '3') {
        openMode('remote');
        return;
      }
      if (input.toLowerCase() === 'e' || input === '1') {
        openMode('install');
        return;
      }
      if (input.toLowerCase() === 'q') {
        controller.stop();
        exit();
        return;
      }
      if (input.toLowerCase() === 'a') {
        const nextAuto = controller.toggleAutoApprove();
        setNotice(nextAuto ? 'Modo AUTO activado' : 'Modo CONFIRMAR activado');
        return;
      }
      if (input.toLowerCase() === 'c') {
        void copyToClipboard(snapshot.token).then((ok) => {
          setNotice(ok ? 'Token copiado' : 'Copia el token manualmente');
        });
        return;
      }
      if (input.toLowerCase() === 'l') {
        controller.clearHistory();
        setNotice('Historial limpiado');
      }
      return;
    }

    // -----------------------------------------------------------------------
    // 5) PANEL MODO MCP (Opción 4)
    // -----------------------------------------------------------------------
    if (mode === 'mcp') {
      if (hasAnyPendingApproval) {
        if (key.leftArrow || key.upArrow) {
          setApprovalChoice(0);
          return;
        }
        if (key.rightArrow || key.downArrow) {
          setApprovalChoice(1);
          return;
        }
        if (key.tab) {
          setApprovalChoice((prev) => (prev === 0 ? 1 : 0));
          return;
        }
        if (key.return) {
          if (approvalChoice === 0) approveActivePending();
          else rejectActivePending();
          return;
        }
      }

      if (key.escape || input.toLowerCase() === 'b') {
        openMode('menu');
        return;
      }
      if (input.toLowerCase() === 'q') {
        controller.stop();
        exit();
        return;
      }
      if (input.toLowerCase() === 'm') {
        const nextEnabled = controller.toggleMcpEnabled();
        setNotice(nextEnabled ? 'Servidor MCP HTTP activado' : 'Servidor MCP pausado');
        return;
      }
      if (input.toLowerCase() === 'k') {
        const nextAuth = controller.toggleMcpRequireAuth();
        setNotice(
          nextAuth
            ? 'MCP HTTP ahora exige token Bearer'
            : 'MCP HTTP abierto en 127.0.0.1 sin token (solo local)',
        );
        return;
      }
      if (input.toLowerCase() === 'v' || key.tab) {
        setMcpViewTab((prev) => (prev === 'tools' ? 'config' : 'tools'));
        return;
      }
      if (input.toLowerCase() === 'c') {
        const snippet = buildMcpStdioConfigSnippet();
        void copyToClipboard(snippet).then((ok) => {
          setNotice(ok ? 'Config JSON MCP (stdio) copiada al portapapeles' : 'No se pudo copiar');
        });
        return;
      }
      if (input.toLowerCase() === 'h') {
        const snippet = buildMcpHttpConfigSnippet(
          snapshot.host,
          snapshot.port,
          snapshot.token,
          snapshot.mcpRequireAuth,
        );
        void copyToClipboard(snippet).then((ok) => {
          setNotice(ok ? 'Config JSON MCP (HTTP) copiada al portapapeles' : 'No se pudo copiar');
        });
        return;
      }
      if (input.toLowerCase() === 't') {
        void copyToClipboard(snapshot.token).then((ok) => {
          setNotice(ok ? 'Token Bearer copiado al portapapeles' : 'No se pudo copiar el token');
        });
        return;
      }
      if (input.toLowerCase() === 'a') {
        const nextAuto = controller.toggleAutoApprove();
        setNotice(nextAuto ? 'Modo AUTO activado' : 'Modo CONFIRMAR activado');
        return;
      }
      if (input.toLowerCase() === 'l') {
        controller.clearMcpHistory();
        setNotice('Actividad y tareas MCP limpiadas');
      }
      return;
    }

    // -----------------------------------------------------------------------
    // 6) PANEL MODO AGENTE ACP (Opción 5 — Delegación a IA de terminal)
    // -----------------------------------------------------------------------
    if (mode === 'agent') {
      const acpActions = ['connect', 'switch_agent', 'model', 'cancel', 'perms', 'task', 'clear'] as const;

      const openAgentPicker = () => {
        const curIdx = ACP_PRESETS.findIndex((p) => p.id === snapshot.acp.preset);
        setAcpAgentIndex(curIdx >= 0 ? curIdx : 0);
        setAcpAgentPickerOpen(true);
        setNotice('Elige un agente ACP con ↑/↓ + Enter (incluye comando personalizado)');
      };

      const openModelPicker = () => {
        const models = snapshot.acp.availableModels;
        if (models.length === 0) {
          setNotice('Conecta el agente ACP primero para listar y elegir modelos');
          return;
        }
        const curIdx = models.findIndex((m) => m.value === snapshot.acp.currentModel);
        setAcpModelIndex(curIdx >= 0 ? curIdx : 0);
        setAcpModelPickerOpen(true);
        setNotice('Selecciona un modelo con ↑/↓ y pulsa Enter (Esc cierra)');
      };

      const runAcpAction = (action: (typeof acpActions)[number]) => {
        if (action === 'connect') {
          if (snapshot.acp.status === 'disconnected' || snapshot.acp.status === 'error') {
            setNotice(`Conectando a ${snapshot.acp.preset}...`);
            void controller.acp.connect().then((res) => {
              setNotice(
                res.ok
                  ? `Agente ACP conectado (${controller.acp.getSnapshot().agentName})`
                  : `Error ACP: ${res.error || 'no disponible'}`,
              );
            });
          } else {
            controller.acp.disconnect();
            setAcpModelPickerOpen(false);
            setNotice('Agente ACP desconectado');
          }
          return;
        }
        if (action === 'switch_agent') {
          openAgentPicker();
          return;
        }
        if (action === 'model') {
          openModelPicker();
          return;
        }
        if (action === 'cancel') {
          if (snapshot.acp.activeTaskId) {
            controller.acp.cancelActiveTask();
            setNotice('Cancelando tarea del agente ACP...');
          } else {
            setNotice('No hay ninguna tarea activa para cancelar');
          }
          return;
        }
        if (action === 'perms') {
          const nextAuto = controller.acp.toggleAutoApprovePermissions();
          setNotice(
            nextAuto
              ? 'Permisos ACP en modo AUTO (sin pausar)'
              : 'Permisos ACP en modo CONFIRMAR (preguntar en TUI)',
          );
          return;
        }
        if (action === 'task') {
          setAcpInputOpen(true);
          setAcpInputText('');
          setNotice('Escribe la tarea para el agente ACP y pulsa Enter (Esc cancela)');
          return;
        }
        if (action === 'clear') {
          controller.acp.clearTasks();
          setNotice('Historial de tareas ACP limpiado');
        }
      };

      // 1) Prioridad máxima: selector de permiso ACP activo
      if (activeAcpPerm && activeAcpPerm.options.length > 0) {
        const count = activeAcpPerm.options.length;
        if (key.leftArrow || key.upArrow) {
          setAcpPermChoice((prev) => (prev + count - 1) % count);
          return;
        }
        if (key.rightArrow || key.downArrow || key.tab) {
          setAcpPermChoice((prev) => (prev + 1) % count);
          return;
        }
        if (key.return) {
          const picked = activeAcpPerm.options[acpPermChoice] ?? activeAcpPerm.options[0];
          if (picked) {
            controller.acp.respondPermission(picked.optionId);
            setNotice(`Permiso ACP respondido: ${picked.name}`);
          }
          return;
        }
        if (key.escape) {
          controller.acp.respondPermission('reject');
          setNotice('Permiso ACP rechazado');
          return;
        }
        return;
      }

      // 2a) Input de comando ACP personalizado
      if (acpCustomCmdOpen) {
        if (key.escape) {
          setAcpCustomCmdOpen(false);
          setAcpCustomCmdText('');
          setNotice('Cancelado');
          return;
        }
        if (key.return) {
          const cmd = acpCustomCmdText.trim();
          setAcpCustomCmdOpen(false);
          setAcpCustomCmdText('');
          if (cmd) {
            setNotice(`Conectando comando personalizado: ${cmd}...`);
            void controller.acp.connect({ customCommand: cmd }).then((res) => {
              setNotice(
                res.ok
                  ? `Conectado a ${controller.acp.getSnapshot().agentName || cmd}`
                  : `Error ACP: ${res.error || 'falló el inicio'}`,
              );
            });
          }
          return;
        }
        if (key.backspace || key.delete) {
          setAcpCustomCmdText((prev) => prev.slice(0, -1));
          return;
        }
        if (!key.ctrl && !key.meta && input) {
          setAcpCustomCmdText((prev) => prev + input.replace(/[\r\n]/g, ' '));
        }
        return;
      }

      // 2b) Selector interactivo de agente ACP (presets + comando personalizado)
      if (acpAgentPickerOpen) {
        const totalChoices = ACP_PRESETS.length + 1; // +1 = comando personalizado
        if (key.escape) {
          setAcpAgentPickerOpen(false);
          setNotice('Selector de agente cerrado');
          return;
        }
        if (key.upArrow || input === 'k') {
          setAcpAgentIndex((prev) => (prev + totalChoices - 1) % totalChoices);
          return;
        }
        if (key.downArrow || input === 'j') {
          setAcpAgentIndex((prev) => (prev + 1) % totalChoices);
          return;
        }
        if (key.return) {
          setAcpAgentPickerOpen(false);
          if (acpAgentIndex === ACP_PRESETS.length) {
            setAcpCustomCmdOpen(true);
            setAcpCustomCmdText('');
            setNotice('Escribe el comando ACP (ej: agy acp, opencode acp, gemini --experimental-acp)');
            return;
          }
          const chosen = ACP_PRESETS[acpAgentIndex];
          if (chosen) {
            setNotice(`Conectando a ${chosen.label}...`);
            void controller.acp.connect({ preset: chosen.id }).then((res) => {
              setNotice(
                res.ok
                  ? `Conectado a ${controller.acp.getSnapshot().agentName || chosen.label}`
                  : `Error: ${res.error || 'no disponible'}`,
              );
            });
          }
          return;
        }
        return;
      }

      // 2c) Selector interactivo de modelo ACP
      if (acpModelPickerOpen) {
        const models = snapshot.acp.availableModels;
        if (key.escape) {
          setAcpModelPickerOpen(false);
          setNotice('Selector de modelo cerrado');
          return;
        }
        if (models.length === 0) {
          setAcpModelPickerOpen(false);
          return;
        }
        if (key.upArrow || input === 'k') {
          setAcpModelIndex((prev) => (prev + models.length - 1) % models.length);
          return;
        }
        if (key.downArrow || input === 'j') {
          setAcpModelIndex((prev) => (prev + 1) % models.length);
          return;
        }
        if (key.return) {
          const chosen = models[acpModelIndex];
          setAcpModelPickerOpen(false);
          if (chosen) {
            setNotice(`Aplicando modelo ${chosen.name}...`);
            void controller.acp.setModel(chosen.value).then((ok) => {
              setNotice(ok ? `Modelo activo: ${chosen.name}` : `No se pudo cambiar a ${chosen.name}`);
            });
          }
          return;
        }
        return;
      }

      // 3) Input manual de tarea
      if (acpInputOpen) {
        if (key.escape) {
          setAcpInputOpen(false);
          setAcpInputText('');
          setNotice('Entrada cancelada');
          return;
        }
        if (key.return) {
          const prompt = acpInputText.trim();
          setAcpInputOpen(false);
          setAcpInputText('');
          if (prompt) {
            setNotice('Delegando tarea al agente ACP...');
            void controller.acp
              .delegateTask({ prompt, source: 'tui' })
              .then((res) => {
                setNotice(
                  res.ok
                    ? `Tarea completada (${res.toolsUsed} tools, ${res.durationMs}ms)`
                    : `Agente terminó (${res.status}): ${truncateLine(res.diagnostic || '', 44)}`,
                );
              });
          }
          return;
        }
        if (key.backspace || key.delete) {
          setAcpInputText((prev) => prev.slice(0, -1));
          return;
        }
        if (!key.ctrl && !key.meta && input) {
          setAcpInputText((prev) => prev + input.replace(/[\r\n]/g, ' '));
        }
        return;
      }

      // 4) Menú interactivo principal del panel Agente ACP (↑/↓ + Enter)
      if (key.upArrow || key.leftArrow || input === 'k') {
        setAcpActionIndex((prev) => (prev + acpActions.length - 1) % acpActions.length);
        return;
      }
      if (key.downArrow || key.rightArrow || key.tab || input === 'j') {
        setAcpActionIndex((prev) => (prev + 1) % acpActions.length);
        return;
      }
      if (key.return) {
        const chosen = acpActions[acpActionIndex] ?? 'connect';
        runAcpAction(chosen);
        return;
      }
      if (key.escape || input.toLowerCase() === 'b') {
        openMode('menu');
        return;
      }
      if (input.toLowerCase() === 'q') {
        controller.stop();
        exit();
        return;
      }
      // Atajos directos opcionales
      if (input.toLowerCase() === 'c') {
        setAcpActionIndex(0);
        runAcpAction('connect');
        return;
      }
      if (input.toLowerCase() === 'g') {
        setAcpActionIndex(1);
        runAcpAction('switch_agent');
        return;
      }
      if (input.toLowerCase() === 'm') {
        setAcpActionIndex(2);
        runAcpAction('model');
        return;
      }
      if (input.toLowerCase() === 'x') {
        setAcpActionIndex(3);
        runAcpAction('cancel');
        return;
      }
      if (input.toLowerCase() === 'p') {
        setAcpActionIndex(4);
        runAcpAction('perms');
        return;
      }
      if (input.toLowerCase() === 'n') {
        setAcpActionIndex(5);
        runAcpAction('task');
        return;
      }
      if (input.toLowerCase() === 'l') {
        setAcpActionIndex(6);
        runAcpAction('clear');
      }
      return;
    }

    // -----------------------------------------------------------------------
    // 4) PANEL MODO REMOTE WEB
    // -----------------------------------------------------------------------
    if (mode === 'remote') {
      // Si el agente ACP pide permiso mientras estás en Remote Web, también puedes aprobarlo aquí
      if (activeAcpPerm && activeAcpPerm.options.length > 0) {
        const count = activeAcpPerm.options.length;
        if (key.leftArrow || key.upArrow) {
          setAcpPermChoice((prev) => (prev + count - 1) % count);
          return;
        }
        if (key.rightArrow || key.downArrow || key.tab) {
          setAcpPermChoice((prev) => (prev + 1) % count);
          return;
        }
        if (key.return) {
          const picked = activeAcpPerm.options[acpPermChoice] ?? activeAcpPerm.options[0];
          if (picked) {
            controller.acp.respondPermission(picked.optionId);
            setNotice(`Permiso ACP respondido: ${picked.name}`);
          }
          return;
        }
        if (key.escape) {
          controller.acp.respondPermission('reject');
          setNotice('Permiso ACP rechazado');
          return;
        }
        return;
      }

      // Mientras haya una aprobación pendiente, el foco está en el selector interactivo (←/→/↑/↓ + Enter)
      if (hasAnyPendingApproval) {
        if (key.pageUp || (key.ctrl && key.upArrow) || (key.shift && key.upArrow)) {
          const step = key.pageUp ? Math.max(4, Math.floor(remoteViewportRows / 2)) : 3;
          setScrollOffset((prev) => Math.min(maxScrollOffset, prev + step));
          return;
        }
        if (key.pageDown || (key.ctrl && key.downArrow) || (key.shift && key.downArrow)) {
          const step = key.pageDown ? Math.max(4, Math.floor(remoteViewportRows / 2)) : 3;
          setScrollOffset((prev) => Math.max(0, prev - step));
          return;
        }
        if (key.leftArrow || key.upArrow) {
          setApprovalChoice(0);
          return;
        }
        if (key.rightArrow || key.downArrow) {
          setApprovalChoice(1);
          return;
        }
        if (key.tab) {
          setApprovalChoice((prev) => (prev === 0 ? 1 : 0));
          return;
        }
        if (key.return) {
          if (approvalChoice === 0) {
            approveActivePending();
          } else {
            rejectActivePending();
          }
          return;
        }
        if (key.escape) {
          openMode('menu');
        }
        return;
      }

      if (key.ctrl && input.toLowerCase() === 'l') {
        setInputValue('');
        setCursorPos(0);
        setScrollOffset(0);
        return;
      }
      if (key.ctrl && input.toLowerCase() === 'u') {
        if (inputValue.length > 0) {
          setInputValue('');
          setCursorPos(0);
        } else {
          setScrollOffset((prev) =>
            Math.min(maxScrollOffset, prev + Math.max(4, Math.floor(remoteViewportRows / 2))),
          );
        }
        return;
      }
      if (key.ctrl && input.toLowerCase() === 'd') {
        setScrollOffset((prev) =>
          Math.max(0, prev - Math.max(4, Math.floor(remoteViewportRows / 2))),
        );
        return;
      }
      if (key.ctrl && input.toLowerCase() === 'p') {
        if (promptHistory.length > 0) {
          const nextIdx =
            historyCursor === -1 ? promptHistory.length - 1 : Math.max(0, historyCursor - 1);
          const item = promptHistory[nextIdx] ?? '';
          setHistoryCursor(nextIdx);
          setInputValue(item);
          setCursorPos(item.length);
        }
        return;
      }

      if (key.pageUp || (key.ctrl && key.upArrow) || (key.shift && key.upArrow)) {
        const step = key.pageUp ? Math.max(4, Math.floor(remoteViewportRows / 2)) : 3;
        setScrollOffset((prev) => Math.min(maxScrollOffset, prev + step));
        return;
      }
      if (key.pageDown || (key.ctrl && key.downArrow) || (key.shift && key.downArrow)) {
        const step = key.pageDown ? Math.max(4, Math.floor(remoteViewportRows / 2)) : 3;
        setScrollOffset((prev) => Math.max(0, prev - step));
        return;
      }

      if (key.escape) {
        if (inputValue.length > 0) {
          setInputValue('');
          setCursorPos(0);
          setHistoryCursor(-1);
          setNotice('Entrada limpiada · Esc otra vez para menú');
        } else if (clampedScrollOffset > 0) {
          setScrollOffset(0);
          setNotice('Volviste al final del chat · Esc otra vez para menú');
        } else {
          openMode('menu');
        }
        return;
      }

      if (key.tab) {
        openMode('logs');
        return;
      }

      if (key.return) {
        handleRemoteSubmit(inputValue);
        return;
      }

      if (key.leftArrow) {
        setCursorPos((pos) => Math.max(0, pos - 1));
        return;
      }
      if (key.rightArrow) {
        setCursorPos((pos) => Math.min(inputValue.length, pos + 1));
        return;
      }

      // Con entrada vacía (o ya haciendo scroll): ↑/↓ desplazan los mensajes largos sin esfuerzo
      if (key.upArrow) {
        if (maxScrollOffset > 0 && (inputValue.length === 0 || clampedScrollOffset > 0) && historyCursor === -1) {
          setScrollOffset((prev) => Math.min(maxScrollOffset, prev + 3));
          return;
        }
        if (promptHistory.length > 0) {
          const nextIdx =
            historyCursor === -1 ? promptHistory.length - 1 : Math.max(0, historyCursor - 1);
          const item = promptHistory[nextIdx] ?? '';
          setHistoryCursor(nextIdx);
          setInputValue(item);
          setCursorPos(item.length);
        }
        return;
      }

      if (key.downArrow) {
        if (clampedScrollOffset > 0 && historyCursor === -1) {
          setScrollOffset((prev) => Math.max(0, prev - 3));
          return;
        }
        if (historyCursor !== -1) {
          const nextIdx = historyCursor + 1;
          if (nextIdx >= promptHistory.length) {
            setHistoryCursor(-1);
            setInputValue('');
            setCursorPos(0);
          } else {
            const item = promptHistory[nextIdx] ?? '';
            setHistoryCursor(nextIdx);
            setInputValue(item);
            setCursorPos(item.length);
          }
        }
        return;
      }

      if (key.backspace || key.delete) {
        if (cursorPos > 0) {
          setInputValue((prev) => prev.slice(0, cursorPos - 1) + prev.slice(cursorPos));
          setCursorPos((pos) => Math.max(0, pos - 1));
        }
        return;
      }

      if (key.ctrl || key.meta) return;

      if (input) {
        const sanitized = input.replace(/\r\n/g, ' ').replace(/[\r\n]/g, ' ');
        if (sanitized.length > 0) {
          setInputValue((prev) => prev.slice(0, cursorPos) + sanitized + prev.slice(cursorPos));
          setCursorPos((pos) => pos + sanitized.length);
          setHistoryCursor(-1);
        }
      }
    }
  });

  const claudeReady = Boolean(snapshot.remoteConnected && snapshot.remoteState?.claudeReady);
  const claudeTabOpen = Boolean(snapshot.remoteConnected && snapshot.remoteState?.connected);
  const shortCwd = shortenPath(snapshot.cwd, Math.max(24, Math.floor(termSize.columns * 0.45)));

  // =========================================================================
  // RENDER: 1) MENÚ DE INICIO (OpenCode Home aesthetic)
  // =========================================================================
  if (mode === 'menu') {
    const showWideLogo = termSize.columns >= 68;
    return (
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        {/* Cabecera minimalista estilo OpenCode */}
        <Box flexDirection="column" marginBottom={1}>
          {showWideLogo ? (
            LOGO_WIDE.map((line, i) => (
              <Text key={i} color={i === 0 ? THEME.accent : THEME.text} bold>
                {line}
              </Text>
            ))
          ) : (
            <Text color={THEME.accent} bold>
              ◆ {APP_NAME.toUpperCase()}
            </Text>
          )}
          <Box marginTop={1} gap={2}>
            <Text color={THEME.muted}>v{APP_VERSION}</Text>
            <Text color={THEME.ok}>● :{snapshot.port}</Text>
            <Text color={snapshot.autoApprove ? THEME.ok : THEME.warn} bold>
              {snapshot.autoApprove ? 'AUTO' : 'CONFIRMAR'}
            </Text>
            <Text color={snapshot.remoteConnected ? THEME.ok : THEME.muted}>
              {snapshot.remoteConnected ? '● Chrome WS' : '○ Chrome'}
            </Text>
            <Text color={claudeReady ? THEME.ai : claudeTabOpen ? THEME.warn : THEME.muted}>
              {claudeReady
                ? `● Claude (${truncateLine(snapshot.remoteState?.convTitle || 'chat', 22)})`
                : claudeTabOpen
                  ? '◐ Claude sin input'
                  : '○ Sin Claude'}
            </Text>
          </Box>
        </Box>

        {/* Separador fino */}
        <Box
          borderStyle="single"
          borderTop={false}
          borderLeft={false}
          borderRight={false}
          borderBottom
          borderColor={THEME.border}
          marginBottom={1}
        />

        {/* Selector de modos con barra lateral izquierda estilo OpenCode */}
        <Box flexDirection="column" gap={1}>
          {MENU_OPTIONS.map((opt, idx) => {
            const selected = idx === menuIndex;
            return (
              <Box
                key={opt.key}
                borderStyle={selected ? 'bold' : 'single'}
                borderLeft
                borderTop={false}
                borderRight={false}
                borderBottom={false}
                borderColor={selected ? THEME.accent : THEME.border}
                paddingLeft={2}
                flexDirection="column"
              >
                <Box justifyContent="space-between">
                  <Text color={selected ? THEME.text : THEME.muted} bold={selected}>
                    <Text color={selected ? THEME.accent : THEME.muted} bold>
                      {opt.key}
                    </Text>
                    {'  '}
                    {opt.title}
                  </Text>
                  <Text color={selected ? THEME.accent : THEME.muted}>{opt.tag}</Text>
                </Box>
                <Text color={THEME.muted}>{opt.subtitle}</Text>
              </Box>
            );
          })}
        </Box>

        {hasAnyPendingApproval ? (
          <Box
            marginTop={1}
            borderStyle="bold"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.warn}
            paddingLeft={2}
            flexDirection="column"
          >
            <Text color={THEME.warn} bold>
              ⚠ Comando esperando aprobación ({activeCliPending ? 'CLI' : 'Extensión'})
            </Text>
            <Text color={THEME.text} bold>
              $ {truncateLine(activeCliPending?.command || activeExtConfirm?.command || '', contentWidth - 6)}
            </Text>
            <Text color={THEME.muted}>
              <Text color={THEME.ok} bold>y</Text> aprobar   <Text color={THEME.err} bold>n</Text> rechazar
            </Text>
          </Box>
        ) : null}

        {/* Pie estilo OpenCode */}
        <Box
          marginTop={2}
          paddingTop={1}
          borderStyle="single"
          borderTop
          borderLeft={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.border}
          justifyContent="space-between"
        >
          <Text color={THEME.muted}>
            {shortCwd}  ·  {snapshot.shell}
          </Text>
          <Text color={THEME.muted}>
            <Text color={THEME.text}>↑↓</Text> mover  <Text color={THEME.text}>enter</Text> abrir  <Text color={THEME.text}>1-5</Text> ir  <Text color={THEME.text}>a</Text> modo  <Text color={THEME.text}>esc/q</Text> salir
          </Text>
        </Box>
      </Box>
    );
  }

  // =========================================================================
  // RENDER: 2) PANEL INSTALAR EXTENSIÓN (Opción 1)
  // =========================================================================
  if (mode === 'install') {
    return (
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Box
          borderStyle="single"
          borderTop={false}
          borderLeft={false}
          borderRight={false}
          borderBottom
          borderColor={THEME.border}
          paddingBottom={0}
          justifyContent="space-between"
        >
          <Text bold color={THEME.text}>
            <Text color={THEME.accent}>◆</Text> Instalar extensión Chrome{' '}
            <Text color={THEME.muted} bold={false}>
              {extensionGuide ? `v${extensionGuide.version}` : ''}
            </Text>
          </Text>
          <Text color={THEME.ok}>● :{snapshot.port}</Text>
        </Box>

        {!extensionGuide ? (
          <Box marginY={1} paddingLeft={1}>
            <Text color={THEME.warn}>
              {isExtractingExt ? 'Extrayendo archivos embebidos...' : 'Pulsa r para extraer la extensión.'}
            </Text>
          </Box>
        ) : (
          <Box flexDirection="column" marginTop={1} gap={1}>
            <Box
              borderStyle="bold"
              borderLeft
              borderTop={false}
              borderRight={false}
              borderBottom={false}
              borderColor={THEME.ok}
              paddingLeft={2}
              flexDirection="column"
            >
              <Text color={THEME.ok} bold>
                ✓ {extensionGuide.mode === 'update' ? 'Extensión actualizada' : 'Extensión extraída'} ({extensionGuide.fileCount} archivos)
              </Text>
              <Text color={THEME.text}>
                <Text color={THEME.muted}>ruta  </Text>
                <Text color={THEME.accent} bold>{extensionGuide.dir}</Text>
              </Text>
              {extensionGuide.copiedPath ? (
                <Text color={THEME.muted}>✓ ruta copiada al portapapeles (Ctrl+V)</Text>
              ) : null}
            </Box>

            {extensionGuide.mode === 'update' ? (
              <Box
                borderStyle="single"
                borderLeft
                borderTop={false}
                borderRight={false}
                borderBottom={false}
                borderColor={THEME.warn}
                paddingLeft={2}
                flexDirection="column"
              >
                <Text color={THEME.warn} bold>Actualización rápida</Text>
                <Text color={THEME.text}>Abre chrome://extensions y pulsa Recargar (↻) en ClaudToMachine.</Text>
              </Box>
            ) : null}

            <Box
              borderStyle="single"
              borderLeft
              borderTop={false}
              borderRight={false}
              borderBottom={false}
              borderColor={THEME.border}
              paddingLeft={2}
              flexDirection="column"
            >
              <Text color={THEME.text} bold>1. Abrir extensiones</Text>
              <Text color={THEME.muted}>   Chrome / Chromium / Brave → <Text color={THEME.accent}>chrome://extensions</Text></Text>
              <Text color={THEME.text} bold>2. Modo de desarrollador</Text>
              <Text color={THEME.muted}>   Activa el interruptor en la esquina superior derecha.</Text>
              <Text color={THEME.text} bold>3. Cargar descomprimida</Text>
              <Text color={THEME.muted}>   Pulsa "Cargar descomprimida", pega la ruta (Ctrl+V) y selecciona la carpeta.</Text>
              <Text color={THEME.text} bold>4. Usar en Claude</Text>
              <Text color={THEME.muted}>   Abre https://claude.ai · funciona incluso con la barra lateral cerrada.</Text>
            </Box>
          </Box>
        )}

        <Box
          marginTop={2}
          paddingTop={1}
          borderStyle="single"
          borderTop
          borderLeft={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.border}
          justifyContent="space-between"
        >
          <Text color={THEME.ai}>{truncateLine(notice, 42)}</Text>
          <Text color={THEME.muted}>
            <Text color={THEME.text}>c</Text> copiar ruta  <Text color={THEME.text}>u</Text> url  <Text color={THEME.text}>o</Text> abrir  <Text color={THEME.text}>r</Text> re-extraer  <Text color={THEME.text}>esc</Text> menú
          </Text>
        </Box>
      </Box>
    );
  }

  // =========================================================================
  // RENDER: 3) PANEL MODO LOG LISTENING (Opción 2)
  // =========================================================================
  if (mode === 'logs') {
    const latestFinished = snapshot.history.find(
      (job) => job.status === 'completed' || job.status === 'failed',
    );
    const previewOutput = latestFinished
      ? (latestFinished.stdout || latestFinished.stderr || '(sin salida)')
          .split('\n')
          .slice(0, 5)
          .join('\n')
      : null;

    return (
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Box
          borderStyle="single"
          borderTop={false}
          borderLeft={false}
          borderRight={false}
          borderBottom
          borderColor={THEME.border}
          justifyContent="space-between"
        >
          <Text bold color={THEME.text}>
            <Text color={THEME.accent}>◆</Text> Log Listening{' '}
            <Text color={THEME.muted} bold={false}>
              · http://{snapshot.host}:{snapshot.port}
            </Text>
          </Text>
          <Box gap={2}>
            <Text color={snapshot.remoteConnected ? THEME.ok : THEME.muted}>
              {snapshot.remoteConnected ? '● Chrome WS' : '○ Chrome'}
            </Text>
            <Text color={snapshot.autoApprove ? THEME.ok : THEME.warn} bold>
              {snapshot.autoApprove ? 'AUTO' : 'CONFIRMAR'}
            </Text>
          </Box>
        </Box>

        {/* Metadatos compactos con barra lateral */}
        <Box
          marginTop={1}
          borderStyle="single"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.border}
          paddingLeft={2}
          flexDirection="column"
        >
          <Text>
            <Text color={THEME.muted}>shell </Text>
            <Text color={THEME.text}>{snapshot.shell}</Text>
            <Text color={THEME.muted}>   token </Text>
            <Text color={THEME.warn}>{snapshot.token}</Text>
            <Text color={THEME.muted}>   ejecutados </Text>
            <Text color={THEME.text} bold>{snapshot.totalExecuted}</Text>
          </Text>
          <Text>
            <Text color={THEME.muted}>cwd   </Text>
            <Text color={THEME.text}>{shortCwd}</Text>
            <Text color={THEME.muted}>   vínculo </Text>
            <Text color={snapshot.autoPair ? THEME.ok : THEME.warn}>
              {snapshot.autoPair ? 'auto-pair' : 'token manual'}
            </Text>
          </Text>
        </Box>

        {hasAnyPendingApproval ? (
          <Box
            marginTop={1}
            borderStyle="bold"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.warn}
            paddingLeft={2}
            flexDirection="column"
          >
            <Text color={THEME.warn} bold>
              ⚠ Aprobar comando ({activeCliPending ? `CLI · ${snapshot.pendingJobs.length} en cola` : activeExtConfirm?.confirmReason || 'Extensión'})
            </Text>
            <Text color={THEME.text} bold>
              $ {activeCliPending?.command || activeExtConfirm?.command}
            </Text>
            <Text color={THEME.muted}>
              <Text color={THEME.ok} bold>y / enter</Text> aprobar   <Text color={THEME.err} bold>n</Text> rechazar
            </Text>
          </Box>
        ) : null}

        <Box marginTop={1} flexDirection="column">
          <Text color={THEME.muted} bold>
            COMANDOS RECIENTES
          </Text>
          <Box
            marginTop={0}
            borderStyle="single"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.border}
            paddingLeft={2}
            flexDirection="column"
          >
            {snapshot.history.length === 0 ? (
              <Text color={THEME.muted}>Esperando comandos desde Chrome...</Text>
            ) : (
              snapshot.history.slice(0, 8).map((job) => {
                const badge = getStatusBadge(job);
                const meta =
                  job.durationMs !== undefined
                    ? `exit ${job.exitCode ?? '?'} · ${job.durationMs}ms`
                    : job.status;
                return (
                  <Box key={job.id} justifyContent="space-between">
                    <Text>
                      <Text color={THEME.muted}>{formatTime(job.createdAt)} </Text>
                      <Text color={badge.color} bold>
                        {badge.symbol} {badge.label}
                      </Text>
                      <Text color={THEME.text}> {truncateLine(job.command, 50)}</Text>
                    </Text>
                    <Text color={THEME.muted}>{meta}</Text>
                  </Box>
                );
              })
            )}
          </Box>
        </Box>

        {previewOutput && latestFinished ? (
          <Box
            marginTop={1}
            borderStyle="single"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.ai}
            paddingLeft={2}
            flexDirection="column"
          >
            <Text color={THEME.muted}>
              última salida · {truncateLine(latestFinished.command, 45)}
            </Text>
            <Text color={THEME.text}>{previewOutput}</Text>
          </Box>
        ) : null}

        <Box
          marginTop={2}
          paddingTop={1}
          borderStyle="single"
          borderTop
          borderLeft={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.border}
          justifyContent="space-between"
        >
          <Text color={THEME.ai}>{truncateLine(notice, 36)}</Text>
          <Text color={THEME.muted}>
            <Text color={THEME.text}>a</Text> modo  <Text color={THEME.text}>c</Text> token  <Text color={THEME.text}>l</Text> limpiar  <Text color={THEME.text}>tab</Text> remote  <Text color={THEME.text}>esc</Text> menú
          </Text>
        </Box>
      </Box>
    );
  }

  // =========================================================================
  // RENDER: 5) PANEL MODO MCP (Opción 4 — Estilo OpenCode)
  // =========================================================================
  if (mode === 'mcp') {
    const httpEndpoint = `http://${snapshot.host}:${snapshot.port}/mcp`;
    return (
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Box
          borderStyle="single"
          borderTop={false}
          borderLeft={false}
          borderRight={false}
          borderBottom
          borderColor={THEME.border}
          justifyContent="space-between"
        >
          <Text bold color={THEME.text} wrap="truncate-end">
            <Text color={THEME.accent}>◆</Text> Modo MCP{' '}
            <Text color={THEME.muted} bold={false}>
              · puente para agentes externos
            </Text>
          </Text>
          <Box gap={2} flexShrink={0}>
            <Text color={snapshot.mcpEnabled ? THEME.ok : THEME.err} bold>
              {snapshot.mcpEnabled ? '● MCP ACTIVO' : '○ MCP PAUSADO'}
            </Text>
            <Text color={claudeReady ? THEME.ai : THEME.muted}>
              {claudeReady ? '● Claude' : '○ Claude'}
            </Text>
            <Text color={snapshot.autoApprove ? THEME.ok : THEME.warn} bold>
              {snapshot.autoApprove ? 'AUTO' : 'CONFIRMAR'}
            </Text>
          </Box>
        </Box>

        {/* Endpoints MCP */}
        <Box
          marginTop={1}
          borderStyle="bold"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={snapshot.mcpEnabled ? THEME.accent : THEME.border}
          paddingLeft={2}
          flexDirection="column"
        >
          <Text wrap="truncate-end">
            <Text color={THEME.muted}>stdio </Text>
            <Text color={THEME.text} bold>claudtomachine mcp</Text>
            <Text color={THEME.muted}>   (auto-detecta sesión local)</Text>
          </Text>
          <Text wrap="truncate-end">
            <Text color={THEME.muted}>http  </Text>
            <Text color={THEME.ai} bold>{httpEndpoint}</Text>
            <Text color={THEME.muted}>   auth </Text>
            <Text color={snapshot.mcpRequireAuth ? THEME.ok : THEME.warn}>
              {snapshot.mcpRequireAuth ? 'Bearer token' : 'abierto 127.0.0.1'}
            </Text>
          </Text>
          <Text wrap="truncate-end">
            <Text color={THEME.muted}>token </Text>
            <Text color={THEME.warn}>{snapshot.token}</Text>
            <Text color={THEME.muted}>   llamadas </Text>
            <Text color={THEME.text} bold>{snapshot.mcpCallCount}</Text>
            <Text color={THEME.muted}>   tareas </Text>
            <Text color={THEME.text} bold>{snapshot.mcpTasks.length}</Text>
          </Text>
        </Box>

        {/* Selector de aprobación si un agente MCP envió un comando en modo CONFIRMAR */}
        {hasAnyPendingApproval ? (
          <Box
            marginTop={1}
            borderStyle="bold"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.warn}
            paddingLeft={2}
            flexDirection="column"
          >
            <Text color={THEME.warn} bold wrap="truncate-end">
              ⚠ Aprobar comando entrante ({activeCliPending ? 'CLI' : activeExtConfirm?.confirmReason || 'Extensión'})
            </Text>
            <Text color={THEME.text} bold wrap="truncate-end">
              $ {truncateLine(activeCliPending?.command || activeExtConfirm?.command || '', contentWidth - 6)}
            </Text>
            <Text wrap="truncate-end">
              {approvalChoice === 0 ? (
                <Text>
                  <Text color={THEME.ok} bold>❯ </Text>
                  <Text backgroundColor={THEME.ok} color="#1a1b26" bold>
                    {' ✓ Aprobar y ejecutar '}
                  </Text>
                </Text>
              ) : (
                <Text color={THEME.muted}>   ✓ Aprobar y ejecutar </Text>
              )}
              {'   '}
              {approvalChoice === 1 ? (
                <Text>
                  <Text color={THEME.err} bold>❯ </Text>
                  <Text backgroundColor={THEME.err} color="#1a1b26" bold>
                    {' ✕ Rechazar '}
                  </Text>
                </Text>
              ) : (
                <Text color={THEME.muted}>   ✕ Rechazar </Text>
              )}
            </Text>
          </Box>
        ) : null}

        {/* Pestañas: Herramientas expuestas vs Config JSON */}
        <Box marginTop={1} flexDirection="column">
          <Box justifyContent="space-between">
            <Text bold color={THEME.muted}>
              {mcpViewTab === 'tools'
                ? `HERRAMIENTAS EXPUESTAS (${MCP_TOOL_DEFINITIONS.length})`
                : 'CONFIGURACIÓN JSON (COPIABLE)'}
            </Text>
            <Text color={THEME.muted}>
              <Text color={THEME.text}>v / tab</Text> cambiar vista
            </Text>
          </Box>

          {mcpViewTab === 'tools' ? (
            <Box
              borderStyle="single"
              borderLeft
              borderTop={false}
              borderRight={false}
              borderBottom={false}
              borderColor={THEME.border}
              paddingLeft={2}
              flexDirection="column"
            >
              {MCP_TOOL_DEFINITIONS.map((tool) => (
                <Text key={tool.name} wrap="truncate-end">
                  <Text color={THEME.accent} bold>
                    {tool.name.padEnd(21, ' ')}
                  </Text>
                  <Text color={THEME.muted}>
                    {truncateLine(tool.description, Math.max(24, contentWidth - 26))}
                  </Text>
                </Text>
              ))}
            </Box>
          ) : (
            <Box
              borderStyle="single"
              borderLeft
              borderTop={false}
              borderRight={false}
              borderBottom={false}
              borderColor={THEME.ai}
              paddingLeft={2}
              flexDirection="column"
            >
              <Text color={THEME.text} bold>Stdio (Antigravity / Claude Desktop / Cursor / OpenCode):</Text>
              <Text color={THEME.muted}>
                {'  { "mcpServers": { "claudtomachine": { "command": "claudtomachine", "args": ["mcp"] } } }'}
              </Text>
              <Text color={THEME.text} bold>HTTP Streamable:</Text>
              <Text color={THEME.muted} wrap="truncate-end">
                {`  URL: ${httpEndpoint}${snapshot.mcpRequireAuth ? ` · Header: Authorization: Bearer ${snapshot.token}` : ' · sin header'}`}
              </Text>
            </Box>
          )}
        </Box>

        {/* Actividad MCP y tareas en vivo */}
        <Box marginTop={1} flexDirection="column">
          <Text bold color={THEME.muted}>
            ACTIVIDAD Y TAREAS MCP EN VIVO
          </Text>
          <Box
            borderStyle="single"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.border}
            paddingLeft={2}
            flexDirection="column"
          >
            {snapshot.mcpEvents.length === 0 && snapshot.mcpTasks.length === 0 ? (
              <Text color={THEME.muted}>
                Aún no hay llamadas MCP. Copia la config con [c] (stdio) o [h] (HTTP) en otra IA.
              </Text>
            ) : (
              snapshot.mcpEvents.slice(0, 6).map((ev) => {
                const icon = ev.status === 'ok' ? '✓' : ev.status === 'error' ? '✗' : '●';
                const color =
                  ev.status === 'ok' ? THEME.ok : ev.status === 'error' ? THEME.err : THEME.ai;
                const meta = ev.durationMs !== undefined ? `${ev.durationMs}ms` : 'running...';
                return (
                  <Box key={ev.id} justifyContent="space-between">
                    <Text wrap="truncate-end">
                      <Text color={THEME.muted}>{formatTime(ev.createdAt)} </Text>
                      <Text color={color} bold>{icon} </Text>
                      <Text color={THEME.tag}>[{ev.transport}] </Text>
                      <Text color={THEME.text} bold>{ev.tool} </Text>
                      <Text color={THEME.muted}>{truncateLine(ev.summary, Math.max(16, contentWidth - 44))}</Text>
                    </Text>
                    <Text color={THEME.muted}> {meta}</Text>
                  </Box>
                );
              })
            )}
          </Box>
        </Box>

        <Box
          marginTop={2}
          paddingTop={1}
          borderStyle="single"
          borderTop
          borderLeft={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.border}
          justifyContent="space-between"
        >
          <Text color={THEME.ai} wrap="truncate-end">{truncateLine(notice, 34)}</Text>
          <Text color={THEME.muted} wrap="truncate-end">
            <Text color={THEME.text}>m</Text> on/off  <Text color={THEME.text}>k</Text> auth  <Text color={THEME.text}>c</Text> stdio  <Text color={THEME.text}>h</Text> http  <Text color={THEME.text}>v</Text> vista  <Text color={THEME.text}>a</Text> modo  <Text color={THEME.text}>esc</Text> menú
          </Text>
        </Box>
      </Box>
    );
  }

  // =========================================================================
  // RENDER: 6) PANEL MODO AGENTE ACP (Opción 5 — Delegación a IA de terminal)
  // =========================================================================
  if (mode === 'agent') {
    const acp = snapshot.acp;
    const statusStyle: Record<string, { label: string; color: string }> = {
      disconnected: { label: '○ DESCONECTADO', color: THEME.muted },
      connecting: { label: '◐ CONECTANDO...', color: THEME.ai },
      idle: { label: '● LISTO (IDLE)', color: THEME.ok },
      running: { label: '● EJECUTANDO', color: THEME.tag },
      waiting_permission: { label: '⚠ ESPERANDO PERMISO', color: THEME.warn },
      loop_detected: { label: '⚠ CICLO DETECTADO', color: THEME.err },
      stalled: { label: '⏱ BLOQUEADO (STALL)', color: THEME.err },
      error: { label: '✗ ERROR', color: THEME.err },
    };
    const stBadge = statusStyle[acp.status] ?? { label: acp.status, color: THEME.muted };
    const elapsedSecAcp =
      loadingStartedAt !== null ? `${((Date.now() - loadingStartedAt) / 1000).toFixed(1)}s` : '';

    return (
      <Box flexDirection="column" paddingX={2} paddingY={1}>
        <Box
          borderStyle="single"
          borderTop={false}
          borderLeft={false}
          borderRight={false}
          borderBottom
          borderColor={THEME.border}
          justifyContent="space-between"
        >
          <Text bold color={THEME.text} wrap="truncate-end">
            <Text color={THEME.accent}>◆</Text> Modo Agente ACP{' '}
            <Text color={THEME.muted} bold={false}>
              · {acp.agentName ? `${acp.agentName} ${acp.agentVersion}`.trim() : acp.commandLabel}
            </Text>
          </Text>
          <Box gap={2} flexShrink={0}>
            <Text color={stBadge.color} bold>
              {stBadge.label}
            </Text>
            <Text color={acp.autoApprovePermissions ? THEME.ok : THEME.warn} bold>
              {acp.autoApprovePermissions ? 'PERM:AUTO' : 'PERM:CONFIRMAR'}
            </Text>
          </Box>
        </Box>

        {/* Estado de conexión, modelo y Watchdog anti-ciclos */}
        <Box
          marginTop={1}
          borderStyle="bold"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={acp.status === 'idle' || acp.status === 'running' ? THEME.accent : THEME.border}
          paddingLeft={2}
          flexDirection="column"
        >
          <Text wrap="truncate-end">
            <Text color={THEME.muted}>detectados </Text>
            <Text color={acp.availablePresets.length > 0 ? THEME.ok : THEME.warn}>
              {acp.availablePresets.length > 0 ? acp.availablePresets.join(', ') : 'ninguno en PATH'}
            </Text>
            <Text color={THEME.muted}>   sesión </Text>
            <Text color={THEME.text}>{acp.sessionId ? truncateLine(acp.sessionId, 24) : 'sin iniciar'}</Text>
          </Text>
          <Text wrap="truncate-end">
            <Text color={THEME.muted}>modelo     </Text>
            <Text color={THEME.ai} bold>{acp.currentModel || '(conecta para elegir modelo)'}</Text>
            <Text color={THEME.muted}>   watchdog </Text>
            <Text color={THEME.text}>
              anti-loop · máx {acp.maxToolCalls} tools · stall {Math.round(acp.stallTimeoutMs / 1000)}s
            </Text>
          </Text>
          {acp.lastError ? (
            <Text color={THEME.err} wrap="truncate-end">
              aviso: {truncateLine(acp.lastError, contentWidth - 10)}
            </Text>
          ) : null}
        </Box>

        {/* Acciones interactivas con ↑/↓ + Enter (o selector de agente / comando / modelo) */}
        {acpCustomCmdOpen ? (
          <Box
            marginTop={1}
            borderStyle="bold"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.accent}
            paddingLeft={2}
            flexDirection="column"
          >
            <Text color={THEME.accent} bold>
              Comando ACP personalizado (Enter conectar · Esc cancelar)
            </Text>
            <Text color={THEME.muted}>
              Ejemplos: agy acp · opencode acp · gemini --experimental-acp · claude-code-acp
            </Text>
            <Text color={THEME.text}>
              {'> '}
              {acpCustomCmdText}
              <Text inverse> </Text>
            </Text>
          </Box>
        ) : acpAgentPickerOpen ? (
          <Box
            marginTop={1}
            borderStyle="bold"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.accent}
            paddingLeft={2}
            flexDirection="column"
          >
            <Box justifyContent="space-between">
              <Text color={THEME.accent} bold>
                Elegir agente ACP
              </Text>
              <Text color={THEME.muted}>↑/↓ mover · enter conectar · esc cerrar</Text>
            </Box>
            {ACP_PRESETS.map((p, idx) => {
              const focused = idx === acpAgentIndex;
              const installed = acp.availablePresets.includes(p.id);
              const isCurrent = p.id === acp.preset;
              return (
                <Box key={p.id} justifyContent="space-between">
                  <Text wrap="truncate-end">
                    <Text color={focused ? THEME.accent : THEME.muted} bold={focused}>
                      {focused ? '❯ ' : '  '}
                    </Text>
                    <Text color={isCurrent ? THEME.ok : THEME.muted}>
                      {isCurrent ? '✓ ' : '  '}
                    </Text>
                    <Text color={focused ? THEME.text : installed ? THEME.text : THEME.muted} bold={focused}>
                      {p.label}
                    </Text>
                  </Text>
                  <Text color={installed ? THEME.ok : THEME.muted}>
                    {installed ? 'instalado' : 'no en PATH'}
                  </Text>
                </Box>
              );
            })}
            <Box justifyContent="space-between">
              <Text wrap="truncate-end">
                <Text color={acpAgentIndex === ACP_PRESETS.length ? THEME.accent : THEME.muted} bold={acpAgentIndex === ACP_PRESETS.length}>
                  {acpAgentIndex === ACP_PRESETS.length ? '❯ ' : '  '}
                </Text>
                <Text color={acpAgentIndex === ACP_PRESETS.length ? THEME.ai : THEME.text} bold={acpAgentIndex === ACP_PRESETS.length}>
                  {'  '}✎ Comando personalizado...
                </Text>
              </Text>
              <Text color={THEME.muted}>cualquier binario ACP</Text>
            </Box>
          </Box>
        ) : acpModelPickerOpen ? (
          <Box
            marginTop={1}
            borderStyle="bold"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.ai}
            paddingLeft={2}
            flexDirection="column"
          >
            <Box justifyContent="space-between">
              <Text color={THEME.ai} bold>
                Configurar modelo ACP ({acp.availableModels.length} disponibles)
              </Text>
              <Text color={THEME.muted}>↑/↓ elegir · enter aplicar · esc cerrar</Text>
            </Box>
            {(() => {
              const maxVisible = 7;
              const total = acp.availableModels.length;
              const start = Math.max(0, Math.min(acpModelIndex - Math.floor(maxVisible / 2), total - maxVisible));
              const slice = acp.availableModels.slice(start, start + maxVisible);
              return slice.map((model, localIdx) => {
                const absIdx = start + localIdx;
                const focused = absIdx === acpModelIndex;
                const isCurrent = model.value === acp.currentModel;
                return (
                  <Text key={model.value} wrap="truncate-end">
                    <Text color={focused ? THEME.accent : THEME.muted} bold={focused}>
                      {focused ? '❯ ' : '  '}
                    </Text>
                    <Text color={isCurrent ? THEME.ok : THEME.muted}>
                      {isCurrent ? '✓ ' : '  '}
                    </Text>
                    <Text color={focused ? THEME.text : THEME.muted} bold={focused}>
                      {model.name}
                    </Text>
                    <Text color={THEME.muted}>  ({model.value})</Text>
                  </Text>
                );
              });
            })()}
          </Box>
        ) : !acpInputOpen && !activeAcpPerm ? (
          <Box marginTop={1} flexDirection="column">
            <Text color={THEME.muted} bold>
              ACCIONES (↑/↓ + ENTER)
            </Text>
            <Box
              borderStyle="single"
              borderLeft
              borderTop={false}
              borderRight={false}
              borderBottom={false}
              borderColor={THEME.border}
              paddingLeft={2}
              flexDirection="column"
            >
              {[
                {
                  id: 'connect',
                  label:
                    acp.status === 'disconnected' || acp.status === 'error'
                      ? `● Conectar agente (${acp.preset})`
                      : `○ Desconectar agente (${acp.agentName || acp.preset})`,
                  detail:
                    acp.status === 'disconnected' || acp.status === 'error'
                      ? 'inicia sesión ACP'
                      : 'cierra el proceso ACP',
                  color:
                    acp.status === 'disconnected' || acp.status === 'error' ? THEME.ok : THEME.warn,
                },
                {
                  id: 'switch_agent',
                  label: '⇄ Cambiar agente ACP',
                  detail: acp.availablePresets.length > 0
                    ? `instalados: ${acp.availablePresets.join(', ')} (+ personalizado)`
                    : 'elegir preset o comando',
                  color: THEME.accent,
                },
                {
                  id: 'model',
                  label: '⚙ Configurar modelo',
                  detail: acp.availableModels.length > 0
                    ? `${acp.currentModel || 'default'} (${acp.availableModels.length} opciones)`
                    : 'conecta el agente primero',
                  color: THEME.ai,
                },
                {
                  id: 'cancel',
                  label: '✕ Cancelar tarea activa',
                  detail: acp.activeTaskId ? 'envía session/cancel ahora' : 'sin tarea en ejecución',
                  color: acp.activeTaskId ? THEME.err : THEME.muted,
                },
                {
                  id: 'perms',
                  label: `⚡ Permisos ACP: ${acp.autoApprovePermissions ? 'AUTO' : 'CONFIRMAR'}`,
                  detail: acp.autoApprovePermissions ? 'aprueba sin pausar' : 'pide confirmación aquí',
                  color: acp.autoApprovePermissions ? THEME.ok : THEME.warn,
                },
                {
                  id: 'task',
                  label: '▶ Enviar tarea de prueba',
                  detail: 'delega una instrucción directa al agente',
                  color: THEME.accent,
                },
                {
                  id: 'clear',
                  label: '↺ Limpiar historial de tareas',
                  detail: `${acp.tasks.length} registradas`,
                  color: THEME.muted,
                },
              ].map((item, idx) => {
                const selected = idx === acpActionIndex;
                return (
                  <Box key={item.id} justifyContent="space-between">
                    <Text wrap="truncate-end">
                      <Text color={selected ? THEME.accent : THEME.muted} bold={selected}>
                        {selected ? '❯ ' : '  '}
                      </Text>
                      <Text color={selected ? item.color : THEME.text} bold={selected}>
                        {item.label}
                      </Text>
                    </Text>
                    <Text color={THEME.muted} wrap="truncate-end"> {item.detail}</Text>
                  </Box>
                );
              })}
            </Box>
          </Box>
        ) : null}

        {/* Barra animada cuando el agente ACP está ejecutando una tarea */}
        {acpIsBusy ? (
          <Box
            marginTop={1}
            borderStyle="bold"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.tag}
            paddingLeft={2}
            flexDirection="column"
          >
            <Box justifyContent="space-between">
              <Text color={THEME.tag} bold wrap="truncate-end">
                {SPINNER_FRAMES[animTick % SPINNER_FRAMES.length]}{' '}
                {acp.status === 'connecting'
                  ? 'Conectando por protocolo ACP...'
                  : `Ejecutando tarea (${acp.activeToolCount}/${acp.maxToolCalls} tools)`}
              </Text>
              <Text color={THEME.tag}>
                {buildAnimatedProgressBar(animTick, Math.min(24, Math.max(12, Math.floor(contentWidth * 0.25))))}
                {elapsedSecAcp ? `  ${elapsedSecAcp}` : ''}
              </Text>
            </Box>
            {acp.activeToolTitle ? (
              <Text color={THEME.muted} wrap="truncate-end">
                ⚙ {truncateLine(acp.activeToolTitle, contentWidth - 8)}
              </Text>
            ) : null}
          </Box>
        ) : null}

        {/* Selector interactivo de permisos ACP (←/→ + Enter) */}
        {activeAcpPerm ? (
          <Box
            marginTop={1}
            borderStyle="bold"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.warn}
            paddingLeft={2}
            flexDirection="column"
          >
            <Text color={THEME.warn} bold wrap="truncate-end">
              ⚠ El agente ACP solicita permiso · {activeAcpPerm.title} ({activeAcpPerm.kind})
            </Text>
            {activeAcpPerm.rawInputPreview ? (
              <Text color={THEME.text} bold wrap="truncate-end">
                $ {truncateLine(activeAcpPerm.rawInputPreview, contentWidth - 6)}
              </Text>
            ) : null}
            <Box gap={2} marginTop={0}>
              {activeAcpPerm.options.map((opt, idx) => {
                const selected = idx === acpPermChoice;
                const isReject = /reject|deny|cancel/i.test(opt.kind || opt.name);
                const bg = isReject ? THEME.err : THEME.ok;
                return selected ? (
                  <Text key={opt.optionId}>
                    <Text color={bg} bold>❯ </Text>
                    <Text backgroundColor={bg} color="#1a1b26" bold>
                      {` ${opt.name} `}
                    </Text>
                  </Text>
                ) : (
                  <Text key={opt.optionId} color={THEME.muted}>
                    {`  ${opt.name} `}
                  </Text>
                );
              })}
            </Box>
            <Text color={THEME.muted}>
              <Text color={THEME.text}>←/→</Text> elegir  ·  <Text color={THEME.text}>enter</Text> responder  ·  <Text color={THEME.text}>esc</Text> rechazar
            </Text>
          </Box>
        ) : null}

        {/* Input rápido manual para probar delegación desde la TUI */}
        {acpInputOpen ? (
          <Box
            marginTop={1}
            borderStyle="bold"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.accent}
            paddingLeft={2}
            flexDirection="column"
          >
            <Text color={THEME.accent} bold>
              Nueva tarea para el agente ACP (Enter enviar · Esc cancelar)
            </Text>
            <Text color={THEME.text}>
              {'> '}
              {acpInputText}
              <Text inverse> </Text>
            </Text>
          </Box>
        ) : null}

        {/* Historial de tareas delegadas */}
        <Box marginTop={1} flexDirection="column">
          <Text color={THEME.muted} bold>
            TAREAS DELEGADAS ({acp.tasks.length})
          </Text>
          <Box
            borderStyle="single"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.border}
            paddingLeft={2}
            flexDirection="column"
          >
            {acp.tasks.length === 0 ? (
              <Text color={THEME.muted}>
                Sin tareas aún. Conecta con [c], prueba con [n] o deja que Claude Web delegue con [CTM:DELEGATE].
              </Text>
            ) : (
              acp.tasks.slice(0, 6).map((task) => {
                const icon =
                  task.status === 'completed'
                    ? '✓'
                    : task.status === 'running'
                      ? '●'
                      : task.status === 'loop_detected' || task.status === 'stalled'
                        ? '⚠'
                        : '✗';
                const color =
                  task.status === 'completed'
                    ? THEME.ok
                    : task.status === 'running'
                      ? THEME.tag
                      : task.status === 'loop_detected' || task.status === 'stalled'
                        ? THEME.warn
                        : THEME.err;
                const meta =
                  task.durationMs !== undefined
                    ? `${task.toolCallsCount} tools · ${(task.durationMs / 1000).toFixed(1)}s`
                    : `${task.toolCallsCount} tools...`;
                return (
                  <Box key={task.id} justifyContent="space-between">
                    <Text wrap="truncate-end">
                      <Text color={THEME.muted}>{formatTime(task.createdAt)} </Text>
                      <Text color={color} bold>{icon} {task.status} </Text>
                      <Text color={THEME.text}>{truncateLine(task.prompt, Math.max(20, contentWidth - 42))}</Text>
                    </Text>
                    <Text color={THEME.muted}> {meta}</Text>
                  </Box>
                );
              })
            )}
          </Box>
        </Box>

        <Box
          marginTop={1}
          paddingTop={1}
          borderStyle="single"
          borderTop
          borderLeft={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.border}
          justifyContent="space-between"
        >
          <Text color={THEME.ai} wrap="truncate-end">{truncateLine(notice, 42)}</Text>
          <Text color={THEME.muted} wrap="truncate-end">
            <Text color={THEME.text}>↑↓</Text> navegar  <Text color={THEME.text}>enter</Text> ejecutar  <Text color={THEME.text}>esc</Text> menú
          </Text>
        </Box>
      </Box>
    );
  }

  // =========================================================================
  // RENDER: 4) PANEL MODO REMOTE WEB (Opción 3 — Estilo OpenCode)
  // =========================================================================
  const endIdx = Math.max(0, remoteTranscriptLines.length - clampedScrollOffset);
  const startIdx = Math.max(0, endIdx - remoteViewportRows);
  const visibleTranscript = remoteTranscriptLines.slice(startIdx, endIdx);
  const linesAbove = startIdx;

  // Cálculo de la barra de scroll vertical cuando el chat excede la ventana
  const showScrollbar = maxScrollOffset > 0 && remoteViewportRows >= 3;
  const thumbSize = showScrollbar
    ? Math.max(
        1,
        Math.round((remoteViewportRows / Math.max(1, remoteTranscriptLines.length)) * remoteViewportRows),
      )
    : 0;
  const thumbMaxStart = Math.max(0, remoteViewportRows - thumbSize);
  const thumbStart =
    showScrollbar && maxScrollOffset > 0
      ? Math.round((startIdx / maxScrollOffset) * thumbMaxStart)
      : 0;

  const beforeCursor = inputValue.slice(0, cursorPos);
  const cursorChar = cursorPos < inputValue.length ? inputValue[cursorPos] : ' ';
  const afterCursor = cursorPos < inputValue.length ? inputValue.slice(cursorPos + 1) : '';

  const elapsedSec =
    loadingStartedAt !== null ? `${((Date.now() - loadingStartedAt) / 1000).toFixed(1)}s` : '';

  const composerBorderColor = hasAnyPendingApproval
    ? THEME.warn
    : remoteLoadingState
      ? remoteLoadingState.color
      : claudeReady
        ? THEME.accent
        : THEME.warn;

  return (
    <Box flexDirection="column" paddingX={2} paddingY={0}>
      {/* Cabecera slim de 1 línea estilo OpenCode */}
      <Box
        borderStyle="single"
        borderTop={false}
        borderLeft={false}
        borderRight={false}
        borderBottom
        borderColor={THEME.border}
        justifyContent="space-between"
      >
        <Text bold color={THEME.text} wrap="truncate-end">
          <Text color={THEME.accent}>◆</Text>{' '}
          {truncateLine(snapshot.remoteState?.convTitle || 'ClaudToMachine Remote Web', Math.max(20, contentWidth - 36))}
          {linesAbove > 0 || clampedScrollOffset > 0 ? (
            <Text color={THEME.accent} bold={false}>
              {'  '}
              {linesAbove > 0 ? `↑${linesAbove}` : ''}
              {clampedScrollOffset > 0 ? ` ↓${clampedScrollOffset}` : ''}
            </Text>
          ) : null}
        </Text>
        <Box gap={2} flexShrink={0}>
          <Text color={claudeReady ? THEME.ok : claudeTabOpen ? THEME.warn : THEME.err}>
            {claudeReady ? '● Claude' : claudeTabOpen ? '◐ Sin input' : '○ Sin Claude'}
          </Text>
          <Text color={snapshot.autoApprove ? THEME.ok : THEME.warn} bold>
            {snapshot.autoApprove ? 'AUTO' : 'CONFIRMAR'}
          </Text>
          <Text color={THEME.muted}>:{snapshot.port}</Text>
        </Box>
      </Box>

      {/* Conversación abierta con altura exacta y scrollbar lateral */}
      <Box
        flexDirection="row"
        height={remoteViewportRows}
        overflowY="hidden"
        marginTop={1}
      >
        <Box flexDirection="column" flexGrow={1} overflowX="hidden">
          {visibleTranscript.length === 0 ? (
            <Box flexDirection="column" marginTop={1}>
              <Box
                borderStyle="bold"
                borderLeft
                borderTop={false}
                borderRight={false}
                borderBottom={false}
                borderColor={claudeReady ? THEME.accent : THEME.warn}
                paddingLeft={2}
                flexDirection="column"
              >
                <Text color={claudeReady ? THEME.text : THEME.warn} bold>
                  {claudeReady
                    ? 'Sesión conectada al chat abierto de Claude'
                    : 'Esperando pestaña activa de claude.ai en Chrome'}
                </Text>
                <Text color={THEME.muted}>
                  {claudeReady
                    ? 'Escribe abajo para conversar o usa /prompt para activar el protocolo [CTM:RUN].'
                    : 'Abre https://claude.ai en Chrome (la barra lateral puede estar cerrada).'}
                </Text>
              </Box>
            </Box>
          ) : (
            visibleTranscript.map((line) => (
              <Text key={line.key} wrap="truncate-end">
                {line.prefix ? <Text color={line.prefixColor}>{line.prefix}</Text> : null}
                <Text color={line.color} bold={line.bold} dimColor={line.dimColor}>
                  {line.text || ' '}
                </Text>
              </Text>
            ))
          )}
        </Box>

        {showScrollbar ? (
          <Box flexDirection="column" width={2} alignItems="flex-end" flexShrink={0}>
            {Array.from({ length: remoteViewportRows }).map((_, rowIdx) => {
              const isThumb = rowIdx >= thumbStart && rowIdx < thumbStart + thumbSize;
              return (
                <Text key={rowIdx} color={isThumb ? THEME.accent : THEME.border}>
                  {isThumb ? '┃' : '│'}
                </Text>
              );
            })}
          </Box>
        ) : null}
      </Box>

      {/* Selector interactivo de permiso ACP (si el agente delegado pide permiso mientras chateas) */}
      {activeAcpPerm ? (
        <Box
          marginTop={1}
          borderStyle="bold"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.warn}
          paddingLeft={2}
          flexDirection="column"
        >
          <Text color={THEME.warn} bold wrap="truncate-end">
            ⚠ Permiso del agente {snapshot.acp.agentName || 'ACP'} · {activeAcpPerm.title}
          </Text>
          {activeAcpPerm.rawInputPreview ? (
            <Text color={THEME.text} bold wrap="truncate-end">
              $ {truncateLine(activeAcpPerm.rawInputPreview, contentWidth - 6)}
            </Text>
          ) : null}
          <Box gap={2}>
            {activeAcpPerm.options.map((opt, idx) => {
              const selected = idx === acpPermChoice;
              const isReject = /reject|deny|cancel/i.test(opt.kind || opt.name);
              const bg = isReject ? THEME.err : THEME.ok;
              return selected ? (
                <Text key={opt.optionId}>
                  <Text color={bg} bold>❯ </Text>
                  <Text backgroundColor={bg} color="#1a1b26" bold>
                    {` ${opt.name} `}
                  </Text>
                </Text>
              ) : (
                <Text key={opt.optionId} color={THEME.muted}>
                  {`  ${opt.name} `}
                </Text>
              );
            })}
          </Box>
          <Text color={THEME.muted} wrap="truncate-end">
            <Text color={THEME.text}>←/→</Text> seleccionar  ·  <Text color={THEME.text}>enter</Text> confirmar
          </Text>
        </Box>
      ) : hasAnyPendingApproval ? (
        <Box
          marginTop={1}
          borderStyle="bold"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.warn}
          paddingLeft={2}
          flexDirection="column"
        >
          <Text color={THEME.warn} bold wrap="truncate-end">
            ⚠ Aprobar comando · {activeCliPending ? 'CLI' : activeExtConfirm?.confirmReason || 'Extensión'}
          </Text>
          <Text color={THEME.text} bold wrap="truncate-end">
            $ {truncateLine(activeCliPending?.command || activeExtConfirm?.command || '', contentWidth - 6)}
          </Text>
          <Text wrap="truncate-end">
            {approvalChoice === 0 ? (
              <Text>
                <Text color={THEME.ok} bold>❯ </Text>
                <Text backgroundColor={THEME.ok} color="#1a1b26" bold>
                  {' ✓ Aprobar y ejecutar '}
                </Text>
              </Text>
            ) : (
              <Text color={THEME.muted}>   ✓ Aprobar y ejecutar </Text>
            )}
            {'   '}
            {approvalChoice === 1 ? (
              <Text>
                <Text color={THEME.err} bold>❯ </Text>
                <Text backgroundColor={THEME.err} color="#1a1b26" bold>
                  {' ✕ Rechazar '}
                </Text>
              </Text>
            ) : (
              <Text color={THEME.muted}>   ✕ Rechazar </Text>
            )}
          </Text>
          <Text color={THEME.muted} wrap="truncate-end">
            <Text color={THEME.text}>←/→</Text> o <Text color={THEME.text}>↑/↓</Text> seleccionar  ·  <Text color={THEME.text}>enter</Text> confirmar  ·  <Text color={THEME.text}>pgup/dn</Text> scroll
          </Text>
        </Box>
      ) : snapshot.remoteState?.chainPausedReason === 'limit' ? (
        <Box
          marginTop={1}
          borderStyle="single"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.warn}
          paddingLeft={2}
        >
          <Text color={THEME.warn} wrap="truncate-end">
            Límite de cadena ({snapshot.remoteState.chainSteps}/{snapshot.remoteState.maxChainSteps}) · escribe{' '}
            <Text bold>/resume</Text> o <Text bold>/reset</Text>
          </Text>
        </Box>
      ) : null}

      {/* Barra animada de carga clásica (spinner Braille + bloques deslizantes ░/▓████▓) */}
      {remoteLoadingState ? (
        <Box
          marginTop={1}
          borderStyle="bold"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={remoteLoadingState.color}
          paddingLeft={2}
          justifyContent="space-between"
        >
          <Text color={remoteLoadingState.color} bold wrap="truncate-end">
            {SPINNER_FRAMES[animTick % SPINNER_FRAMES.length]} {remoteLoadingState.label}
          </Text>
          <Text color={remoteLoadingState.color} wrap="truncate-end">
            {' '}
            {buildAnimatedProgressBar(animTick, Math.min(26, Math.max(14, Math.floor(contentWidth * 0.28))))}
            {elapsedSec ? `  ${elapsedSec}` : ''}
          </Text>
        </Box>
      ) : null}

      {/* Composer principal estilo OpenCode (barra izquierda gruesa + fila de metadata) */}
      <Box
        marginTop={1}
        borderStyle="bold"
        borderLeft
        borderTop={false}
        borderRight={false}
        borderBottom={false}
        borderColor={composerBorderColor}
        paddingLeft={2}
        flexDirection="column"
      >
        <Box>
          {inputValue.length === 0 ? (
            <Text wrap="truncate-end">
              <Text inverse> </Text>
              <Text color={THEME.muted}>
                Pregúntale a Claude...  (/prompt  /auto  /logs  /menu  /help)
              </Text>
            </Text>
          ) : (
            <Text color={THEME.text}>
              {beforeCursor}
              <Text inverse>{cursorChar}</Text>
              {afterCursor}
            </Text>
          )}
        </Box>

        <Box marginTop={0} justifyContent="space-between">
          <Text color={THEME.muted} wrap="truncate-end">
            <Text color={THEME.accent} bold>Remote Web</Text>
            {'  '}
            <Text color={THEME.ai}>Claude</Text>
            {claudeReady &&
            (snapshot.remoteState?.messages.length ?? 0) === 0 &&
            snapshot.pendingOutgoing.length === 0 &&
            (!snapshot.remoteState?.convId || /\/new(?:[/?#]|$)/i.test(snapshot.remoteState?.url || '')) ? (
              <Text color={THEME.ok}>  · auto-CTM/ACP</Text>
            ) : null}
            {'  ·  '}
            {shortCwd}
          </Text>
          <Text color={THEME.muted} wrap="truncate-end">
            {' '}
            <Text color={THEME.text}>↑↓/pgup</Text> scroll  <Text color={THEME.text}>ctrl+p</Text> hist  <Text color={THEME.text}>tab</Text> logs  <Text color={THEME.text}>esc</Text> menú
          </Text>
        </Box>
      </Box>

      {/* Pie ultra-limpio */}
      <Box justifyContent="space-between" marginTop={0} paddingLeft={1}>
        <Text color={THEME.muted} wrap="truncate-end">
          {truncateLine(notice, Math.max(24, contentWidth - 18))}
        </Text>
        <Text color={THEME.muted}>ctrl+c salir</Text>
      </Box>
    </Box>
  );
}
