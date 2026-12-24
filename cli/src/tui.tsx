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
import { estimateRemainingTurns } from './usage-calibration.ts';
import {
  APP_NAME,
  APP_VERSION,
  type BridgeSnapshot,
  type CommandJob,
  type McpAutoApproveMode,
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

const CONFIG_OPTIONS: Array<{
  key: string;
  action:
    | 'mcp'
    | 'agent'
    | 'skills'
    | 'logs'
    | 'install'
    | 'toggle_auto'
    | 'claude_model'
    | 'claude_effort'
    | 'claude_sessions';
  title: string;
  subtitle: string;
  tag: string;
}> = [
  {
    key: '1',
    action: 'mcp',
    title: 'Configurar MCP',
    subtitle: 'Servidor MCP (stdio y HTTP), token Bearer, herramientas expuestas y JSON copiable',
    tag: 'mcp',
  },
  {
    key: '2',
    action: 'agent',
    title: 'Configurar ACP (Agente IA)',
    subtitle: 'Conecta OpenCode / Antigravity (agy) / personalizado, elige modelo y watchdog anti-ciclos',
    tag: 'acp',
  },
  {
    key: '3',
    action: 'skills',
    title: 'Configurar Skills',
    subtitle: 'Instala skills (ruta local, owner/repo o URL) y agrega la etiqueta <skills> al prompt inicial',
    tag: 'skills',
  },
  {
    key: '4',
    action: 'logs',
    title: 'Panel Log Listening',
    subtitle: 'Monitor clásico del servidor local, historial completo de comandos y salidas',
    tag: 'log',
  },
  {
    key: '5',
    action: 'install',
    title: 'Instalar / actualizar extensión Chrome',
    subtitle: 'Extrae la extensión embebida, copia la ruta y muestra la guía paso a paso',
    tag: 'ext',
  },
  {
    key: '6',
    action: 'toggle_auto',
    title: 'Auto Approve CLI (Claude)',
    subtitle: 'Elige None, Always (sesión), 10 min, 30 min o 1h para ejecutar sin pausar',
    tag: 'auto',
  },
  {
    key: '7',
    action: 'claude_model',
    title: 'Modelo (Claude Web)',
    subtitle: 'Consulta y cambia el modelo activo en claude.ai (Sonnet, Haiku, Más modelos...)',
    tag: 'model',
  },
  {
    key: '8',
    action: 'claude_effort',
    title: 'Esfuerzo (Claude Web)',
    subtitle: 'Consulta y cambia el nivel de esfuerzo en claude.ai (Bajo, Medio, Alto, Extra, Máx)',
    tag: 'effort',
  },
  {
    key: '9',
    action: 'claude_sessions',
    title: 'Sesiones / Ventanas (Claude Web)',
    subtitle: 'Elige entre varias ventanas/navegadores/pestañas de Claude y traslada chats como .md',
    tag: 'tabs',
  },
];

const SLASH_COMMANDS: Array<{
  command: string;
  aliases?: string[];
  description: string;
}> = [
  { command: '/config', aliases: ['/menu'], description: 'Abrir menú de configuración (MCP, ACP, Skills, LOG)' },
  { command: '/sessions', aliases: ['/sesiones', '/tabs', '/ventanas', '/switch'], description: 'Elegir ventana/navegador/pestaña de Claude y trasladar chat (.md)' },
  { command: '/change', aliases: ['/cambiar', '/accounts', '/cuentas', '/cuenta', '/account'], description: 'Cambiar de sesión guardada (/change, /change 2, /change next [-t])' },
  { command: '/transfer', aliases: ['/trasladar', '/migrar', '/handoff'], description: 'Recopilar chat actual en .md e inyectarlo en otra sesión de Claude' },
  { command: '/model', aliases: ['/modelo', '/models'], description: 'Consultar o cambiar el modelo de Claude Web' },
  { command: '/esfuerzo', aliases: ['/effort'], description: 'Consultar o cambiar el esfuerzo (Bajo, Medio, Alto, Extra, Máx)' },
  { command: '/usage', aliases: ['/uso', '/tokens', '/limites', '/limits'], description: 'Ver consumo estimado de tokens, contexto acumulado y peso del modelo' },
  { command: '/skills', aliases: ['/skill'], description: 'Instalar y gestionar skills (<skills> en el prompt inicial)' },
  { command: '/log', aliases: ['/logs'], description: 'Cambiar al panel de Log Listening' },
  { command: '/extencion', aliases: ['/extension', '/ext', '/install'], description: 'Extraer extensión y abrir guía paso a paso' },
  { command: '/help', description: 'Mostrar ayuda y atajos disponibles' },
  { command: '/prompt', description: 'Enviar protocolo [CTM:RUN] + [CTM:DELEGATE] + <skills> a Claude' },
  { command: '/auto', description: 'Alternar modo AUTO / CONFIRMAR' },
  { command: '/sync', description: 'Forzar sincronización con la pestaña de Claude' },
  { command: '/clear', description: 'Limpiar la vista local del chat' },
  { command: '/resume', description: 'Reanudar cadena pausada por límite' },
  { command: '/reset', description: 'Reiniciar contador de pasos de cadena' },
  { command: '/stop', aliases: ['/pause'], description: 'Pausar cadena automática' },
  { command: '/quit', aliases: ['/exit'], description: 'Detener servidor y salir' },
];

const MCP_AUTO_APPROVE_OPTIONS: Array<{
  mode: McpAutoApproveMode;
  label: string;
}> = [
  { mode: 'none', label: 'None' },
  { mode: 'always', label: 'Always' },
  { mode: '10m', label: '10 min' },
  { mode: '30m', label: '30 min' },
  { mode: '1h', label: '1h' },
];

function formatRemainingTime(expiresAtIso: string | null, nowMs: number): string {
  if (!expiresAtIso) return '';
  const diffSec = Math.max(0, Math.ceil((Date.parse(expiresAtIso) - nowMs) / 1000));
  if (diffSec <= 0) return 'expirado';
  const mins = Math.floor(diffSec / 60);
  const secs = diffSec % 60;
  if (mins >= 60) {
    const hrs = Math.floor(mins / 60);
    const remMins = mins % 60;
    return `${hrs}h ${String(remMins).padStart(2, '0')}m`;
  }
  return `${mins}m ${String(secs).padStart(2, '0')}s`;
}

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
    /^Skill cargada:/i.test(trimmed) ||
    /^No se pudo cargar la skill\b/i.test(trimmed) ||
    /^Inspecci[oó]n de pesta[ñn]a\b/i.test(trimmed) ||
    /^Pesta[ñn]as abiertas en Chrome\b/i.test(trimmed) ||
    /^Puntito rojo mostrado\b/i.test(trimmed) ||
    /^No se pudo (?:inspeccionar|se[ñn]alar)\b/i.test(trimmed) ||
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

function formatCompactTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return '0';
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
  return String(Math.round(n));
}

function buildUsageBar(pct: number, width = 20): string {
  const clamped = Math.max(0, Math.min(100, pct));
  const filled = Math.round((clamped / 100) * width);
  return `${'█'.repeat(filled)}${'░'.repeat(Math.max(0, width - filled))}`;
}

function computeEstimatedUsage(snapshot: BridgeSnapshot): {
  totalMessages: number;
  humanTurns: number;
  assistantTurns: number;
  totalChars: number;
  totalWords: number;
  contextTokens: number;
  cumulativeTokens: number;
  avgDivisor: number;
  contextLimit: number;
  contextPct: number;
  modelName: string;
  modelWeight: number;
  effortLabel: string;
  effortMultiplier: number;
  weightedTokens: number;
  estimatedWeightedLimit: number;
  quotaPct: number;
  calibrated: boolean;
  sampleCount: number;
  confidence: number;
  lastSampleWeighted: number | null;
  currentConvCleanEligible: boolean;
  currentConvSampleRecorded: boolean;
  estimatedRemainingTurns: number | null;
} {
  const rs = snapshot.remoteState;
  const rawModel = rs?.currentModel || snapshot.claudeModels.currentModel || 'Sonnet';
  const rawEffort = rs?.currentEffort || snapshot.claudeModels.currentEffort || '';

  let stats = rs?.usageStats ?? null;
  if (!stats) {
    const msgs = rs?.messages ?? [];
    let runningCtx = msgs.length > 0 ? 1200 : 0;
    let cumulative = 0;
    let chars = 0;
    let words = 0;
    let humanTurns = 0;
    let assistantTurns = 0;
    for (const m of msgs) {
      const txt = m.text || '';
      const c = txt.length;
      chars += c;
      words += txt.trim() ? txt.trim().split(/\s+/).length : 0;
      const dense = (txt.match(/[áéíóúüñÁÉÍÓÚÜÑ¿¡{}<>[\]`=;/\\]/g)?.length ?? 0) / Math.max(1, c);
      const div = dense >= 0.025 ? 3.2 : 3.8;
      const t = Math.ceil(c / div);
      if (m.role === 'human') {
        humanTurns += 1;
        runningCtx += t;
      } else {
        assistantTurns += 1;
        cumulative += runningCtx + t;
        runningCtx += t;
      }
    }
    if (assistantTurns === 0 && humanTurns > 0) cumulative = runningCtx;
    stats = {
      totalMessages: msgs.length,
      humanTurns,
      assistantTurns,
      totalChars: chars,
      totalWords: words,
      contextTokens: runningCtx,
      cumulativeTokens: cumulative,
      avgDivisor: 3.3,
    };
  }

  const modelLower = rawModel.toLowerCase();
  const modelWeight = /haiku/.test(modelLower)
    ? 0.3
    : /opus|fable/.test(modelLower)
      ? 3.0
      : 1.0;

  const effText = `${rawEffort} ${rawModel}`.toLowerCase();
  let effortLabel = rawEffort || 'Medio';
  let effortMultiplier = 1.0;
  if (/\b(m[aá]x|m[aá]ximo)\b/.test(effText)) {
    effortLabel = 'Máx';
    effortMultiplier = 4.0;
  } else if (/\b(extra|xhigh)\b/.test(effText)) {
    effortLabel = 'Extra';
    effortMultiplier = 2.2;
  } else if (/\b(alto|high)\b/.test(effText)) {
    effortLabel = 'Alto';
    effortMultiplier = 1.5;
  } else if (/\b(bajo|low)\b/.test(effText)) {
    effortLabel = 'Bajo';
    effortMultiplier = 0.8;
  } else if (/\b(medio|medium)\b/.test(effText)) {
    effortLabel = 'Medio';
    effortMultiplier = 1.0;
  }

  const contextLimit = 200_000;
  const contextPct = Math.min(100, (stats.contextTokens / contextLimit) * 100);
  const weightedTokens = Math.round(stats.cumulativeTokens * modelWeight * effortMultiplier);
  const cal = snapshot.usageCalibration;
  const estimatedWeightedLimit = Math.max(10_000, cal?.estimatedWeightedLimit || 120_000);
  const quotaPct = Math.min(100, (weightedTokens / estimatedWeightedLimit) * 100);
  const remainingTurns = estimateRemainingTurns({
    contextTokens: stats.contextTokens,
    weightedTokens,
    estimatedWeightedLimit,
    humanTurns: stats.humanTurns,
    assistantTurns: stats.assistantTurns,
    modelWeight,
    effortMultiplier,
  });

  return {
    ...stats,
    contextLimit,
    contextPct,
    modelName: rawModel,
    modelWeight,
    effortLabel,
    effortMultiplier,
    weightedTokens,
    estimatedWeightedLimit,
    quotaPct,
    calibrated: Boolean(cal?.calibrated),
    sampleCount: cal?.sampleCount ?? 0,
    confidence: cal?.confidence ?? 0,
    lastSampleWeighted: cal?.lastSampleWeighted ?? null,
    currentConvCleanEligible: Boolean(cal?.currentConvCleanEligible),
    currentConvSampleRecorded: Boolean(cal?.currentConvSampleRecorded),
    estimatedRemainingTurns: remainingTurns,
  };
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
  const hasCtmBlock = /\[CTM:(?:RUN|DELEGATE|SKILL|TAB|POINT)/i.test(text);
  if (!hasCtmBlock) {
    return { cleaned: text.trim(), hasCtmBlock: false, streamingCtmBlock: false };
  }

  // 1) Elimina bloques completos [CTM:RUN], [CTM:DELEGATE], [CTM:SKILL], [CTM:TAB] y [CTM:POINT]
  let cleaned = text.replace(/\[CTM:RUN[^\]]*\][\s\S]*?\[\/CTM:RUN\]/gi, '');
  cleaned = cleaned.replace(/\[CTM:DELEGATE[^\]]*\][\s\S]*?\[\/CTM:DELEGATE\]/gi, '');
  cleaned = cleaned.replace(/\[CTM:SKILL[^\]]*\][\s\S]*?\[\/CTM:SKILL\]/gi, '');
  cleaned = cleaned.replace(/\[CTM:TAB[^\]]*\][\s\S]*?\[\/CTM:TAB\]/gi, '');
  cleaned = cleaned.replace(/\[CTM:POINT[^\]]*\][\s\S]*?\[\/CTM:POINT\]/gi, '');
  // 2) Detecta y oculta bloques abiertos aún en streaming
  const streamingCtmBlock = /\[CTM:(?:RUN|DELEGATE|SKILL|TAB|POINT)/i.test(cleaned);
  cleaned = cleaned.replace(/\[CTM:(?:RUN|DELEGATE|SKILL|TAB|POINT)[^\]]*\][\s\S]*$/gi, '');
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

      // Si es el primer mensaje enviado con el protocolo CTM+ACP(+SKILLS) antepuesto, mostramos limpio solo el mensaje del usuario
      const autoProtoMarker = 'Primera instrucción del usuario (actúa directamente siguiendo el protocolo anterior, sin repetir las reglas):';
      let displayHumanText = msg.text;
      let hasAutoProtoTag = false;
      let hasAutoSkillsTag = false;
      const markerIdx = msg.text.indexOf(autoProtoMarker);
      if (markerIdx >= 0) {
        hasAutoSkillsTag = msg.text.slice(0, markerIdx).includes('<skills>');
        displayHumanText = msg.text.slice(markerIdx + autoProtoMarker.length).trim();
        hasAutoProtoTag = true;
      }

      const wrapped = wrapText(displayHumanText, maxWidth - 4);
      wrapped.forEach((line, idx) => {
        pushLine({
          prefix: '┃ ',
          prefixColor: THEME.accent,
          text:
            idx === 0 && hasAutoProtoTag
              ? `${hasAutoSkillsTag ? '[CTM+ACP+SKILLS]' : '[CTM+ACP]'} ${line}`
              : line,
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
  initialMode = 'remote',
}: AppProps): React.ReactElement {
  const { exit } = useApp();
  const { stdout } = useStdout();

  const [termSize, setTermSize] = useState(() => ({
    rows: stdout?.rows ?? 30,
    columns: stdout?.columns ?? 100,
  }));

  const [snapshot, setSnapshot] = useState<BridgeSnapshot>(() => controller.getSnapshot());
  const [mode, setMode] = useState<TuiMode>(initialMode);
  const [configIndex, setConfigIndex] = useState<number>(0);
  const [notice, setNotice] = useState<string>('Listo · escribe / para comandos o tu mensaje para Claude');
  const [helpOpen, setHelpOpen] = useState<boolean>(false);
  const [slashIndex, setSlashIndex] = useState<number>(0);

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
  const [mcpAutoIndex, setMcpAutoIndex] = useState<number>(0);
  const [clockNow, setClockNow] = useState<number>(() => Date.now());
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
  const [acpAutoPickerOpen, setAcpAutoPickerOpen] = useState<boolean>(false);
  const [acpAutoIndex, setAcpAutoIndex] = useState<number>(0);
  const [cliAutoPickerOpen, setCliAutoPickerOpen] = useState<boolean>(false);
  const [skillIndex, setSkillIndex] = useState<number>(0);
  const [skillInstallOpen, setSkillInstallOpen] = useState<boolean>(false);
  const [skillInstallInput, setSkillInstallInput] = useState<string>('');
  const [skillInstallScope, setSkillInstallScope] = useState<'claudia' | 'project'>('claudia');
  const [skillInstalling, setSkillInstalling] = useState<boolean>(false);
  const [modelPickerOpen, setModelPickerOpen] = useState<boolean>(false);
  const [effortPickerOpen, setEffortPickerOpen] = useState<boolean>(false);
  const [usagePanelOpen, setUsagePanelOpen] = useState<boolean>(false);
  const [sessionPickerMode, setSessionPickerMode] = useState<null | 'select' | 'transfer'>(null);
  const [sessionPickerIndex, setSessionPickerIndex] = useState<number>(0);
  const [sessionTransferring, setSessionTransferring] = useState<boolean>(false);
  const [accountPickerOpen, setAccountPickerOpen] = useState<boolean>(false);
  const [accountPickerIndex, setAccountPickerIndex] = useState<number>(0);
  const [accountSwitching, setAccountSwitching] = useState<boolean>(false);
  const [modelPickerIndex, setModelPickerIndex] = useState<number>(0);
  const [effortPickerIndex, setEffortPickerIndex] = useState<number>(0);
  const [cliAutoIndex, setCliAutoIndex] = useState<number>(0);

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
    setHelpOpen(false);
    setModelPickerOpen(false);
    setEffortPickerOpen(false);
    setUsagePanelOpen(false);
    setSessionPickerMode(null);
    setAccountPickerOpen(false);
    if (next === 'install') {
      if (!extensionGuide) {
        triggerInstallExtension();
      } else {
        setNotice('Guía de extensión Chrome · Esc vuelve al chat');
      }
      return;
    }
    if (next === 'logs') {
      setNotice('Panel Log Listening · Esc vuelve al chat');
      return;
    }
    if (next === 'remote') {
      setScrollOffset(0);
      controller.requestRemoteSync();
      setNotice('Remote Web · escribe / para ver comandos');
      return;
    }
    if (next === 'mcp') {
      controller.requestRemoteSync();
      const idx = MCP_AUTO_APPROVE_OPTIONS.findIndex(
        (o) => o.mode === controller.getSnapshot().mcpAutoApproveMode,
      );
      setMcpAutoIndex(idx >= 0 ? idx : 0);
      setNotice('Configuración MCP · ←/→ + Enter para Auto Approve · Esc vuelve a /config');
      return;
    }
    if (next === 'agent') {
      setAcpInputOpen(false);
      setAcpModelPickerOpen(false);
      setAcpAgentPickerOpen(false);
      setAcpCustomCmdOpen(false);
      setAcpAutoPickerOpen(false);
      setAcpActionIndex(0);
      setNotice('Configuración ACP · usa ↑/↓ + Enter · Esc vuelve a /config');
      return;
    }
    if (next === 'skills') {
      controller.skills.reload();
      setSkillInstallOpen(false);
      setSkillInstallInput('');
      setNotice('Skills · Enter activa/desactiva · [i] instalar · [p] <skills> en prompt · Esc vuelve');
      return;
    }
    if (next === 'config') {
      setCliAutoPickerOpen(false);
    }
    setNotice('Configuración · elige MCP, ACP, Skills, LOG o Auto Approve CLI (Esc vuelve al chat)');
  };

  useEffect(() => {
    if (initialMode === 'install' && !extensionGuide) {
      triggerInstallExtension();
    } else if (initialMode === 'remote') {
      controller.requestRemoteSync();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (snapshot.autoRotateEvent?.message) {
      setNotice(snapshot.autoRotateEvent.message);
      if (snapshot.autoRotateEvent.status === 'completed') {
        setHiddenMessageCount(0);
        setScrollOffset(0);
      }
    }
  }, [snapshot.autoRotateEvent?.updatedAt]);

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

  const executeAccountSwitch = (
    picked: { id: string; label: string } | null,
    transferCurrentChat: boolean,
    autoSend: boolean,
  ) => {
    if (!picked || accountSwitching) return;
    setAccountSwitching(true);
    setNotice(
      transferCurrentChat
        ? `Cambiando a "${picked.label}" y trasladando chat (.md)...`
        : `Cambiando sesión de Claude a "${picked.label}"...`,
    );
    void controller
      .switchClaudeAccount(picked.id, { transferCurrentChat, autoSend })
      .then((res) => {
        if (res.ok) {
          setAccountPickerOpen(false);
          setHiddenMessageCount(0);
          setScrollOffset(0);
          if (transferCurrentChat && res.transferred) {
            setAwaitingReplyBaseCount(0);
            setNotice(
              `✓ Sesión cambiada a "${picked.label}" y chat trasladado (${res.messageCount || 0} turnos)${autoSend ? ' ✓' : ' (pegado)'}`,
            );
          } else if (transferCurrentChat && res.transferError) {
            setNotice(`Sesión cambiada a "${picked.label}", pero: ${res.transferError}`);
          } else {
            setNotice(`✓ Sesión cambiada a "${picked.label}" en la misma pestaña`);
          }
        } else {
          setNotice(`Error: ${res.error || 'No se pudo cambiar la sesión'}`);
        }
      })
      .finally(() => {
        setAccountSwitching(false);
      });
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

      if (cmd === '/config' || cmd === '/menu' || cmd === '/settings') {
        openMode('config');
        return;
      }
      if (cmd === '/log' || cmd === '/logs') {
        openMode('logs');
        return;
      }
      if (cmd === '/extencion' || cmd === '/extension' || cmd === '/install' || cmd === '/ext') {
        openMode('install');
        return;
      }
      if (
        cmd === '/change' ||
        cmd === '/cambiar' ||
        cmd === '/accounts' ||
        cmd === '/cuentas' ||
        cmd === '/cuenta' ||
        cmd === '/account'
      ) {
        setHelpOpen(false);
        setModelPickerOpen(false);
        setEffortPickerOpen(false);
        setUsagePanelOpen(false);
        setSessionPickerMode(null);
        controller.requestRemoteSync();
        const accounts = snapshot.savedAccounts;
        const rawTokens = trimmed.split(/\s+/).slice(1);
        const wantsTransfer = rawTokens.some(
          (tok) => tok === '-t' || tok === '--transfer' || tok === '--trasladar',
        );
        const wantsPasteOnly = rawTokens.some((tok) => tok === '-p' || tok === '--paste');
        const targetQuery = rawTokens
          .filter(
            (tok) =>
              tok !== '-t' &&
              tok !== '--transfer' &&
              tok !== '--trasladar' &&
              tok !== '-p' &&
              tok !== '--paste',
          )
          .join(' ')
          .trim();

        if (targetQuery) {
          if (accounts.length === 0) {
            setNotice('No hay sesiones registradas. Ábrelas en el popup de la extensión (+ Registrar sesión).');
            return;
          }
          let targetAcc = null as (typeof accounts)[number] | null;
          const qLower = targetQuery.toLowerCase();
          if (qLower === 'next' || qLower === 'siguiente' || qLower === 'sig') {
            const activeIdx = accounts.findIndex((a) => a.isActive);
            const ordered =
              activeIdx >= 0
                ? [...accounts.slice(activeIdx + 1), ...accounts.slice(0, activeIdx)]
                : [...accounts];
            targetAcc =
              ordered.find((a) => !a.isActive && !a.rateLimited) ||
              ordered.find((a) => !a.isActive) ||
              ordered[0] ||
              null;
          } else if (/^\d+$/.test(targetQuery)) {
            const numIdx = Number.parseInt(targetQuery, 10) - 1;
            if (numIdx >= 0 && numIdx < accounts.length) {
              targetAcc = accounts[numIdx] ?? null;
            }
          } else {
            targetAcc =
              accounts.find((a) => a.label.toLowerCase() === qLower) ||
              accounts.find((a) => a.label.toLowerCase().includes(qLower)) ||
              null;
          }

          if (!targetAcc) {
            setNotice(
              `No encontré la sesión "${targetQuery}". Usa /change para ver la lista (${accounts.length} guardadas).`,
            );
            return;
          }
          executeAccountSwitch(targetAcc, wantsTransfer || wantsPasteOnly, !wantsPasteOnly);
          return;
        }

        const otherIdx = accounts.findIndex((a) => !a.isActive && !a.rateLimited);
        const fallbackIdx = otherIdx >= 0 ? otherIdx : accounts.findIndex((a) => !a.isActive);
        setAccountPickerIndex(fallbackIdx >= 0 ? fallbackIdx : 0);
        setAccountPickerOpen(true);
        setNotice(
          accounts.length > 0
            ? `${accounts.length} sesión(es) registrada(s) · Enter cambiar · t cambiar + trasladar (.md)`
            : 'Registra sesiones desde el popup de la extensión (+ Registrar sesión)',
        );
        return;
      }
      if (
        cmd === '/usage' ||
        cmd === '/uso' ||
        cmd === '/tokens' ||
        cmd === '/limites' ||
        cmd === '/limits'
      ) {
        const sub = (trimmed.split(/\s+/)[1] || '').toLowerCase();
        if (sub === 'reset' || sub === 'clear' || sub === 'reiniciar') {
          controller.resetUsageCalibration();
          setNotice('Calibración adaptativa de cuota reiniciada a valores base.');
          return;
        }
        setHelpOpen(false);
        setModelPickerOpen(false);
        setEffortPickerOpen(false);
        setSessionPickerMode(null);
        setAccountPickerOpen(false);
        controller.requestRemoteSync();
        setUsagePanelOpen((prev) => !prev);
        setNotice('Consumo estimado y calibración adaptativa · c reiniciar cal. · Esc cerrar');
        return;
      }
      if (
        cmd === '/sessions' ||
        cmd === '/sesiones' ||
        cmd === '/session' ||
        cmd === '/tabs' ||
        cmd === '/ventanas' ||
        cmd === '/switch'
      ) {
        setHelpOpen(false);
        setModelPickerOpen(false);
        setEffortPickerOpen(false);
        controller.requestRemoteSync();
        const sessions = snapshot.claudeSessions;
        const activeIdx = sessions.findIndex((s) => s.sessionKey === snapshot.activeSessionKey);
        setSessionPickerIndex(activeIdx >= 0 ? activeIdx : 0);
        setSessionPickerMode('select');
        setNotice(
          sessions.length > 0
            ? `${sessions.length} sesión(es) de Claude · Enter cambiar · t trasladar chat (.md)`
            : 'Buscando ventanas/navegadores con claude.ai...',
        );
        return;
      }
      if (
        cmd === '/transfer' ||
        cmd === '/trasladar' ||
        cmd === '/migrar' ||
        cmd === '/handoff'
      ) {
        setHelpOpen(false);
        setModelPickerOpen(false);
        setEffortPickerOpen(false);
        controller.requestRemoteSync();
        const sessions = snapshot.claudeSessions;
        const otherIdx = sessions.findIndex(
          (s) => s.sessionKey !== snapshot.activeSessionKey && !s.rateLimit?.reached,
        );
        const anyOtherIdx = sessions.findIndex((s) => s.sessionKey !== snapshot.activeSessionKey);
        setSessionPickerIndex(otherIdx >= 0 ? otherIdx : anyOtherIdx >= 0 ? anyOtherIdx : 0);
        setSessionPickerMode('transfer');
        setNotice(
          sessions.length > 1
            ? 'Elige la sesión/ventana destino para inyectar el resumen .md (Enter enviar · p solo pegar)'
            : 'Abre otra pestaña, ventana o navegador con claude.ai y pulsa r para recargar',
        );
        return;
      }
      if (cmd === '/esfuerzo' || cmd === '/effort') {
        const rest = trimmed.slice(cmdRaw!.length).trim();
        setHelpOpen(false);
        setModelPickerOpen(false);

        if (!rest) {
          setEffortPickerOpen(true);
          setNotice('Consultando niveles de esfuerzo en claude.ai...');
          void controller.listClaudeModels('efforts').then((res) => {
            if (!res.ok) {
              setNotice(res.error || 'No se pudo consultar el esfuerzo en claude.ai');
              return;
            }
            const efforts = res.efforts ?? [];
            const activeE = efforts.findIndex((e) => e.selected);
            setEffortPickerIndex(activeE >= 0 ? activeE : 0);
            if (efforts.length === 0) {
              setNotice('El modelo actual no mostró opciones de esfuerzo en claude.ai');
            } else {
              setNotice(
                `Esfuerzo actual: ${res.currentEffort || 'desconocido'} · ↑/↓ elegir · Enter aplicar`,
              );
            }
          });
          return;
        }

        setNotice(`Cambiando esfuerzo a "${rest}" en claude.ai...`);
        void controller.selectClaudeModel({ effort: rest }).then((res) => {
          setNotice(
            res.ok
              ? `✓ Esfuerzo actualizado: ${res.currentModel || res.selectedEffort || rest}`
              : `Error: ${res.error || 'No se pudo cambiar el esfuerzo'}`,
          );
        });
        return;
      }
      if (cmd === '/model' || cmd === '/modelo' || cmd === '/models') {
        const rest = trimmed.slice(cmdRaw!.length).trim();
        setHelpOpen(false);
        setEffortPickerOpen(false);

        if (!rest) {
          setModelPickerOpen(true);
          setNotice('Consultando modelos disponibles en claude.ai...');
          void controller.listClaudeModels('models').then((res) => {
            if (!res.ok) {
              setNotice(res.error || 'No se pudieron consultar los modelos en claude.ai');
              return;
            }
            const models = res.models ?? [];
            const activeM = models.findIndex((m) => m.selected);
            setModelPickerIndex(activeM >= 0 ? activeM : 0);
            setNotice(
              `Modelo actual: ${res.currentModel || 'desconocido'} · ↑/↓ elegir · Enter aplicar`,
            );
          });
          return;
        }

        const effortPrefixMatch = rest.match(/^(?:esfuerzo|effort)\s+(.+)$/i);
        const pureEffortMatch = /^(?:bajo|low|medio|medium|alto|high|extra|xhigh|m[aá]x|m[aá]ximo)$/i.test(
          rest,
        );

        if (effortPrefixMatch || pureEffortMatch) {
          const effTarget = (effortPrefixMatch ? effortPrefixMatch[1] : rest).trim();
          setNotice(`Cambiando esfuerzo a "${effTarget}" en claude.ai...`);
          void controller.selectClaudeModel({ effort: effTarget }).then((res) => {
            setNotice(
              res.ok
                ? `✓ Esfuerzo actualizado: ${res.currentModel || res.selectedEffort || effTarget}`
                : `Error: ${res.error || 'No se pudo cambiar el esfuerzo'}`,
            );
          });
          return;
        }

        setNotice(`Cambiando modelo a "${rest}" en claude.ai...`);
        void controller.selectClaudeModel({ modelName: rest }).then((res) => {
          setNotice(
            res.ok
              ? `✓ Modelo activo: ${res.currentModel || res.selectedName || rest}`
              : `Error: ${res.error || 'No se pudo cambiar el modelo'}`,
          );
        });
        return;
      }
      if (cmd === '/skills' || cmd === '/skill') {
        const rest = trimmed.slice(cmdRaw!.length).trim();
        if (!rest) {
          openMode('skills');
          return;
        }
        const parts = rest.split(/\s+/);
        const sub = (parts[0] || '').toLowerCase();
        const subRest = rest.slice(parts[0]!.length).trim();

        if (sub === 'on') {
          controller.skills.setInjectInPrompt(true);
          setNotice('Etiqueta <skills> activada en el prompt de inicio de contexto');
          return;
        }
        if (sub === 'off') {
          controller.skills.setInjectInPrompt(false);
          setNotice('Etiqueta <skills> desactivada en el prompt de inicio');
          return;
        }
        if (sub === 'reload' || sub === 'refresh') {
          const snap = controller.skills.reload();
          setNotice(`Skills recargadas: ${snap.enabledCount}/${snap.skills.length} activas`);
          return;
        }
        if (sub === 'remove' || sub === 'rm' || sub === 'delete' || sub === 'uninstall') {
          if (!subRest) {
            setNotice('Uso: /skills remove <nombre>');
            return;
          }
          const res = controller.skills.remove(subRest);
          setNotice(
            res.ok
              ? `Skill eliminada: ${res.removed?.name || subRest}`
              : res.error || 'No se pudo eliminar la skill',
          );
          return;
        }
        if (sub === 'init' || sub === 'new') {
          if (!subRest) {
            setNotice('Uso: /skills init <nombre> [--project]');
            return;
          }
          const isProj = /(?:^|\s)--project\b/i.test(subRest);
          const nameOnly = subRest.replace(/(?:^|\s)--project\b/gi, '').trim();
          const res = controller.skills.initSkill(nameOnly, {
            scope: isProj ? 'project' : 'claudia',
          });
          setNotice(
            res.ok
              ? `Skill creada: ${res.installed[0]?.name} (${res.installed[0]?.filePath})`
              : res.error || 'No se pudo crear la skill',
          );
          return;
        }

        // /skills install <source> | /skills add <source> | /skills <source>
        const rawInstallSource =
          sub === 'install' || sub === 'add' ? subRest : rest;
        const isProj = /(?:^|\s)--project\b/i.test(rawInstallSource);
        const cleanSource = rawInstallSource.replace(/(?:^|\s)--project\b/gi, '').trim();
        if (!cleanSource) {
          openMode('skills');
          return;
        }
        setSkillInstalling(true);
        setNotice(`Instalando skill desde ${truncateLine(cleanSource, 42)}...`);
        void controller.skills
          .install(cleanSource, { scope: isProj ? 'project' : 'claudia' })
          .then((res) => {
            if (res.ok) {
              const names = res.installed.map((s) => s.name).join(', ');
              setNotice(
                `Skill instalada (${res.installed.length}): ${truncateLine(names, 42)} · usa /prompt para actualizar el chat`,
              );
            } else {
              setNotice(`Error al instalar skill: ${res.error || 'fallo desconocido'}`);
            }
          })
          .finally(() => {
            setSkillInstalling(false);
          });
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
        const arg = (trimmed.split(/\s+/)[1] || '').toLowerCase();
        if (arg === 'none' || arg === 'off' || arg === '0') {
          controller.setCliAutoApproveMode('none');
          setNotice('CLI Auto Approve desactivado (None)');
        } else if (arg === 'always' || arg === 'on') {
          controller.setCliAutoApproveMode('always');
          setNotice('CLI Auto Approve: Always (solo esta sesión)');
        } else if (arg === '10m' || arg === '10' || arg === '10min') {
          controller.setCliAutoApproveMode('10m');
          setNotice('CLI Auto Approve activado por 10 min');
        } else if (arg === '30m' || arg === '30' || arg === '30min') {
          controller.setCliAutoApproveMode('30m');
          setNotice('CLI Auto Approve activado por 30 min');
        } else if (arg === '1h' || arg === '60m' || arg === '60') {
          controller.setCliAutoApproveMode('1h');
          setNotice('CLI Auto Approve activado por 1h');
        } else {
          const nextAuto = controller.toggleAutoApprove();
          setNotice(nextAuto ? 'CLI Auto Approve: Always (sesión)' : 'CLI Auto Approve: None (confirmar)');
        }
        return;
      }
      if (cmd === '/prompt') {
        const res = controller.sendRemotePrompt();
        if (res.ok) setAwaitingReplyBaseCount(assistantMsgCount);
        const skillsSuffix =
          snapshot.skills.injectInPrompt && snapshot.skills.enabledCount > 0
            ? ` + <skills>(${snapshot.skills.enabledCount})`
            : '';
        setNotice(
          res.ok
            ? `Protocolo [CTM:RUN] + [CTM:DELEGATE]${skillsSuffix} enviado`
            : res.error || 'Error al enviar protocolo',
        );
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
        setHelpOpen(false);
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
        setHelpOpen((prev) => !prev);
        setNotice('Ayuda de comandos · pulsa Esc para cerrar');
        return;
      }
    }

    setHelpOpen(false);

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
      (mode === 'remote' &&
        (Boolean(remoteLoadingState) ||
          snapshot.claudeModels.loading ||
          sessionTransferring ||
          accountSwitching ||
          snapshot.autoRotateEvent?.status === 'starting')) ||
      (mode === 'agent' && acpIsBusy) ||
      skillInstalling;
    if (!animateNow) {
      setLoadingStartedAt(null);
      return;
    }
    setLoadingStartedAt((prev) => prev ?? Date.now());
    const timer = setInterval(() => {
      setAnimTick((prev) => (prev + 1) % 10_000);
    }, 85);
    return () => clearInterval(timer);
  }, [
    mode,
    remoteLoadingState,
    snapshot.claudeModels.loading,
    sessionTransferring,
    accountSwitching,
    snapshot.autoRotateEvent?.status,
    acpIsBusy,
    skillInstalling,
  ]);

  // Refresco del contador regresivo cuando CLI, MCP o ACP Auto Approve tiene temporizador (10m / 30m / 1h)
  useEffect(() => {
    if (
      !snapshot.cliAutoApproveExpiresAt &&
      !snapshot.mcpAutoApproveExpiresAt &&
      !snapshot.acp.autoApproveExpiresAt
    ) {
      return;
    }
    setClockNow(Date.now());
    const timer = setInterval(() => {
      setClockNow(Date.now());
    }, 1000);
    return () => clearInterval(timer);
  }, [
    snapshot.cliAutoApproveExpiresAt,
    snapshot.mcpAutoApproveExpiresAt,
    snapshot.acp.autoApproveExpiresAt,
  ]);

  const contentWidth = Math.max(40, termSize.columns - 4);
  // Reservamos 2 columnas a la derecha para la barra de scroll y margen de seguridad contra auto-wrap
  const transcriptTextWidth = Math.max(28, contentWidth - 4);
  const remoteTranscriptLines = useMemo(
    () => buildRemoteTranscriptLines(snapshot, transcriptTextWidth, hiddenMessageCount),
    [snapshot, transcriptTextWidth, hiddenMessageCount],
  );

  const isSlashMenuOpen =
    mode === 'remote' &&
    !hasAnyPendingApproval &&
    !activeAcpPerm &&
    inputValue.startsWith('/') &&
    !inputValue.includes(' ');

  const filteredSlashCommands = useMemo(() => {
    if (!isSlashMenuOpen) return [];
    const q = inputValue.toLowerCase();
    if (q === '/') return SLASH_COMMANDS;
    return SLASH_COMMANDS.filter(
      (item) =>
        item.command.startsWith(q) ||
        (item.aliases && item.aliases.some((alias) => alias.startsWith(q))),
    );
  }, [isSlashMenuOpen, inputValue]);

  useEffect(() => {
    setSlashIndex(0);
  }, [inputValue]);

  const visibleSlashCount = Math.min(6, filteredSlashCommands.length);
  const slashPopupRows = isSlashMenuOpen && visibleSlashCount > 0 ? visibleSlashCount + 2 : 0;
  const visibleModelCount = Math.min(6, Math.max(1, snapshot.claudeModels.models.length));
  const visibleEffortCount = Math.min(6, Math.max(1, snapshot.claudeModels.efforts.length));
  const visibleSessionCount = Math.min(6, Math.max(1, snapshot.claudeSessions.length));
  const visibleAccountCount = Math.min(6, Math.max(1, snapshot.savedAccounts.length));
  const modelPickerRows =
    modelPickerOpen && !isSlashMenuOpen
      ? snapshot.claudeModels.loading
        ? 4
        : visibleModelCount + 4
      : 0;
  const effortPickerRows =
    effortPickerOpen && !isSlashMenuOpen && !modelPickerOpen
      ? snapshot.claudeModels.loading
        ? 4
        : visibleEffortCount + 4
      : 0;
  const sessionPickerRows =
    sessionPickerMode && !isSlashMenuOpen && !modelPickerOpen && !effortPickerOpen
      ? sessionTransferring
        ? 4
        : visibleSessionCount + 4
      : 0;
  const accountPickerRows =
    accountPickerOpen && !isSlashMenuOpen && !modelPickerOpen && !effortPickerOpen && !sessionPickerMode
      ? accountSwitching
        ? 4
        : visibleAccountCount + 4
      : 0;
  const usagePanelRows =
    usagePanelOpen &&
    !isSlashMenuOpen &&
    !modelPickerOpen &&
    !effortPickerOpen &&
    !sessionPickerMode &&
    !accountPickerOpen
      ? 11
      : 0;
  const helpCardRows =
    helpOpen &&
    !isSlashMenuOpen &&
    !modelPickerOpen &&
    !effortPickerOpen &&
    !sessionPickerMode &&
    !accountPickerOpen &&
    !usagePanelOpen
      ? 12
      : 0;

  const activeRateLimit = snapshot.remoteState?.rateLimit?.reached
    ? snapshot.remoteState.rateLimit
    : null;
  const fallbackAvailableSession = useMemo(
    () =>
      snapshot.claudeSessions.find(
        (s) => s.sessionKey !== snapshot.activeSessionKey && !s.rateLimit?.reached,
      ) ?? null,
    [snapshot.claudeSessions, snapshot.activeSessionKey],
  );
  const fallbackSavedAccount = useMemo(
    () => snapshot.savedAccounts.find((a) => !a.isActive && !a.rateLimited) ?? null,
    [snapshot.savedAccounts],
  );
  const rateLimitBannerRows =
    activeRateLimit && !activeAcpPerm && !hasAnyPendingApproval ? 3 : 0;

  const composerInputWidth = Math.max(20, contentWidth - 4);
  const composerInputRows = Math.max(1, Math.ceil((inputValue.length + 1) / composerInputWidth));
  const reservedRemoteRows =
    2 + // cabecera con borde inferior
    1 + // marginTop del área de conversación
    (activeAcpPerm || hasAnyPendingApproval ? 5 : 0) +
    rateLimitBannerRows +
    (snapshot.remoteState?.chainPausedReason === 'limit' && !hasAnyPendingApproval && !activeAcpPerm && !activeRateLimit ? 2 : 0) +
    (remoteLoadingState ? 2 : 0) +
    slashPopupRows +
    modelPickerRows +
    effortPickerRows +
    sessionPickerRows +
    accountPickerRows +
    usagePanelRows +
    helpCardRows +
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
    // 1) MENÚ DE CONFIGURACIÓN (/config)
    // -----------------------------------------------------------------------
    if (mode === 'config') {
      if (cliAutoPickerOpen) {
        if (key.escape) {
          setCliAutoPickerOpen(false);
          setNotice('Selector Auto Approve CLI cerrado');
          return;
        }
        if (key.leftArrow || key.upArrow || input === 'k') {
          setCliAutoIndex(
            (prev) => (prev + MCP_AUTO_APPROVE_OPTIONS.length - 1) % MCP_AUTO_APPROVE_OPTIONS.length,
          );
          return;
        }
        if (key.rightArrow || key.downArrow || key.tab || input === 'j') {
          setCliAutoIndex((prev) => (prev + 1) % MCP_AUTO_APPROVE_OPTIONS.length);
          return;
        }
        if (key.return) {
          const picked = MCP_AUTO_APPROVE_OPTIONS[cliAutoIndex];
          setCliAutoPickerOpen(false);
          if (picked) {
            controller.setCliAutoApproveMode(picked.mode);
            setNotice(
              picked.mode === 'none'
                ? 'CLI Auto Approve desactivado (None)'
                : picked.mode === 'always'
                  ? 'CLI Auto Approve: Always (solo esta sesión; vuelve a None al cerrar)'
                  : `CLI Auto Approve activado por ${picked.label}`,
            );
          }
          return;
        }
        return;
      }

      const executeConfigOption = (idx: number) => {
        const opt = CONFIG_OPTIONS[idx];
        if (!opt) return;
        if (opt.action === 'toggle_auto') {
          const curIdx = MCP_AUTO_APPROVE_OPTIONS.findIndex(
            (o) => o.mode === snapshot.cliAutoApproveMode,
          );
          setCliAutoIndex(curIdx >= 0 ? curIdx : 0);
          setCliAutoPickerOpen(true);
          setNotice('Elige Auto Approve CLI (Claude) con ←/→ + Enter (Esc cierra)');
          return;
        }
        if (opt.action === 'claude_model') {
          setMode('remote');
          setHelpOpen(false);
          setEffortPickerOpen(false);
          setModelPickerOpen(true);
          setNotice('Consultando modelos disponibles en claude.ai...');
          void controller.listClaudeModels('models').then((res) => {
            if (!res.ok) {
              setNotice(res.error || 'No se pudieron consultar los modelos en claude.ai');
              return;
            }
            const models = res.models ?? [];
            const activeM = models.findIndex((m) => m.selected);
            setModelPickerIndex(activeM >= 0 ? activeM : 0);
            setNotice(
              `Modelo actual: ${res.currentModel || 'desconocido'} · ↑/↓ elegir · Enter aplicar`,
            );
          });
          return;
        }
        if (opt.action === 'claude_effort') {
          setMode('remote');
          setHelpOpen(false);
          setModelPickerOpen(false);
          setSessionPickerMode(null);
          setEffortPickerOpen(true);
          setNotice('Consultando niveles de esfuerzo en claude.ai...');
          void controller.listClaudeModels('efforts').then((res) => {
            if (!res.ok) {
              setNotice(res.error || 'No se pudo consultar el esfuerzo en claude.ai');
              return;
            }
            const efforts = res.efforts ?? [];
            const activeE = efforts.findIndex((e) => e.selected);
            setEffortPickerIndex(activeE >= 0 ? activeE : 0);
            setNotice(
              efforts.length > 0
                ? `Esfuerzo actual: ${res.currentEffort || 'desconocido'} · ↑/↓ elegir · Enter aplicar`
                : 'El modelo actual no mostró opciones de esfuerzo en claude.ai',
            );
          });
          return;
        }
        if (opt.action === 'claude_sessions') {
          setMode('remote');
          setHelpOpen(false);
          setModelPickerOpen(false);
          setEffortPickerOpen(false);
          controller.requestRemoteSync();
          const sessions = snapshot.claudeSessions;
          const activeIdx = sessions.findIndex((s) => s.sessionKey === snapshot.activeSessionKey);
          setSessionPickerIndex(activeIdx >= 0 ? activeIdx : 0);
          setSessionPickerMode('select');
          setNotice(
            sessions.length > 0
              ? `${sessions.length} sesión(es) detectada(s) · Enter cambiar · t trasladar (.md)`
              : 'Buscando sesiones de claude.ai...',
          );
          return;
        }
        openMode(opt.action);
      };

      if (key.upArrow || input === 'k') {
        setConfigIndex((prev) => (prev + CONFIG_OPTIONS.length - 1) % CONFIG_OPTIONS.length);
        return;
      }
      if (key.downArrow || input === 'j') {
        setConfigIndex((prev) => (prev + 1) % CONFIG_OPTIONS.length);
        return;
      }
      if (key.return) {
        executeConfigOption(configIndex);
        return;
      }
      if (
        input === '1' ||
        input === '2' ||
        input === '3' ||
        input === '4' ||
        input === '5' ||
        input === '6' ||
        input === '7' ||
        input === '8' ||
        input === '9'
      ) {
        const idx = Number(input) - 1;
        setConfigIndex(idx);
        executeConfigOption(idx);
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
      if (key.escape || input.toLowerCase() === 'b') {
        openMode('remote');
        return;
      }
      if (input.toLowerCase() === 'q') {
        controller.stop();
        exit();
      }
      return;
    }

    // -----------------------------------------------------------------------
    // 1.5) PANEL DE SKILLS (/skills)
    // -----------------------------------------------------------------------
    if (mode === 'skills') {
      const skillList = snapshot.skills.skills;
      const safeIdx =
        skillList.length > 0 ? Math.min(skillIndex, skillList.length - 1) : 0;

      if (skillInstallOpen) {
        if (key.escape) {
          setSkillInstallOpen(false);
          setSkillInstallInput('');
          setNotice('Instalación cancelada');
          return;
        }
        if (key.return) {
          const src = skillInstallInput.trim();
          setSkillInstallOpen(false);
          setSkillInstallInput('');
          if (!src || skillInstalling) return;
          const useProject =
            skillInstallScope === 'project' || /(?:^|\s)--project\b/i.test(src);
          const cleanSrc = src.replace(/(?:^|\s)--project\b/gi, '').trim();
          setSkillInstalling(true);
          setNotice(`Instalando skill (${useProject ? 'proyecto' : 'global'}) desde ${truncateLine(cleanSrc, 36)}...`);
          void controller.skills
            .install(cleanSrc, { scope: useProject ? 'project' : 'claudia' })
            .then((res) => {
              if (res.ok) {
                const names = res.installed.map((s) => s.name).join(', ');
                setNotice(`✓ Instalada (${res.installed.length}): ${truncateLine(names, 44)}`);
              } else {
                setNotice(`Error: ${res.error || 'No se pudo instalar la skill'}`);
              }
            })
            .finally(() => {
              setSkillInstalling(false);
            });
          return;
        }
        if (key.backspace || key.delete) {
          setSkillInstallInput((prev) => prev.slice(0, -1));
          return;
        }
        if (!key.ctrl && !key.meta && input) {
          setSkillInstallInput((prev) => prev + input);
        }
        return;
      }

      if (key.escape || input.toLowerCase() === 'b') {
        openMode('config');
        return;
      }
      if (input.toLowerCase() === 'q') {
        controller.stop();
        exit();
        return;
      }
      if (key.upArrow || input === 'k') {
        if (skillList.length > 0) {
          setSkillIndex((prev) => (prev + skillList.length - 1) % skillList.length);
        }
        return;
      }
      if (key.downArrow || input === 'j') {
        if (skillList.length > 0) {
          setSkillIndex((prev) => (prev + 1) % skillList.length);
        }
        return;
      }
      if (key.return || input === ' ') {
        const picked = skillList[safeIdx];
        if (picked) {
          const res = controller.skills.toggleSkillEnabled(picked.id);
          if (res.ok && res.skill) {
            setNotice(
              `${res.skill.name}: ${res.skill.enabled ? 'activada en <skills>' : 'desactivada'}`,
            );
          }
        }
        return;
      }
      if (input.toLowerCase() === 'i' || input.toLowerCase() === 'a') {
        setSkillInstallOpen(true);
        setSkillInstallInput('');
        setNotice('Pega ruta local, owner/repo, URL de GitHub o SKILL.md y pulsa Enter');
        return;
      }
      if (input.toLowerCase() === 't') {
        const nextScope = skillInstallScope === 'claudia' ? 'project' : 'claudia';
        setSkillInstallScope(nextScope);
        setNotice(
          nextScope === 'project'
            ? 'Destino de instalación: proyecto (.agents/skills)'
            : 'Destino de instalación: global (claudia)',
        );
        return;
      }
      if (input.toLowerCase() === 'p') {
        const nextSnap = controller.skills.toggleInjectInPrompt();
        setNotice(
          nextSnap.injectInPrompt
            ? 'Etiqueta <skills> ACTIVADA en el prompt de inicio de contexto'
            : 'Etiqueta <skills> DESACTIVADA en el prompt de inicio',
        );
        return;
      }
      if (input.toLowerCase() === 'd' || key.delete) {
        const picked = skillList[safeIdx];
        if (picked) {
          const res = controller.skills.remove(picked.id);
          setNotice(
            res.ok
              ? `Skill eliminada: ${picked.name}`
              : res.error || 'No se pudo eliminar',
          );
          setSkillIndex((prev) => Math.max(0, Math.min(prev, Math.max(0, skillList.length - 2))));
        }
        return;
      }
      if (input.toLowerCase() === 'r') {
        const snap = controller.skills.reload();
        setNotice(`Skills recargadas: ${snap.enabledCount}/${snap.skills.length} activas`);
        return;
      }
      if (input.toLowerCase() === 's') {
        const res = controller.sendRemotePrompt();
        setNotice(
          res.ok
            ? `Protocolo con <skills> (${snapshot.skills.enabledCount}) enviado a Claude`
            : res.error || 'Extensión no conectada',
        );
        return;
      }
      return;
    }

    // -----------------------------------------------------------------------
    // 2) PANEL INSTALAR EXTENSIÓN (/extencion)
    // -----------------------------------------------------------------------
    if (mode === 'install') {
      if (key.escape || input.toLowerCase() === 'b') {
        openMode('remote');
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

      if (key.escape || key.tab || input.toLowerCase() === 'b') {
        openMode('remote');
        return;
      }
      if (input.toLowerCase() === 'e') {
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

      if (key.leftArrow) {
        setMcpAutoIndex((prev) => (prev + MCP_AUTO_APPROVE_OPTIONS.length - 1) % MCP_AUTO_APPROVE_OPTIONS.length);
        return;
      }
      if (key.rightArrow) {
        setMcpAutoIndex((prev) => (prev + 1) % MCP_AUTO_APPROVE_OPTIONS.length);
        return;
      }
      if (key.return) {
        const picked = MCP_AUTO_APPROVE_OPTIONS[mcpAutoIndex];
        if (picked) {
          controller.setMcpAutoApproveMode(picked.mode);
          setNotice(
            picked.mode === 'none'
              ? 'MCP Auto Approve desactivado (none)'
              : picked.mode === 'always'
                ? 'MCP Auto Approve: Always (solo esta sesión; vuelve a none al reiniciar)'
                : `MCP Auto Approve activado por ${picked.label}`,
          );
        }
        return;
      }
      if (key.escape || input.toLowerCase() === 'b') {
        openMode('config');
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
          const curIdx = MCP_AUTO_APPROVE_OPTIONS.findIndex(
            (o) => o.mode === snapshot.acp.autoApproveMode,
          );
          setAcpAutoIndex(curIdx >= 0 ? curIdx : 0);
          setAcpAutoPickerOpen(true);
          setNotice('Elige Auto Approve para ACP con ←/→ + Enter (Esc cierra)');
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

      // 2d) Selector interactivo de Auto Approve para ACP (None / Always / 10 min / 30 min / 1h)
      if (acpAutoPickerOpen) {
        if (key.escape) {
          setAcpAutoPickerOpen(false);
          setNotice('Selector Auto Approve ACP cerrado');
          return;
        }
        if (key.leftArrow || key.upArrow || input === 'k') {
          setAcpAutoIndex(
            (prev) => (prev + MCP_AUTO_APPROVE_OPTIONS.length - 1) % MCP_AUTO_APPROVE_OPTIONS.length,
          );
          return;
        }
        if (key.rightArrow || key.downArrow || key.tab || input === 'j') {
          setAcpAutoIndex((prev) => (prev + 1) % MCP_AUTO_APPROVE_OPTIONS.length);
          return;
        }
        if (key.return) {
          const picked = MCP_AUTO_APPROVE_OPTIONS[acpAutoIndex];
          setAcpAutoPickerOpen(false);
          if (picked) {
            controller.acp.setAutoApproveMode(picked.mode);
            setNotice(
              picked.mode === 'none'
                ? 'ACP Auto Approve desactivado (none)'
                : picked.mode === 'always'
                  ? 'ACP Auto Approve: Always (solo esta sesión; vuelve a none al cerrar)'
                  : `ACP Auto Approve activado por ${picked.label}`,
            );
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
      if (key.leftArrow) {
        setMcpAutoIndex((prev) => (prev + MCP_AUTO_APPROVE_OPTIONS.length - 1) % MCP_AUTO_APPROVE_OPTIONS.length);
        return;
      }
      if (key.rightArrow) {
        setMcpAutoIndex((prev) => (prev + 1) % MCP_AUTO_APPROVE_OPTIONS.length);
        return;
      }
      if (key.return) {
        const picked = MCP_AUTO_APPROVE_OPTIONS[mcpAutoIndex];
        if (picked) {
          controller.setMcpAutoApproveMode(picked.mode);
          setNotice(
            picked.mode === 'none'
              ? 'MCP Auto Approve desactivado (none)'
              : picked.mode === 'always'
                ? 'MCP Auto Approve: Always (solo esta sesión; vuelve a none al reiniciar)'
                : `MCP Auto Approve activado por ${picked.label}`,
          );
        }
        return;
      }
      if (key.escape || input.toLowerCase() === 'b') {
        openMode('config');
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
          rejectActivePending();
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

      // Selector interactivo de CUENTAS/SESIONES guardadas por cookies (/change, /accounts)
      if (accountPickerOpen) {
        const accounts = snapshot.savedAccounts;
        const safeIdx = accounts.length > 0 ? Math.min(accountPickerIndex, accounts.length - 1) : 0;
        const picked = accounts[safeIdx] ?? null;

        const runAccountSwitch = (transferCurrentChat: boolean, autoSend: boolean) => {
          executeAccountSwitch(picked, transferCurrentChat, autoSend);
        };

        if (key.escape) {
          if (!accountSwitching) {
            setAccountPickerOpen(false);
            setNotice('Selector de cuentas cerrado');
          }
          return;
        }
        if (input.toLowerCase() === 'r') {
          controller.requestRemoteSync();
          setNotice('Recargando cuentas guardadas desde la extensión...');
          return;
        }
        if (input.toLowerCase() === 'a') {
          const nextAuto = !snapshot.autoRotateAccount;
          controller.setAutoRotateAccount(nextAuto);
          setNotice(
            nextAuto
              ? 'Auto-cambio de cuenta al agotar cuota ACTIVADO ✓'
              : 'Auto-cambio de cuenta al agotar cuota DESACTIVADO',
          );
          return;
        }
        if (key.upArrow || input === 'k') {
          if (accounts.length > 0) {
            setAccountPickerIndex((prev) => (prev + accounts.length - 1) % accounts.length);
          }
          return;
        }
        if (key.downArrow || input === 'j') {
          if (accounts.length > 0) {
            setAccountPickerIndex((prev) => (prev + 1) % accounts.length);
          }
          return;
        }
        if (input.toLowerCase() === 't') {
          runAccountSwitch(true, true);
          return;
        }
        if (input.toLowerCase() === 'p') {
          runAccountSwitch(true, false);
          return;
        }
        if (key.return && picked && !accountSwitching) {
          runAccountSwitch(false, true);
          return;
        }
        return;
      }

      // Panel interactivo de consumo estimado (/usage)
      if (usagePanelOpen) {
        if (key.escape) {
          setUsagePanelOpen(false);
          setNotice('Panel de consumo cerrado');
          return;
        }
        if (input.toLowerCase() === 'r') {
          controller.requestRemoteSync();
          setNotice('Recalculando consumo desde la pestaña de Claude...');
          return;
        }
        if (input.toLowerCase() === 'c') {
          controller.resetUsageCalibration();
          setNotice('Calibración adaptativa reiniciada (0 muestras reales).');
          return;
        }
        if (input.toLowerCase() === 'm') {
          setUsagePanelOpen(false);
          handleRemoteSubmit('/model');
          return;
        }
        if (input.toLowerCase() === 'e') {
          setUsagePanelOpen(false);
          handleRemoteSubmit('/esfuerzo');
          return;
        }
        if (input.toLowerCase() === 't') {
          setUsagePanelOpen(false);
          handleRemoteSubmit('/transfer');
          return;
        }
        return;
      }

      // Selector interactivo de SESIONES / VENTANAS y TRASLADO .md (/sessions y /transfer)
      if (sessionPickerMode) {
        const sessions = snapshot.claudeSessions;
        const safeIdx = sessions.length > 0 ? Math.min(sessionPickerIndex, sessions.length - 1) : 0;
        const picked = sessions[safeIdx] ?? null;

        const runTransferToPicked = (autoSend: boolean) => {
          if (!picked || sessionTransferring) return;
          if (picked.sessionKey === snapshot.activeSessionKey) {
            setNotice('Elige una ventana/navegador/pestaña diferente a la sesión activa');
            return;
          }
          setSessionTransferring(true);
          setNotice(
            `Recopilando chat en .md e inyectando en [${picked.browserLabel}] ${truncateLine(picked.convTitle, 26)}...`,
          );
          void controller
            .transferChatToSession(picked.sessionKey, { autoSend })
            .then((res) => {
              if (res.ok) {
                setSessionPickerMode(null);
                setHiddenMessageCount(0);
                setScrollOffset(0);
                if (res.autoSent) setAwaitingReplyBaseCount(0);
                setNotice(
                  `✓ Chat trasladado (${res.messageCount} turnos, ${res.markdownLength} chars) -> [${picked.browserLabel}]${res.autoSent ? ' y enviado' : ' (pegado sin enviar)'}`,
                );
              } else {
                setNotice(`Error al trasladar: ${res.error || 'fallo desconocido'}`);
              }
            })
            .finally(() => {
              setSessionTransferring(false);
            });
        };

        if (key.escape) {
          if (!sessionTransferring) {
            setSessionPickerMode(null);
            setNotice('Selector de sesiones cerrado');
          }
          return;
        }
        if (input.toLowerCase() === 'r') {
          controller.requestRemoteSync();
          setNotice('Actualizando ventanas y navegadores conectados...');
          return;
        }
        if (key.upArrow || input === 'k') {
          if (sessions.length > 0) {
            setSessionPickerIndex((prev) => (prev + sessions.length - 1) % sessions.length);
          }
          return;
        }
        if (key.downArrow || input === 'j') {
          if (sessions.length > 0) {
            setSessionPickerIndex((prev) => (prev + 1) % sessions.length);
          }
          return;
        }
        if (input.toLowerCase() === 't') {
          runTransferToPicked(true);
          return;
        }
        if (input.toLowerCase() === 'p') {
          runTransferToPicked(false);
          return;
        }
        if (key.return && picked && !sessionTransferring) {
          if (sessionPickerMode === 'transfer') {
            runTransferToPicked(true);
          } else {
            const res = controller.selectClaudeSession(picked.sessionKey);
            if (res.ok) {
              setSessionPickerMode(null);
              setHiddenMessageCount(0);
              setScrollOffset(0);
              setNotice(
                `✓ Sesión activa: [${picked.browserLabel}] ${truncateLine(picked.convTitle, 32)}`,
              );
            } else {
              setNotice(res.error || 'No se pudo cambiar de sesión');
            }
          }
          return;
        }
        return;
      }

      // Selector interactivo de MODELO de Claude Web (/model)
      if (modelPickerOpen) {
        const models = snapshot.claudeModels.models;

        if (key.escape) {
          setModelPickerOpen(false);
          setNotice('Selector de modelo cerrado');
          return;
        }
        if (input.toLowerCase() === 'r') {
          setNotice('Actualizando modelos desde claude.ai...');
          void controller.listClaudeModels('models').then((res) => {
            if (!res.ok) {
              setNotice(res.error || 'No se pudieron actualizar los modelos');
              return;
            }
            const nextM = res.models ?? [];
            const activeM = nextM.findIndex((m) => m.selected);
            setModelPickerIndex(activeM >= 0 ? activeM : 0);
            setNotice(`Modelo actual: ${res.currentModel || 'desconocido'}`);
          });
          return;
        }
        if (key.upArrow || input === 'k') {
          if (models.length > 0) {
            setModelPickerIndex((prev) => (prev + models.length - 1) % models.length);
          }
          return;
        }
        if (key.downArrow || input === 'j') {
          if (models.length > 0) {
            setModelPickerIndex((prev) => (prev + 1) % models.length);
          }
          return;
        }
        if (key.return && !snapshot.claudeModels.loading) {
          if (models.length > 0) {
            const mdl = models[Math.min(modelPickerIndex, models.length - 1)];
            if (mdl) {
              setNotice(`Seleccionando modelo "${mdl.name}" en claude.ai...`);
              void controller
                .selectClaudeModel({ modelId: mdl.id, modelName: mdl.name })
                .then((res) => {
                  if (res.ok) {
                    setModelPickerOpen(false);
                    setNotice(`✓ Modelo cambiado a: ${res.currentModel || mdl.name}`);
                  } else {
                    setNotice(`Error: ${res.error || 'No se pudo cambiar el modelo'}`);
                  }
                });
            }
          }
          return;
        }
        return;
      }

      // Selector interactivo independiente de ESFUERZO de Claude Web (/esfuerzo)
      if (effortPickerOpen) {
        const efforts = snapshot.claudeModels.efforts;

        if (key.escape) {
          setEffortPickerOpen(false);
          setNotice('Selector de esfuerzo cerrado');
          return;
        }
        if (input.toLowerCase() === 'r') {
          setNotice('Actualizando niveles de esfuerzo desde claude.ai...');
          void controller.listClaudeModels('efforts').then((res) => {
            if (!res.ok) {
              setNotice(res.error || 'No se pudieron actualizar los niveles de esfuerzo');
              return;
            }
            const nextE = res.efforts ?? [];
            const activeE = nextE.findIndex((e) => e.selected);
            setEffortPickerIndex(activeE >= 0 ? activeE : 0);
            setNotice(
              nextE.length > 0
                ? `Esfuerzo actual: ${res.currentEffort || 'desconocido'}`
                : 'El modelo actual no mostró opciones de esfuerzo',
            );
          });
          return;
        }
        if (key.upArrow || key.leftArrow || input === 'k') {
          if (efforts.length > 0) {
            setEffortPickerIndex((prev) => (prev + efforts.length - 1) % efforts.length);
          }
          return;
        }
        if (key.downArrow || key.rightArrow || input === 'j') {
          if (efforts.length > 0) {
            setEffortPickerIndex((prev) => (prev + 1) % efforts.length);
          }
          return;
        }
        if (key.return && !snapshot.claudeModels.loading) {
          if (efforts.length > 0) {
            const eff = efforts[Math.min(effortPickerIndex, efforts.length - 1)];
            if (eff) {
              setNotice(`Aplicando esfuerzo "${eff.name}" en claude.ai...`);
              void controller.selectClaudeModel({ effort: eff.id }).then((res) => {
                if (res.ok) {
                  setEffortPickerOpen(false);
                  setNotice(`✓ Esfuerzo aplicado: ${res.currentModel || eff.name}`);
                } else {
                  setNotice(`Error: ${res.error || 'No se pudo cambiar el esfuerzo'}`);
                }
              });
            }
          }
          return;
        }
        return;
      }

      if (key.escape) {
        if (helpOpen) {
          setHelpOpen(false);
          setNotice('Ayuda cerrada');
        } else if (inputValue.length > 0) {
          setInputValue('');
          setCursorPos(0);
          setHistoryCursor(-1);
          setNotice('Entrada limpiada · Esc otra vez para salir');
        } else if (clampedScrollOffset > 0) {
          setScrollOffset(0);
          setNotice('Final del chat · Esc otra vez para salir');
        } else {
          controller.stop();
          exit();
        }
        return;
      }

      // Navegación del menú de comandos sugeridos cuando se escribe "/"
      if (isSlashMenuOpen && filteredSlashCommands.length > 0) {
        if (key.upArrow) {
          setSlashIndex(
            (prev) => (prev + filteredSlashCommands.length - 1) % filteredSlashCommands.length,
          );
          return;
        }
        if (key.downArrow) {
          setSlashIndex((prev) => (prev + 1) % filteredSlashCommands.length);
          return;
        }
        if (key.tab) {
          const picked = filteredSlashCommands[slashIndex] ?? filteredSlashCommands[0];
          if (picked) {
            setInputValue(picked.command);
            setCursorPos(picked.command.length);
          }
          return;
        }
        if (key.return) {
          const picked = filteredSlashCommands[slashIndex] ?? filteredSlashCommands[0];
          handleRemoteSubmit(picked ? picked.command : inputValue);
          return;
        }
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
  // RENDER: 1) MENÚ DE CONFIGURACIÓN (/config — Compacto estilo OpenCode)
  // =========================================================================
  if (mode === 'config') {
    const acpConnectedNow =
      snapshot.acp.status !== 'disconnected' && snapshot.acp.status !== 'error';
    const mcpAutoBadge =
      snapshot.mcpAutoApproveMode === 'none'
        ? ''
        : snapshot.mcpAutoApproveMode === 'always'
          ? ' · auto:Always'
          : ` · auto:${formatRemainingTime(snapshot.mcpAutoApproveExpiresAt, clockNow)}`;
    const acpAutoBadge =
      snapshot.acp.autoApproveMode === 'none'
        ? ''
        : snapshot.acp.autoApproveMode === 'always'
          ? ' · auto:Always'
          : ` · auto:${formatRemainingTime(snapshot.acp.autoApproveExpiresAt, clockNow)}`;

    const cliAutoLabel =
      snapshot.cliAutoApproveMode === 'none'
        ? 'None (confirmar)'
        : snapshot.cliAutoApproveMode === 'always'
          ? 'Always (sesión)'
          : `${snapshot.cliAutoApproveMode} (${formatRemainingTime(snapshot.cliAutoApproveExpiresAt, clockNow)})`;

    return (
      <Box flexDirection="column" paddingX={2} paddingY={0}>
        {/* Cabecera compacta de 1 línea */}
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
            <Text color={THEME.accent}>◆</Text> Configuración{' '}
            <Text color={THEME.muted} bold={false}>
              · {APP_NAME} v{APP_VERSION}
            </Text>
          </Text>
          <Box gap={2} flexShrink={0}>
            <Text color={THEME.ok}>● :{snapshot.port}</Text>
            <Text color={snapshot.mcpEnabled ? THEME.ok : THEME.muted}>
              {snapshot.mcpEnabled ? '● MCP' : '○ MCP'}
            </Text>
            <Text color={acpConnectedNow ? THEME.tag : THEME.muted}>
              {acpConnectedNow ? `● ACP:${truncateLine(snapshot.acp.agentName || snapshot.acp.preset, 10)}` : '○ ACP'}
            </Text>
            <Text color={snapshot.autoApprove ? THEME.ok : THEME.warn} bold>
              {snapshot.cliAutoApproveMode === 'none'
                ? 'CONFIRMAR'
                : snapshot.cliAutoApproveMode === 'always'
                  ? 'AUTO'
                  : `AUTO:${formatRemainingTime(snapshot.cliAutoApproveExpiresAt, clockNow)}`}
            </Text>
          </Box>
        </Box>

        {/* Selector inline de Auto Approve CLI (Claude) o lista compacta */}
        {cliAutoPickerOpen ? (
          <Box
            marginTop={1}
            borderStyle="bold"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.ok}
            paddingLeft={2}
            flexDirection="column"
          >
            <Box justifyContent="space-between">
              <Text color={THEME.ok} bold>
                Auto Approve CLI (Claude) · solo sesión actual
              </Text>
              <Text color={THEME.muted}>←/→ elegir · enter aplicar · esc cerrar</Text>
            </Box>
            <Box gap={1}>
              {MCP_AUTO_APPROVE_OPTIONS.map((opt, idx) => {
                const focused = idx === cliAutoIndex;
                const active = snapshot.cliAutoApproveMode === opt.mode;
                const bg = opt.mode === 'none' ? THEME.border : THEME.ok;
                return focused ? (
                  <Text key={opt.mode}>
                    <Text color={THEME.accent} bold>❯</Text>
                    <Text backgroundColor={bg} color={opt.mode === 'none' ? THEME.text : '#1a1b26'} bold>
                      {` ${active ? '✓ ' : ''}${opt.label} `}
                    </Text>
                  </Text>
                ) : (
                  <Text key={opt.mode} color={active ? THEME.ok : THEME.muted} bold={active}>
                    {` ${active ? '✓ ' : ''}${opt.label} `}
                  </Text>
                );
              })}
            </Box>
            <Text color={THEME.muted}>
              Aplica a comandos de Claude (CLI y extensión). Always vuelve a None al cerrar; los tiempos expiran solos.
            </Text>
          </Box>
        ) : (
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
            {CONFIG_OPTIONS.map((opt, idx) => {
              const selected = idx === configIndex;
              const dynamicTag =
                opt.action === 'mcp'
                  ? `${snapshot.mcpEnabled ? '● activo' : '○ pausado'}${mcpAutoBadge}`
                  : opt.action === 'agent'
                    ? `${
                        acpConnectedNow
                          ? `● ${snapshot.acp.agentName || snapshot.acp.preset}`
                          : `○ ${snapshot.acp.availablePresets.join('/') || 'off'}`
                      }${acpAutoBadge}`
                    : opt.action === 'skills'
                      ? snapshot.skills.injectInPrompt
                        ? `● ${snapshot.skills.enabledCount}/${snapshot.skills.skills.length} <skills>`
                        : `○ off (${snapshot.skills.skills.length})`
                      : opt.action === 'claude_model'
                        ? snapshot.claudeModels.currentModelName ||
                          snapshot.remoteState?.currentModel ||
                          'consultar'
                        : opt.action === 'claude_effort'
                          ? snapshot.remoteState?.currentEffort ||
                            snapshot.claudeModels.currentEffort ||
                            'consultar'
                          : opt.action === 'claude_sessions'
                            ? `● ${snapshot.claudeSessions.length} ses`
                            : opt.action === 'toggle_auto'
                              ? cliAutoLabel
                              : opt.tag;

              return (
                <Box key={opt.key} justifyContent="space-between">
                  <Text wrap="truncate-end">
                    <Text color={selected ? THEME.accent : THEME.muted} bold={selected}>
                      {selected ? '❯ ' : '  '}
                      {opt.key}
                    </Text>
                    <Text color={selected ? THEME.text : THEME.muted} bold={selected}>
                      {'  '}
                      {opt.title}
                    </Text>
                  </Text>
                  <Text color={selected ? THEME.accent : THEME.muted} wrap="truncate-end">
                    {' '}
                    {dynamicTag}
                  </Text>
                </Box>
              );
            })}
          </Box>
        )}

        {/* Descripción breve de la opción enfocada */}
        <Box marginTop={1} paddingLeft={1}>
          <Text color={THEME.muted} wrap="truncate-end">
            {CONFIG_OPTIONS[configIndex]?.subtitle || ''}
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
            <Text color={THEME.warn} bold wrap="truncate-end">
              ⚠ Pendiente: $ {truncateLine(activeCliPending?.command || activeExtConfirm?.command || '', contentWidth - 20)}
            </Text>
            <Text color={THEME.muted}>
              <Text color={THEME.ok} bold>y</Text> aprobar   <Text color={THEME.err} bold>n</Text> rechazar
            </Text>
          </Box>
        ) : null}

        <Box
          marginTop={1}
          borderStyle="single"
          borderTop
          borderLeft={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.border}
          justifyContent="space-between"
        >
          <Text color={THEME.muted} wrap="truncate-end">{shortCwd}</Text>
          <Text color={THEME.muted} wrap="truncate-end">
            <Text color={THEME.text}>↑↓</Text> mover  <Text color={THEME.text}>enter</Text> abrir  <Text color={THEME.text}>1-9</Text> ir  <Text color={THEME.text}>esc</Text> chat  <Text color={THEME.text}>q</Text> salir
          </Text>
        </Box>
      </Box>
    );
  }

  // =========================================================================
  // RENDER: 1.5) PANEL DE SKILLS (/skills)
  // =========================================================================
  if (mode === 'skills') {
    const skillList = snapshot.skills.skills;
    const safeIdx =
      skillList.length > 0 ? Math.min(skillIndex, skillList.length - 1) : 0;
    const maxVisibleSkills = Math.max(4, Math.min(10, termSize.rows - 14));
    const startIdx = Math.max(
      0,
      Math.min(
        safeIdx - Math.floor(maxVisibleSkills / 2),
        Math.max(0, skillList.length - maxVisibleSkills),
      ),
    );
    const visibleSkills = skillList.slice(startIdx, startIdx + maxVisibleSkills);
    const selectedSkill = skillList[safeIdx] ?? null;

    return (
      <Box flexDirection="column" paddingX={2} paddingY={0}>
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
            <Text color={THEME.accent}>◆</Text> Skills{' '}
            <Text color={THEME.muted} bold={false}>
              · etiqueta &lt;skills&gt; en el prompt inicial
            </Text>
          </Text>
          <Box gap={2} flexShrink={0}>
            <Text color={snapshot.skills.injectInPrompt ? THEME.ok : THEME.warn} bold>
              {snapshot.skills.injectInPrompt
                ? `● <skills> ON (${snapshot.skills.enabledCount}/${skillList.length})`
                : '○ <skills> OFF'}
            </Text>
            <Text color={THEME.tag}>
              destino:{skillInstallScope === 'project' ? 'proyecto' : 'global'}
            </Text>
          </Box>
        </Box>

        {skillInstallOpen ? (
          <Box
            marginTop={1}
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
              Instalar skill ({skillInstallScope === 'project' ? '.agents/skills del proyecto' : 'global claudia'})
            </Text>
            <Text color={THEME.muted} wrap="truncate-end">
              Acepta: ruta local, owner/repo, owner/repo@skill, URL GitHub, skills.sh o SKILL.md raw
            </Text>
            <Box marginTop={0}>
              <Text color={THEME.accent} bold>&gt; </Text>
              <Text color={THEME.text}>{skillInstallInput}</Text>
              <Text inverse> </Text>
            </Box>
            <Text color={THEME.muted}>
              <Text color={THEME.text}>enter</Text> instalar   <Text color={THEME.text}>esc</Text> cancelar
            </Text>
          </Box>
        ) : (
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
            {skillList.length === 0 ? (
              <Box flexDirection="column">
                <Text color={THEME.muted}>
                  No hay skills instaladas todavía. Pulsa <Text color={THEME.text} bold>i</Text> para instalar una o usa <Text color={THEME.accent}>/skills install &lt;ruta|owner/repo|url&gt;</Text>.
                </Text>
                <Text color={THEME.muted} wrap="truncate-end">
                  Carpeta global: {shortenPath(snapshot.skills.skillsDir, contentWidth - 20)}
                </Text>
              </Box>
            ) : (
              visibleSkills.map((sk, offset) => {
                const absIdx = startIdx + offset;
                const focused = absIdx === safeIdx;
                const scopeBadge =
                  sk.scope === 'project' ? 'proyecto' : sk.scope === 'claudia' ? 'claudia' : 'global';
                return (
                  <Box key={sk.id} justifyContent="space-between">
                    <Text wrap="truncate-end">
                      <Text color={focused ? THEME.accent : THEME.muted} bold={focused}>
                        {focused ? '❯ ' : '  '}
                      </Text>
                      <Text color={sk.enabled ? THEME.ok : THEME.muted} bold={sk.enabled}>
                        {sk.enabled ? '[x] ' : '[ ] '}
                      </Text>
                      <Text color={focused ? THEME.text : sk.enabled ? THEME.text : THEME.muted} bold={focused}>
                        {sk.name}
                      </Text>
                      <Text color={THEME.muted}>
                        {'  '}
                        {truncateLine(sk.description, Math.max(20, contentWidth - sk.name.length - 26))}
                      </Text>
                    </Text>
                    <Text color={sk.scope === 'project' ? THEME.ai : THEME.muted}>
                      {' '}[{scopeBadge}]
                    </Text>
                  </Box>
                );
              })
            )}
          </Box>
        )}

        {selectedSkill && !skillInstallOpen ? (
          <Box marginTop={1} paddingLeft={1} flexDirection="column">
            <Text color={THEME.muted} wrap="truncate-end">
              Ruta: <Text color={THEME.text}>{shortenPath(selectedSkill.filePath, contentWidth - 10)}</Text>
            </Text>
            <Text color={THEME.muted} wrap="truncate-end">
              {selectedSkill.description}
            </Text>
          </Box>
        ) : null}

        <Box marginTop={1} paddingLeft={1}>
          <Text color={skillInstalling ? THEME.warn : THEME.muted} wrap="truncate-end">
            {skillInstalling ? `${SPINNER_FRAMES[animTick % SPINNER_FRAMES.length]} ${notice}` : notice}
          </Text>
        </Box>

        <Box
          marginTop={1}
          borderStyle="single"
          borderTop
          borderLeft={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.border}
          justifyContent="space-between"
        >
          <Text color={THEME.muted} wrap="truncate-end">
            <Text color={THEME.text}>enter</Text> on/off  <Text color={THEME.text}>i</Text> instalar  <Text color={THEME.text}>t</Text> destino  <Text color={THEME.text}>p</Text> &lt;skills&gt;  <Text color={THEME.text}>d</Text> borrar  <Text color={THEME.text}>s</Text> enviar /prompt
          </Text>
          <Text color={THEME.muted}>
            <Text color={THEME.text}>r</Text> recargar  <Text color={THEME.text}>esc</Text> volver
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
            <Text color={THEME.text}>c</Text> copiar ruta  <Text color={THEME.text}>u</Text> url  <Text color={THEME.text}>o</Text> abrir  <Text color={THEME.text}>r</Text> re-extraer  <Text color={THEME.text}>esc</Text> chat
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
            <Text color={THEME.text}>a</Text> modo  <Text color={THEME.text}>c</Text> token  <Text color={THEME.text}>l</Text> limpiar  <Text color={THEME.text}>esc/tab</Text> volver al chat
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
            <Text color={THEME.text} bold>claudia mcp</Text>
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

        {/* Auto Approve MCP (solo sesión actual o temporizado: None / Always / 10 min / 30 min / 1h) */}
        <Box
          marginTop={1}
          borderStyle="bold"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={snapshot.mcpAutoApproveMode === 'none' ? THEME.border : THEME.ok}
          paddingLeft={2}
          flexDirection="column"
        >
          <Box justifyContent="space-between">
            <Text color={THEME.text} bold>
              Auto Approve (MCP){' '}
              <Text color={snapshot.mcpAutoApproveMode === 'none' ? THEME.muted : THEME.ok} bold={false}>
                {snapshot.mcpAutoApproveMode === 'none'
                  ? '· desactivado'
                  : snapshot.mcpAutoApproveMode === 'always'
                    ? '· Always (vuelve a none al cerrar)'
                    : `· activo (${formatRemainingTime(snapshot.mcpAutoApproveExpiresAt, clockNow)} restantes)`}
              </Text>
            </Text>
            <Text color={THEME.muted}>←/→ elegir · enter aplicar</Text>
          </Box>
          <Box gap={1}>
            {MCP_AUTO_APPROVE_OPTIONS.map((opt, idx) => {
              const focused = idx === mcpAutoIndex;
              const active = snapshot.mcpAutoApproveMode === opt.mode;
              const bg = opt.mode === 'none' ? THEME.border : THEME.ok;
              return focused ? (
                <Text key={opt.mode}>
                  <Text color={THEME.accent} bold>❯</Text>
                  <Text backgroundColor={bg} color={opt.mode === 'none' ? THEME.text : '#1a1b26'} bold>
                    {` ${active ? '✓ ' : ''}${opt.label} `}
                  </Text>
                </Text>
              ) : (
                <Text key={opt.mode} color={active ? THEME.ok : THEME.muted} bold={active}>
                  {` ${active ? '✓ ' : ''}${opt.label} `}
                </Text>
              );
            })}
          </Box>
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
                {'  { "mcpServers": { "claudtomachine": { "command": "claudia", "args": ["mcp"] } } }'}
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
            <Text color={THEME.text}>m</Text> on/off  <Text color={THEME.text}>k</Text> auth  <Text color={THEME.text}>c</Text> stdio  <Text color={THEME.text}>h</Text> http  <Text color={THEME.text}>v</Text> vista  <Text color={THEME.text}>a</Text> modo  <Text color={THEME.text}>esc</Text> config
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
            <Text color={acp.autoApproveMode === 'none' ? THEME.warn : THEME.ok} bold>
              {acp.autoApproveMode === 'none'
                ? 'AUTO:NONE'
                : acp.autoApproveMode === 'always'
                  ? 'AUTO:ALWAYS'
                  : `AUTO:${formatRemainingTime(acp.autoApproveExpiresAt, clockNow)}`}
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
        ) : acpAutoPickerOpen ? (
          <Box
            marginTop={1}
            borderStyle="bold"
            borderLeft
            borderTop={false}
            borderRight={false}
            borderBottom={false}
            borderColor={THEME.ok}
            paddingLeft={2}
            flexDirection="column"
          >
            <Box justifyContent="space-between">
              <Text color={THEME.ok} bold>
                Auto Approve (ACP) · solo sesión actual
              </Text>
              <Text color={THEME.muted}>←/→ elegir · enter aplicar · esc cerrar</Text>
            </Box>
            <Box gap={1}>
              {MCP_AUTO_APPROVE_OPTIONS.map((opt, idx) => {
                const focused = idx === acpAutoIndex;
                const active = acp.autoApproveMode === opt.mode;
                const bg = opt.mode === 'none' ? THEME.border : THEME.ok;
                return focused ? (
                  <Text key={opt.mode}>
                    <Text color={THEME.accent} bold>❯</Text>
                    <Text backgroundColor={bg} color={opt.mode === 'none' ? THEME.text : '#1a1b26'} bold>
                      {` ${active ? '✓ ' : ''}${opt.label} `}
                    </Text>
                  </Text>
                ) : (
                  <Text key={opt.mode} color={active ? THEME.ok : THEME.muted} bold={active}>
                    {` ${active ? '✓ ' : ''}${opt.label} `}
                  </Text>
                );
              })}
            </Box>
            <Text color={THEME.muted}>
              Always se restablece a None al cerrar la CLI; 10 min / 30 min / 1h expiran automáticamente.
            </Text>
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
                  label: `⚡ Auto Approve ACP: ${
                    acp.autoApproveMode === 'none'
                      ? 'None'
                      : acp.autoApproveMode === 'always'
                        ? 'Always (sesión)'
                        : `${acp.autoApproveMode} (${formatRemainingTime(acp.autoApproveExpiresAt, clockNow)})`
                  }`,
                  detail: acp.autoApproveMode === 'none'
                    ? 'pide confirmación (enter para elegir)'
                    : 'auto-acepta permisos de la IA delegada',
                  color: acp.autoApproveMode === 'none' ? THEME.warn : THEME.ok,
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
            <Text color={THEME.text}>↑↓</Text> navegar  <Text color={THEME.text}>enter</Text> ejecutar  <Text color={THEME.text}>esc</Text> config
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
          <Text
            color={
              activeRateLimit
                ? THEME.err
                : claudeReady
                  ? THEME.ok
                  : claudeTabOpen
                    ? THEME.warn
                    : THEME.err
            }
            bold={Boolean(activeRateLimit)}
          >
            {activeRateLimit
              ? `⚠ Cuota${activeRateLimit.resetTime ? ` ${activeRateLimit.resetTime}` : ''}`
              : claudeReady
                ? `● ${truncateLine(snapshot.remoteState?.currentModel || snapshot.claudeModels.currentModel || 'Claude', 20)}`
                : claudeTabOpen
                  ? '◐ Sin input'
                  : '○ Sin Claude'}
          </Text>
          {snapshot.claudeSessions.length > 1 ? (
            <Text color={THEME.ai}>
              [{truncateLine(
                snapshot.claudeSessions.find((s) => s.sessionKey === snapshot.activeSessionKey)
                  ?.browserLabel || 'Ses',
                10,
              )}
              ·{snapshot.claudeSessions.length}]
            </Text>
          ) : null}
          <Text color={snapshot.mcpEnabled ? THEME.ok : THEME.muted}>
            {snapshot.mcpEnabled ? '● MCP' : '○ MCP'}
          </Text>
          <Text
            color={
              snapshot.acp.status === 'running'
                ? THEME.tag
                : snapshot.acp.status === 'idle'
                  ? THEME.ok
                  : THEME.muted
            }
          >
            {snapshot.acp.status !== 'disconnected' && snapshot.acp.status !== 'error'
              ? `● ACP:${truncateLine(snapshot.acp.agentName || snapshot.acp.preset, 10)}`
              : '○ ACP'}
          </Text>
          {snapshot.skills.enabledCount > 0 ? (
            <Text color={snapshot.skills.injectInPrompt ? THEME.ai : THEME.muted}>
              {snapshot.skills.injectInPrompt
                ? `● SK:${snapshot.skills.enabledCount}`
                : `○ SK:${snapshot.skills.enabledCount}`}
            </Text>
          ) : null}
          <Text color={snapshot.autoApprove ? THEME.ok : THEME.warn} bold>
            {snapshot.cliAutoApproveMode === 'none'
              ? 'CONFIRMAR'
              : snapshot.cliAutoApproveMode === 'always'
                ? 'AUTO'
                : `AUTO:${formatRemainingTime(snapshot.cliAutoApproveExpiresAt, clockNow)}`}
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
                    ? 'Escribe abajo para chatear (en chat nuevo se envía el protocolo CTM+ACP solo). Escribe / para comandos.'
                    : 'Abre https://claude.ai en Chrome (MCP y el servidor local ya están activos; escribe / para /config o /extencion).'}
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
      ) : activeRateLimit ? (
        <Box
          marginTop={1}
          borderStyle="bold"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.err}
          paddingLeft={2}
          flexDirection="column"
        >
          <Text color={THEME.err} bold wrap="truncate-end">
            ⚠ Cuota de Claude agotada{activeRateLimit.resetTime ? ` · vuelve a las ${activeRateLimit.resetTime}` : ''}{' '}
            <Text color={THEME.muted} bold={false}>
              ({truncateLine(activeRateLimit.message, Math.max(24, contentWidth - 46))})
            </Text>
          </Text>
          <Text color={THEME.muted} wrap="truncate-end">
            {snapshot.autoRotateEvent?.status === 'starting' ? (
              <Text color={THEME.warn} bold>
                {SPINNER_FRAMES[animTick % SPINNER_FRAMES.length]} {snapshot.autoRotateEvent.message}
              </Text>
            ) : fallbackSavedAccount ? (
              <>
                Otra cuenta lista: <Text color={THEME.ok} bold>{fallbackSavedAccount.label}</Text>{' '}
                {snapshot.autoRotateAccount ? '(auto-cambio activo) · ' : '· '}
                <Text color={THEME.accent} bold>/change</Text> + <Text color={THEME.text} bold>t</Text> para cambiar y trasladar (.md)
              </>
            ) : fallbackAvailableSession ? (
              <>
                Otra cuenta lista: <Text color={THEME.ok} bold>[{fallbackAvailableSession.browserLabel}]</Text>{' '}
                — escribe <Text color={THEME.accent} bold>/transfer</Text> para trasladar este chat (.md) ahora
              </>
            ) : (
              <>
                Registra otra cuenta en el popup de la extensión (<Text color={THEME.text}>+ Registrar sesión</Text>) o usa{' '}
                <Text color={THEME.accent} bold>/transfer</Text>
              </>
            )}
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

      {/* Menú sugerido de comandos (aparece SOLO al escribir "/") */}
      {isSlashMenuOpen && filteredSlashCommands.length > 0 ? (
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
              Comandos sugeridos
            </Text>
            <Text color={THEME.muted}>↑/↓ elegir · tab completar · enter ejecutar · esc cerrar</Text>
          </Box>
          {(() => {
            const total = filteredSlashCommands.length;
            const start = Math.max(
              0,
              Math.min(slashIndex - Math.floor(visibleSlashCount / 2), total - visibleSlashCount),
            );
            const slice = filteredSlashCommands.slice(start, start + visibleSlashCount);
            return slice.map((item, localIdx) => {
              const absIdx = start + localIdx;
              const focused = absIdx === slashIndex;
              return (
                <Text key={item.command} wrap="truncate-end">
                  <Text color={focused ? THEME.accent : THEME.muted} bold={focused}>
                    {focused ? '❯ ' : '  '}
                  </Text>
                  <Text color={focused ? THEME.text : THEME.ai} bold={focused}>
                    {item.command.padEnd(13, ' ')}
                  </Text>
                  <Text color={THEME.muted}>
                    {truncateLine(item.description, Math.max(20, contentWidth - 20))}
                  </Text>
                </Text>
              );
            });
          })()}
        </Box>
      ) : modelPickerOpen ? (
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
            <Text color={THEME.ai} bold wrap="truncate-end">
              ◆ Modelo de Claude Web{' '}
              <Text color={THEME.muted} bold={false}>
                · actual: {snapshot.claudeModels.currentModel || snapshot.remoteState?.currentModel || '—'}
              </Text>
            </Text>
            <Text color={THEME.muted}>
              {snapshot.claudeModels.lockedCount > 0
                ? `+${snapshot.claudeModels.lockedCount} Pro/Max · `
                : ''}
              r recargar · esc cerrar
            </Text>
          </Box>

          {snapshot.claudeModels.loading ? (
            <Box flexDirection="column">
              <Text color={THEME.warn}>
                {SPINNER_FRAMES[animTick % SPINNER_FRAMES.length]} Consultando modelos en claude.ai...
              </Text>
              <Text color={THEME.muted}>Leyendo selector principal y Más modelos...</Text>
            </Box>
          ) : snapshot.claudeModels.error ? (
            <Box flexDirection="column">
              <Text color={THEME.err} wrap="truncate-end">
                {snapshot.claudeModels.error}
              </Text>
              <Text color={THEME.muted}>Pulsa r para reintentar o Esc para cerrar.</Text>
            </Box>
          ) : (
            <Box flexDirection="column">
              {snapshot.claudeModels.models.length === 0 ? (
                <Text color={THEME.muted}>No se detectaron modelos seleccionables en claude.ai.</Text>
              ) : (
                (() => {
                  const list = snapshot.claudeModels.models;
                  const safeM = Math.min(modelPickerIndex, list.length - 1);
                  const start = Math.max(
                    0,
                    Math.min(
                      safeM - Math.floor(visibleModelCount / 2),
                      Math.max(0, list.length - visibleModelCount),
                    ),
                  );
                  return list.slice(start, start + visibleModelCount).map((m, offset) => {
                    const absIdx = start + offset;
                    const focused = absIdx === safeM;
                    return (
                      <Box key={m.id} justifyContent="space-between">
                        <Text wrap="truncate-end">
                          <Text color={focused ? THEME.accent : THEME.muted} bold={focused}>
                            {focused ? '❯ ' : '  '}
                          </Text>
                          <Text color={m.selected ? THEME.ok : THEME.muted}>
                            {m.selected ? '● ' : '○ '}
                          </Text>
                          <Text color={focused || m.selected ? THEME.text : THEME.muted} bold={focused || m.selected}>
                            {m.name}
                          </Text>
                          {m.description ? (
                            <Text color={THEME.muted}>
                              {'  '}
                              {truncateLine(m.description, Math.max(16, contentWidth - m.name.length - 26))}
                            </Text>
                          ) : null}
                        </Text>
                        <Text color={THEME.muted}>
                          {m.inSubmenu ? ' [Más modelos]' : ''}
                        </Text>
                      </Box>
                    );
                  });
                })()
              )}

              <Text color={THEME.muted} wrap="truncate-end">
                <Text color={THEME.text}>↑/↓</Text> elegir modelo  ·  <Text color={THEME.text}>enter</Text> aplicar  ·  <Text color={THEME.text}>/esfuerzo</Text> cambiar esfuerzo  ·  <Text color={THEME.text}>esc</Text> cerrar
              </Text>
            </Box>
          )}
        </Box>
      ) : effortPickerOpen ? (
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
              ◆ Esfuerzo de Claude Web{' '}
              <Text color={THEME.muted} bold={false}>
                · actual: {snapshot.claudeModels.currentEffort || snapshot.remoteState?.currentEffort || '—'}
              </Text>
            </Text>
            <Text color={THEME.muted}>r recargar · esc cerrar</Text>
          </Box>

          {snapshot.claudeModels.loading ? (
            <Box flexDirection="column">
              <Text color={THEME.warn}>
                {SPINNER_FRAMES[animTick % SPINNER_FRAMES.length]} Consultando submenú Esfuerzo en claude.ai...
              </Text>
              <Text color={THEME.muted}>Leyendo niveles disponibles (Bajo, Medio, Alto, Extra, Máx)...</Text>
            </Box>
          ) : snapshot.claudeModels.error ? (
            <Box flexDirection="column">
              <Text color={THEME.err} wrap="truncate-end">
                {snapshot.claudeModels.error}
              </Text>
              <Text color={THEME.muted}>Pulsa r para reintentar o Esc para cerrar.</Text>
            </Box>
          ) : (
            <Box flexDirection="column">
              {snapshot.claudeModels.efforts.length === 0 ? (
                <Text color={THEME.muted}>
                  El modelo actual no mostró niveles de esfuerzo en claude.ai (pulsa r para reintentar).
                </Text>
              ) : (
                snapshot.claudeModels.efforts.slice(0, visibleEffortCount).map((eff, idx) => {
                  const focused = idx === Math.min(effortPickerIndex, snapshot.claudeModels.efforts.length - 1);
                  const isWarn = Boolean(eff.badge && /4×|4x|más|more/i.test(eff.badge));
                  return (
                    <Box key={eff.id} justifyContent="space-between">
                      <Text wrap="truncate-end">
                        <Text color={focused ? THEME.accent : THEME.muted} bold={focused}>
                          {focused ? '❯ ' : '  '}
                        </Text>
                        <Text color={eff.selected ? THEME.ok : THEME.muted}>
                          {eff.selected ? '● ' : '○ '}
                        </Text>
                        <Text color={focused || eff.selected ? THEME.text : THEME.muted} bold={focused || eff.selected}>
                          {eff.name}
                        </Text>
                        <Text color={THEME.muted}>  ({eff.id})</Text>
                      </Text>
                      {eff.badge ? (
                        <Text color={isWarn ? THEME.warn : THEME.muted}>
                          {isWarn ? `⚠ ${eff.badge}` : eff.badge}
                        </Text>
                      ) : null}
                    </Box>
                  );
                })
              )}

              <Text color={THEME.muted} wrap="truncate-end">
                <Text color={THEME.text}>↑/↓</Text> elegir esfuerzo  ·  <Text color={THEME.text}>enter</Text> aplicar  ·  <Text color={THEME.text}>r</Text> recargar  ·  <Text color={THEME.text}>esc</Text> cerrar
              </Text>
            </Box>
          )}
        </Box>
      ) : sessionPickerMode ? (
        <Box
          marginTop={1}
          borderStyle="bold"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={sessionPickerMode === 'transfer' ? THEME.warn : THEME.accent}
          paddingLeft={2}
          flexDirection="column"
        >
          <Box justifyContent="space-between">
            <Text color={sessionPickerMode === 'transfer' ? THEME.warn : THEME.accent} bold wrap="truncate-end">
              {sessionPickerMode === 'transfer'
                ? '◆ Trasladar chat (.md) → elige ventana/navegador destino'
                : `◆ Sesiones de Claude Web · ${snapshot.claudeSessions.length} conectada(s)`}
            </Text>
            <Text color={THEME.muted}>r recargar · esc cerrar</Text>
          </Box>

          {sessionTransferring ? (
            <Box flexDirection="column">
              <Text color={THEME.warn}>
                {SPINNER_FRAMES[animTick % SPINNER_FRAMES.length]} Recopilando conversación en Markdown e inyectando en el destino...
              </Text>
              <Text color={THEME.muted}>Esperando confirmación de la ventana/navegador destino...</Text>
            </Box>
          ) : snapshot.claudeSessions.length === 0 ? (
            <Box flexDirection="column">
              <Text color={THEME.muted}>
                No hay sesiones de claude.ai conectadas. Abre https://claude.ai en uno o más navegadores/ventanas.
              </Text>
              <Text color={THEME.muted}>Pulsa r para volver a buscar o Esc para cerrar.</Text>
            </Box>
          ) : (
            <Box flexDirection="column">
              {(() => {
                const list = snapshot.claudeSessions;
                const safeS = Math.min(sessionPickerIndex, list.length - 1);
                const start = Math.max(
                  0,
                  Math.min(
                    safeS - Math.floor(visibleSessionCount / 2),
                    Math.max(0, list.length - visibleSessionCount),
                  ),
                );
                return list.slice(start, start + visibleSessionCount).map((ses, offset) => {
                  const absIdx = start + offset;
                  const focused = absIdx === safeS;
                  const isActive = ses.sessionKey === snapshot.activeSessionKey;
                  const modelPart = ses.currentModel ? ` · ${ses.currentModel}` : '';
                  const msgPart = ` · ${ses.messageCount} msgs`;
                  return (
                    <Box key={ses.sessionKey} justifyContent="space-between">
                      <Text wrap="truncate-end">
                        <Text color={focused ? THEME.accent : THEME.muted} bold={focused}>
                          {focused ? '❯ ' : '  '}
                        </Text>
                        <Text color={isActive ? THEME.ok : ses.claudeReady ? THEME.ai : THEME.muted}>
                          {isActive ? '● ' : '○ '}
                        </Text>
                        <Text color={THEME.tag} bold={focused}>
                          [{ses.browserLabel}]
                        </Text>
                        <Text color={focused || isActive ? THEME.text : THEME.muted} bold={focused || isActive}>
                          {' '}
                          {truncateLine(ses.convTitle, Math.max(16, contentWidth - 46))}
                        </Text>
                        <Text color={THEME.muted}>
                          {truncateLine(`${modelPart}${msgPart}`, 28)}
                        </Text>
                      </Text>
                      <Text
                        color={
                          ses.rateLimit?.reached
                            ? THEME.err
                            : isActive
                              ? THEME.ok
                              : THEME.muted
                        }
                        bold={isActive || Boolean(ses.rateLimit?.reached)}
                      >
                        {ses.rateLimit?.reached
                          ? ` [LÍMITE${ses.rateLimit.resetTime ? ` ${ses.rateLimit.resetTime}` : ''}]`
                          : isActive
                            ? ' [ACTIVA]'
                            : ses.claudeReady
                              ? ' [lista]'
                              : ' [sin input]'}
                      </Text>
                    </Box>
                  );
                });
              })()}

              <Text color={THEME.muted} wrap="truncate-end">
                {sessionPickerMode === 'transfer' ? (
                  <>
                    <Text color={THEME.text}>↑/↓</Text> destino  ·  <Text color={THEME.text}>enter</Text> trasladar y enviar (.md)  ·  <Text color={THEME.text}>p</Text> solo pegar sin enviar  ·  <Text color={THEME.text}>esc</Text> cancelar
                  </>
                ) : (
                  <>
                    <Text color={THEME.text}>↑/↓</Text> elegir  ·  <Text color={THEME.text}>enter</Text> cambiar sesión  ·  <Text color={THEME.text}>t</Text> trasladar chat (.md)  ·  <Text color={THEME.text}>p</Text> pegar .md  ·  <Text color={THEME.text}>esc</Text> cerrar
                  </>
                )}
              </Text>
            </Box>
          )}
        </Box>
      ) : accountPickerOpen ? (
        <Box
          marginTop={1}
          borderStyle="bold"
          borderLeft
          borderTop={false}
          borderRight={false}
          borderBottom={false}
          borderColor={THEME.ok}
          paddingLeft={2}
          flexDirection="column"
        >
          <Box justifyContent="space-between">
            <Text color={THEME.ok} bold wrap="truncate-end">
              ◆ Cuentas guardadas de Claude · {snapshot.savedAccounts.length} registrada(s){' '}
              <Text color={snapshot.autoRotateAccount ? THEME.ok : THEME.warn}>
                · Auto-cambio: {snapshot.autoRotateAccount ? 'ON' : 'OFF'}
              </Text>
            </Text>
            <Text color={THEME.muted}>a auto-cambio · r recargar · esc cerrar</Text>
          </Box>

          {accountSwitching ? (
            <Box flexDirection="column">
              <Text color={THEME.warn}>
                {SPINNER_FRAMES[animTick % SPINNER_FRAMES.length]} Aplicando cookies de sesión y cargando claude.ai/new...
              </Text>
              <Text color={THEME.muted}>Espera unos segundos mientras se establece la sesión en la pestaña.</Text>
            </Box>
          ) : snapshot.savedAccounts.length === 0 ? (
            <Box flexDirection="column">
              <Text color={THEME.muted}>
                Aún no hay cuentas registradas. Abre el popup de la extensión en Chrome y pulsa "+ Registrar sesión".
              </Text>
              <Text color={THEME.muted}>Pulsa r tras registrar una cuenta o Esc para cerrar.</Text>
            </Box>
          ) : (
            <Box flexDirection="column">
              {snapshot.savedAccounts.slice(0, visibleAccountCount).map((acc, idx) => {
                const focused =
                  idx === Math.min(accountPickerIndex, snapshot.savedAccounts.length - 1);
                return (
                  <Box key={acc.id} justifyContent="space-between">
                    <Text wrap="truncate-end">
                      <Text color={focused ? THEME.accent : THEME.muted} bold={focused}>
                        {focused ? '❯ ' : '  '}
                      </Text>
                      <Text color={THEME.muted}>{idx + 1}. </Text>
                      <Text color={acc.isActive ? THEME.ok : THEME.muted}>
                        {acc.isActive ? '● ' : '○ '}
                      </Text>
                      <Text color={focused || acc.isActive ? THEME.text : THEME.muted} bold={focused || acc.isActive}>
                        {acc.label}
                      </Text>
                      {acc.plan ? <Text color={THEME.muted}>  · {acc.plan}</Text> : null}
                      <Text color={THEME.muted}>  · {acc.cookieCount} cookies</Text>
                    </Text>
                    <Text
                      color={acc.rateLimited ? THEME.err : acc.isActive ? THEME.ok : THEME.muted}
                      bold={acc.isActive || Boolean(acc.rateLimited)}
                    >
                      {acc.rateLimited
                        ? ` [LÍMITE${acc.rateLimitReset ? ` ${acc.rateLimitReset}` : ''}]`
                        : acc.isActive
                          ? ' [ACTIVA]'
                          : ' [guardada]'}
                    </Text>
                  </Box>
                );
              })}
              <Text color={THEME.muted} wrap="truncate-end">
                <Text color={THEME.text}>↑/↓</Text> elegir  ·  <Text color={THEME.text}>enter</Text> cambiar cuenta  ·  <Text color={THEME.text}>t</Text> cambiar + trasladar .md  ·  <Text color={THEME.text}>p</Text> pegar .md  ·  <Text color={THEME.text}>esc</Text> cerrar
              </Text>
            </Box>
          )}
        </Box>
      ) : usagePanelOpen ? (
        (() => {
          const u = computeEstimatedUsage(snapshot);
          const quotaColor =
            activeRateLimit || u.quotaPct >= 82
              ? THEME.err
              : u.quotaPct >= 55
                ? THEME.warn
                : THEME.ok;
          const ctxColor =
            u.contextPct >= 65 ? THEME.err : u.contextPct >= 30 ? THEME.warn : THEME.ok;
          const multColor = u.effortMultiplier >= 2.2 ? THEME.warn : THEME.ai;
          return (
            <Box
              marginTop={1}
              borderStyle="bold"
              borderLeft
              borderTop={false}
              borderRight={false}
              borderBottom={false}
              borderColor={quotaColor}
              paddingLeft={2}
              flexDirection="column"
            >
              <Box justifyContent="space-between">
                <Text color={activeRateLimit ? THEME.err : quotaColor} bold wrap="truncate-end">
                  {activeRateLimit
                    ? `⚠ Cuota agotada${activeRateLimit.resetTime ? ` · vuelve ${activeRateLimit.resetTime}` : ''}`
                    : u.calibrated
                      ? `◆ Cuota estimada (calibrada · ${u.sampleCount}×)`
                      : '◆ Cuota estimada (base)'}{' '}
                  <Text color={THEME.muted} bold={false}>
                    · {truncateLine(u.modelName, 22)} · {u.effortLabel} ({u.effortMultiplier}×)
                  </Text>
                </Text>
                <Text color={THEME.muted}>r recalc · c reset · esc cerrar</Text>
              </Box>
              <Text wrap="truncate-end">
                <Text color={THEME.muted}>Cuota de sesión:    </Text>
                <Text color={quotaColor} bold>
                  ~{formatCompactTokens(u.weightedTokens)} / ~{formatCompactTokens(u.estimatedWeightedLimit)} equiv. ({u.quotaPct.toFixed(1)}%)
                </Text>
                <Text color={quotaColor}>  {buildUsageBar(activeRateLimit ? 100 : u.quotaPct, 18)}</Text>
                {!activeRateLimit && u.estimatedRemainingTurns !== null ? (
                  <Text color={THEME.muted}>  (~{u.estimatedRemainingTurns} turnos)</Text>
                ) : null}
              </Text>
              <Text wrap="truncate-end">
                <Text color={THEME.muted}>Contexto del chat:  </Text>
                <Text color={ctxColor} bold>
                  ~{formatCompactTokens(u.contextTokens)} / {formatCompactTokens(u.contextLimit)} ({u.contextPct.toFixed(1)}%)
                </Text>
                <Text color={ctxColor}>  {buildUsageBar(u.contextPct, 18)}</Text>
              </Text>
              <Text wrap="truncate-end">
                <Text color={THEME.muted}>Acumulado en chat:  </Text>
                <Text color={THEME.text} bold>~{formatCompactTokens(u.cumulativeTokens)} tokens</Text>
                <Text color={THEME.muted}> (re-lectura · peso </Text>
                <Text color={multColor} bold>~{formatCompactTokens(u.weightedTokens)} equiv.</Text>
                <Text color={THEME.muted}> · próx. +{formatCompactTokens(u.contextTokens)})</Text>
              </Text>
              <Text wrap="truncate-end">
                <Text color={THEME.muted}>Texto visible:      </Text>
                <Text color={THEME.text}>
                  {u.humanTurns} tú / {u.assistantTurns} Claude · {u.totalWords.toLocaleString('es-ES')} palabras · {u.totalChars.toLocaleString('es-ES')} chars (÷{u.avgDivisor})
                </Text>
              </Text>
              <Text wrap="truncate-end">
                <Text color={THEME.muted}>Calibración real:   </Text>
                {u.calibrated ? (
                  <Text color={THEME.ok}>
                    {u.sampleCount} sesión(es) limpia(s) · conf. {u.confidence}%
                    {u.lastSampleWeighted ? ` · último límite ~${formatCompactTokens(u.lastSampleWeighted)}` : ''}
                  </Text>
                ) : (
                  <Text color={THEME.muted}>
                    esperando 1ª sesión nueva desde terminal que alcance límite
                  </Text>
                )}
              </Text>
              <Text wrap="truncate-end">
                <Text color={THEME.muted}>Esta sesión:        </Text>
                {u.currentConvSampleRecorded ? (
                  <Text color={THEME.ok} bold>✓ Muestra real registrada para refinar futuras estimaciones</Text>
                ) : u.currentConvCleanEligible ? (
                  <Text color={THEME.ok}>● Sesión nueva desde terminal (calibrará automáticamente si llega al límite)</Text>
                ) : (
                  <Text color={THEME.muted}>○ Chat previo/web (excluido para no contaminar la calibración)</Text>
                )}
              </Text>
              <Text color={THEME.muted} wrap="truncate-end">
                <Text color={THEME.text}>m</Text> modelo  ·  <Text color={THEME.text}>e</Text> esfuerzo  ·  <Text color={THEME.text}>t</Text> /transfer  ·  <Text color={THEME.text}>c</Text> reiniciar cal.  ·  <Text color={THEME.text}>esc</Text> cerrar
              </Text>
            </Box>
          );
        })()
      ) : helpOpen ? (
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
              Ayuda · Comandos y atajos de ClaudToMachine
            </Text>
            <Text color={THEME.muted}>esc cerrar</Text>
          </Box>
          <Text wrap="truncate-end">
            <Text color={THEME.accent} bold>/config      </Text>
            <Text color={THEME.muted}>Abrir configuración (MCP, ACP, Skills, LOG, extensión)</Text>
          </Text>
          <Text wrap="truncate-end">
            <Text color={THEME.accent} bold>/sessions    </Text>
            <Text color={THEME.muted}>Cambiar ventana/navegador/pestaña · /transfer trasladar chat (.md)</Text>
          </Text>
          <Text wrap="truncate-end">
            <Text color={THEME.accent} bold>/model       </Text>
            <Text color={THEME.muted}>Modelo (/model haiku) · /esfuerzo [bajo..max] · /usage consumo estimado</Text>
          </Text>
          <Text wrap="truncate-end">
            <Text color={THEME.accent} bold>/skills      </Text>
            <Text color={THEME.muted}>Instalar/gestionar skills (o /skills install &lt;ruta|owner/repo|url&gt;)</Text>
          </Text>
          <Text wrap="truncate-end">
            <Text color={THEME.accent} bold>/log         </Text>
            <Text color={THEME.muted}>Cambiar al panel Log Listening (monitor e historial)</Text>
          </Text>
          <Text wrap="truncate-end">
            <Text color={THEME.accent} bold>/extencion   </Text>
            <Text color={THEME.muted}>Extraer extensión de Chrome y abrir guía paso a paso</Text>
          </Text>
          <Text wrap="truncate-end">
            <Text color={THEME.accent} bold>/prompt      </Text>
            <Text color={THEME.muted}>Enviar protocolo [CTM:RUN] + [CTM:DELEGATE] + &lt;skills&gt; a Claude</Text>
          </Text>
          <Text wrap="truncate-end">
            <Text color={THEME.accent} bold>/auto        </Text>
            <Text color={THEME.muted}>Alternar modo AUTO / CONFIRMAR  ·  /clear limpiar  ·  /quit salir</Text>
          </Text>
          <Text color={THEME.muted} wrap="truncate-end">
            Atajos: ↑/↓ o PgUp/PgDn scroll · Ctrl+P historial · Tab log · Esc limpiar/salir
          </Text>
          <Text color={THEME.muted} wrap="truncate-end">
            Nota: el servidor local, MCP y el agente ACP siguen activos mientras chateas aquí.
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
                Escribe un mensaje para Claude...  (escribe / para comandos)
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
          {(() => {
            const u = computeEstimatedUsage(snapshot);
            const usageColor =
              u.quotaPct >= 82 || u.contextPct >= 65
                ? THEME.err
                : u.quotaPct >= 55 || u.contextPct >= 30 || u.effortMultiplier >= 4
                  ? THEME.warn
                  : THEME.muted;
            return (
              <Text color={THEME.muted} wrap="truncate-end">
                <Text color={THEME.accent} bold>Remote Web</Text>
                {'  '}
                <Text color={THEME.ai}>Claude</Text>
                {claudeReady &&
                (snapshot.remoteState?.messages.length ?? 0) === 0 &&
                snapshot.pendingOutgoing.length === 0 &&
                (!snapshot.remoteState?.convId || /\/new(?:[/?#]|$)/i.test(snapshot.remoteState?.url || '')) ? (
                  <Text color={THEME.ok}>  · auto-CTM/ACP</Text>
                ) : u.totalMessages > 0 ? (
                  <Text color={usageColor}>
                    {`  · ~${Math.round(u.quotaPct)}% cuota${u.calibrated ? ` (cal.${u.sampleCount}×)` : ''} · ~${formatCompactTokens(u.contextTokens)} ctx`}
                  </Text>
                ) : null}
                {'  ·  '}
                {shortCwd}
              </Text>
            );
          })()}
          <Text color={THEME.muted} wrap="truncate-end">
            {' '}
            <Text color={THEME.text}>/</Text> comandos  <Text color={THEME.text}>↑↓</Text> scroll  <Text color={THEME.text}>tab</Text> log  <Text color={THEME.text}>esc</Text> salir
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
