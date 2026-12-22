import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  DEFAULT_TIMEOUT_MS,
  MAX_OUTPUT_BYTES,
  MAX_TIMEOUT_MS,
  type ExecuteResult,
} from './types.ts';

export function detectShell(): { bin: string; argsPrefix: string[]; label: string } {
  if (process.platform === 'win32') {
    return {
      bin: 'powershell.exe',
      argsPrefix: ['-NoProfile', '-NonInteractive', '-Command'],
      label: 'powershell.exe',
    };
  }

  if (existsSync('/bin/bash')) {
    return {
      bin: '/bin/bash',
      argsPrefix: ['-c'],
      label: '/bin/bash',
    };
  }

  return {
    bin: '/bin/sh',
    argsPrefix: ['-c'],
    label: '/bin/sh',
  };
}

function truncateText(text: string, maxBytes: number): { value: string; truncated: boolean } {
  const buf = Buffer.from(text, 'utf8');
  if (buf.byteLength <= maxBytes) {
    return { value: text, truncated: false };
  }
  const sliced = buf.subarray(0, maxBytes).toString('utf8');
  return {
    value: `${sliced}\n\n[... salida truncada a ${Math.round(maxBytes / 1024)} KB ...]`,
    truncated: true,
  };
}

export function formatForClaude(params: {
  command: string;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  shell: string;
}): string {
  const lang = process.platform === 'win32' ? 'powershell' : 'bash';
  const statusLine = params.timedOut
    ? `Comando agotó el tiempo límite (${params.durationMs} ms, exit ${params.exitCode}):`
    : `Comando ejecutado (exit ${params.exitCode}, ${params.durationMs} ms):`;

  const parts: string[] = [
    statusLine,
    `\`\`\`${lang}`,
    params.command.trim(),
    '```',
  ];

  const cleanStdout = params.stdout.trimEnd();
  const cleanStderr = params.stderr.trimEnd();

  if (cleanStdout.length > 0) {
    parts.push('', 'Salida:', '```text', cleanStdout, '```');
  }

  if (cleanStderr.length > 0) {
    parts.push('', 'Stderr:', '```text', cleanStderr, '```');
  }

  if (cleanStdout.length === 0 && cleanStderr.length === 0) {
    parts.push('', '_(Sin salida en stdout ni stderr)_');
  }

  return parts.join('\n');
}

export async function executeCommand(
  command: string,
  options: { cwd: string; timeoutMs?: number },
): Promise<ExecuteResult> {
  const shell = detectShell();
  const targetCwd = resolve(options.cwd);
  const timeoutMs = Math.min(
    Math.max(options.timeoutMs ?? DEFAULT_TIMEOUT_MS, 1_000),
    MAX_TIMEOUT_MS,
  );

  const startedAt = performance.now();
  let timedOut = false;

  const proc = Bun.spawn([shell.bin, ...shell.argsPrefix, command], {
    cwd: targetCwd,
    stdout: 'pipe',
    stderr: 'pipe',
    env: process.env,
  });

  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill('SIGKILL');
    } catch {
      // El proceso pudo haber terminado justo antes
    }
  }, timeoutMs);

  try {
    const [rawStdout, rawStderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);

    const durationMs = Math.round(performance.now() - startedAt);
    const out = truncateText(rawStdout, MAX_OUTPUT_BYTES);
    const err = truncateText(rawStderr, MAX_OUTPUT_BYTES);

    const formatted = formatForClaude({
      command,
      exitCode,
      stdout: out.value,
      stderr: err.value,
      durationMs,
      timedOut,
      shell: shell.label,
    });

    return {
      exitCode,
      stdout: out.value,
      stderr: err.value,
      timedOut,
      truncated: out.truncated || err.truncated,
      durationMs,
      shell: shell.label,
      cwd: targetCwd,
      formattedForClaude: formatted,
    };
  } finally {
    clearTimeout(timer);
  }
}
