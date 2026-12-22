#!/usr/bin/env bun
import React from 'react';
import { existsSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { render } from 'ink';
import {
  getDefaultExtensionDir,
  installExtensionToUserDir,
  openDirectoryInExplorer,
  printExtensionInstallGuide,
} from './extension-installer.ts';
import { runMcpStdioBridge } from './mcp.ts';
import { createBridgeServer, generateSessionToken } from './server.ts';
import { ClaudToMachineApp } from './tui.tsx';
import {
  APP_NAME,
  APP_VERSION,
  DEFAULT_HOST,
  DEFAULT_PORT,
  DEFAULT_TIMEOUT_MS,
  type ServerConfig,
  type TuiMode,
} from './types.ts';

function printHelp(): void {
  console.log(`${APP_NAME} v${APP_VERSION}
Puente local entre Chrome y tu terminal para ejecutar comandos de Claude.

Uso:
  claudia [opciones]
  claudia install-extension [--dir <ruta>] [--open] [--no-copy]
  claudia mcp [--port <puerto>] [--token <secreto>]

Comandos:
  (por defecto)          Inicia el servidor local y la interfaz interactiva (React Ink)
  install-extension      Extrae/actualiza la extensión de Chrome y muestra la guía paso a paso
  mcp                    Inicia el puente MCP por stdio para conectar otras IAs (Cursor, Claude, OpenCode...)

Opciones del servidor:
  -p, --port <puerto>    Puerto alto local en 127.0.0.1 (por defecto: ${DEFAULT_PORT})
  -t, --token <secreto>  Token de sesión fijo (por defecto se genera uno aleatorio)
  -c, --cwd <ruta>       Directorio inicial de ejecución (por defecto: directorio actual)
  -a, --auto             Ejecutar comandos automáticamente sin confirmación manual
  -m, --mode <panel>     Panel inicial de la TUI: remote | config | logs | mcp | agent | install (por defecto: remote)
      --strict-token     Desactivar auto-vinculación y exigir copiar el token a mano
      --headless         Ejecutar sin interfaz React Ink (ideal para scripts/pruebas)
      --timeout <ms>     Tiempo máximo por comando en ms (por defecto: ${DEFAULT_TIMEOUT_MS})
  -v, --version          Muestra la versión
  -h, --help             Muestra esta ayuda
`);
}

function printInstallExtensionHelp(): void {
  console.log(`${APP_NAME} v${APP_VERSION} — Instalador guiado de la extensión de Chrome

Uso:
  claudtomachine install-extension [opciones]

Opciones:
  -d, --dir <ruta>   Carpeta donde extraer la extensión (por defecto: ${getDefaultExtensionDir()})
      --open         Abre automáticamente la carpeta extraída en el explorador de archivos
      --no-copy      No copia la ruta de la carpeta al portapapeles
  -h, --help         Muestra esta ayuda
`);
}

async function runInstallExtensionCommand(argv: string[]): Promise<void> {
  let targetDir: string | undefined;
  let openExplorer = false;
  let copyPath = true;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '-h':
      case '--help':
        printInstallExtensionHelp();
        process.exit(0);
      case '-d':
      case '--dir': {
        const raw = argv[++i];
        if (!raw) {
          console.error('Error: --dir requiere una ruta de carpeta.');
          process.exit(2);
        }
        targetDir = raw;
        break;
      }
      case '--open':
        openExplorer = true;
        break;
      case '--no-copy':
        copyPath = false;
        break;
      default:
        console.error(`Opción desconocida para install-extension: ${arg}`);
        printInstallExtensionHelp();
        process.exit(2);
    }
  }

  const result = await installExtensionToUserDir({ dir: targetDir, copyPath });
  const openedExplorer = openExplorer ? openDirectoryInExplorer(result.dir) : false;
  printExtensionInstallGuide(result, { openedExplorer });
}

function parseArgs(argv: string[]): ServerConfig {
  let port = DEFAULT_PORT;
  let token = '';
  let cwd = process.cwd();
  let autoApprove = false;
  let autoPair = true;
  let headless = false;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let initialMode: TuiMode = 'remote';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '-h':
      case '--help':
        printHelp();
        process.exit(0);
      case '-v':
      case '--version':
        console.log(`${APP_NAME} v${APP_VERSION}`);
        process.exit(0);
      case '-p':
      case '--port': {
        const raw = argv[++i];
        const parsed = Number.parseInt(raw ?? '', 10);
        if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
          console.error('Error: --port debe ser un puerto entero entre 1024 y 65535.');
          process.exit(2);
        }
        port = parsed;
        break;
      }
      case '-t':
      case '--token': {
        const raw = argv[++i];
        if (!raw || raw.trim().length < 4) {
          console.error('Error: --token requiere al menos 4 caracteres.');
          process.exit(2);
        }
        token = raw.trim();
        break;
      }
      case '-c':
      case '--cwd': {
        const raw = argv[++i];
        if (!raw) {
          console.error('Error: --cwd requiere una ruta.');
          process.exit(2);
        }
        const resolved = resolve(raw);
        if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
          console.error(`Error: el directorio --cwd no existe: ${resolved}`);
          process.exit(2);
        }
        cwd = resolved;
        break;
      }
      case '-a':
      case '--auto':
        autoApprove = true;
        break;
      case '-m':
      case '--mode': {
        const raw = (argv[++i] ?? '').trim().toLowerCase();
        if (raw === 'menu') {
          initialMode = 'config';
          break;
        }
        if (
          raw !== 'remote' &&
          raw !== 'config' &&
          raw !== 'install' &&
          raw !== 'logs' &&
          raw !== 'mcp' &&
          raw !== 'agent'
        ) {
          console.error('Error: --mode debe ser uno de: remote, config, logs, mcp, agent, install.');
          process.exit(2);
        }
        initialMode = raw;
        break;
      }
      case '--strict-token':
        autoPair = false;
        break;
      case '--headless':
        headless = true;
        break;
      case '--timeout': {
        const raw = argv[++i];
        const parsed = Number.parseInt(raw ?? '', 10);
        if (!Number.isInteger(parsed) || parsed < 1000) {
          console.error('Error: --timeout debe ser un número entero >= 1000 ms.');
          process.exit(2);
        }
        timeoutMs = parsed;
        break;
      }
      default:
        console.error(`Opción desconocida: ${arg}`);
        printHelp();
        process.exit(2);
    }
  }

  return {
    host: DEFAULT_HOST,
    port,
    token: token || generateSessionToken(),
    cwd,
    autoApprove,
    autoPair,
    timeoutMs,
    headless,
    initialMode,
  };
}

async function runMcpCommand(argv: string[]): Promise<void> {
  let port: number | undefined;
  let token: string | undefined;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    switch (arg) {
      case '-h':
      case '--help':
        console.log(`${APP_NAME} v${APP_VERSION} — Puente MCP por stdio

Uso:
  claudia mcp [--port <puerto>] [--token <secreto>]

Conecta cualquier cliente MCP (Antigravity, Claude Desktop, Cursor, OpenCode, VS Code)
al servidor local activo de ClaudToMachine. Si se omiten --port y --token, detecta
automáticamente la sesión local activa.
`);
        process.exit(0);
      case '-p':
      case '--port': {
        const raw = argv[++i];
        const parsed = Number.parseInt(raw ?? '', 10);
        if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
          console.error('Error: --port debe ser un puerto entero entre 1024 y 65535.');
          process.exit(2);
        }
        port = parsed;
        break;
      }
      case '-t':
      case '--token': {
        const raw = argv[++i];
        if (!raw) {
          console.error('Error: --token requiere un valor.');
          process.exit(2);
        }
        token = raw.trim();
        break;
      }
      default:
        console.error(`Opción desconocida para mcp: ${arg}`);
        process.exit(2);
    }
  }

  await runMcpStdioBridge({ port, token });
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === 'install-extension' || rawArgs[0] === 'extension') {
    await runInstallExtensionCommand(rawArgs.slice(1));
    process.exit(0);
  }
  if (rawArgs[0] === 'mcp') {
    await runMcpCommand(rawArgs.slice(1));
    process.exit(0);
  }

  const config = parseArgs(rawArgs);
  const useTui = !config.headless && Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (!useTui && !config.autoApprove) {
    // Sin TUI interactiva no se puede pulsar y/n, así que avisamos claramente
    config.autoApprove = true;
  }

  let controller;
  try {
    controller = createBridgeServer(config);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(
      `Error al iniciar el servidor en http://${config.host}:${config.port}: ${msg}\n` +
        `Prueba con otro puerto usando: claudtomachine --port ${config.port + 1}`,
    );
    process.exit(1);
  }

  const shutdown = () => {
    controller.stop();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  if (!useTui) {
    console.log(`[${APP_NAME} v${APP_VERSION}] Servidor local activo`);
    console.log(`  URL:   http://${config.host}:${config.port}`);
    console.log(`  Token: ${config.token}`);
    console.log(`  CWD:   ${config.cwd}`);
    console.log(`  Modo:  ${config.autoApprove ? 'AUTO (headless)' : 'CONFIRMAR'}`);
    console.log('Presiona Ctrl+C para detener.\n');

    let lastLoggedId = '';
    controller.subscribe((snap) => {
      const latest = snap.history[0];
      if (!latest) return;
      const key = `${latest.id}:${latest.status}`;
      if (key === lastLoggedId) return;
      lastLoggedId = key;
      console.log(
        `[${new Date().toLocaleTimeString('es-ES', { hour12: false })}] ${latest.status.toUpperCase()} -> ${latest.command}` +
          (latest.exitCode !== undefined ? ` (exit=${latest.exitCode}, ${latest.durationMs}ms)` : ''),
      );
    });
    return;
  }

  render(
    React.createElement(ClaudToMachineApp, {
      controller,
      initialMode: config.initialMode ?? 'remote',
    }),
  );
}

void main();
