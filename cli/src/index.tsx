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
import { createSkillsManager, getClaudiaSkillsDir } from './skills.ts';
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
  claudia skills [list|install|remove|enable|disable|prompt|init|dir]
  claudia install-extension [--dir <ruta>] [--open] [--no-copy]
  claudia mcp [--port <puerto>] [--token <secreto>]

Comandos:
  (por defecto)          Inicia el servidor local y la interfaz interactiva (React Ink)
  skills                 Instala y gestiona skills locales (etiqueta <skills> en el prompt inicial)
  install-extension      Extrae/actualiza la extensión de Chrome y muestra la guía paso a paso
  mcp                    Inicia el puente MCP por stdio para conectar otras IAs (Cursor, Claude, OpenCode...)

Opciones del servidor:
  -p, --port <puerto>    Puerto alto local en 127.0.0.1 (por defecto: ${DEFAULT_PORT})
  -t, --token <secreto>  Token de sesión fijo (por defecto se genera uno aleatorio)
  -c, --cwd <ruta>       Directorio inicial de ejecución (por defecto: directorio actual)
  -a, --auto             Ejecutar comandos automáticamente sin confirmación manual
  -m, --mode <panel>     Panel inicial de la TUI: remote | config | skills | logs | mcp | agent | install (por defecto: remote)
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
          raw !== 'skills' &&
          raw !== 'install' &&
          raw !== 'logs' &&
          raw !== 'mcp' &&
          raw !== 'agent'
        ) {
          console.error('Error: --mode debe ser uno de: remote, config, skills, logs, mcp, agent, install.');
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

function printSkillsHelp(): void {
  console.log(`${APP_NAME} v${APP_VERSION} — Gestión de Skills locales (<skills> en el prompt inicial)

Uso:
  claudia skills list
  claudia skills install <ruta|owner/repo|url> [--project] [--skill <nombre>]
  claudia skills remove <nombre>
  claudia skills enable <nombre>
  claudia skills disable <nombre>
  claudia skills prompt <on|off>
  claudia skills init <nombre> [--project]
  claudia skills dir

Ejemplos:
  claudia skills install ./mi-skill
  claudia skills install owner/repo
  claudia skills install owner/repo --skill nombre-skill
  claudia skills install https://github.com/owner/repo/tree/main/skills/mi-skill
  claudia skills install https://raw.githubusercontent.com/.../SKILL.md
  claudia skills install /ruta/local/skill --project
`);
}

async function runSkillsCommand(argv: string[]): Promise<void> {
  const sub = (argv[0] ?? 'list').toLowerCase();
  if (sub === '-h' || sub === '--help' || sub === 'help') {
    printSkillsHelp();
    process.exit(0);
  }

  const manager = createSkillsManager(process.cwd());

  if (sub === 'dir') {
    console.log(getClaudiaSkillsDir());
    return;
  }

  if (sub === 'list' || sub === 'ls') {
    const snap = manager.getSnapshot();
    console.log(
      `Skills (${snap.enabledCount}/${snap.skills.length} activas) · <skills> en prompt: ${snap.injectInPrompt ? 'ON' : 'OFF'}`,
    );
    console.log(`Carpeta global: ${snap.skillsDir}`);
    if (snap.skills.length === 0) {
      console.log('\nNo hay skills instaladas todavía.');
      console.log('Instala una con: claudia skills install <ruta|owner/repo|url>');
      return;
    }
    console.log('');
    for (const sk of snap.skills) {
      const mark = sk.enabled ? '[x]' : '[ ]';
      console.log(`  ${mark} ${sk.name} [${sk.scope}]`);
      console.log(`      ${sk.description}`);
      console.log(`      ${sk.filePath}`);
    }
    return;
  }

  if (sub === 'install' || sub === 'add') {
    const rest = argv.slice(1);
    let scope: 'claudia' | 'project' = 'claudia';
    let skillFilter: string | undefined;
    const sourceParts: string[] = [];

    for (let i = 0; i < rest.length; i += 1) {
      const a = rest[i]!;
      if (a === '-h' || a === '--help') {
        printSkillsHelp();
        process.exit(0);
      } else if (a === '--project' || a === '-p') {
        scope = 'project';
      } else if (a === '--global' || a === '-g') {
        scope = 'claudia';
      } else if (a === '--skill' || a === '-s') {
        skillFilter = rest[++i];
      } else {
        sourceParts.push(a);
      }
    }

    const source = sourceParts.join(' ').trim();
    if (!source) {
      console.error('Error: indica una ruta local, repo GitHub (owner/repo) o URL a SKILL.md.');
      printSkillsHelp();
      process.exit(2);
    }

    const res = await manager.install(source, { scope, skillFilter });
    if (!res.ok) {
      console.error(`Error: ${res.error || 'No se pudo instalar la skill.'}`);
      process.exit(1);
    }
    console.log(`[OK] ${res.installed.length} skill(s) instalada(s) en ${res.targetDir}:`);
    for (const sk of res.installed) {
      console.log(`  - ${sk.name} -> ${sk.filePath}`);
    }
    return;
  }

  if (sub === 'remove' || sub === 'rm' || sub === 'uninstall' || sub === 'delete') {
    const name = argv.slice(1).join(' ').trim();
    if (!name) {
      console.error('Error: indica el nombre de la skill a eliminar.');
      process.exit(2);
    }
    const res = manager.remove(name);
    if (!res.ok) {
      console.error(`Error: ${res.error}`);
      process.exit(1);
    }
    console.log(`[OK] Skill eliminada: ${res.removed?.name}`);
    return;
  }

  if (sub === 'enable' || sub === 'disable') {
    const name = argv.slice(1).join(' ').trim();
    if (!name) {
      console.error(`Error: indica el nombre de la skill para ${sub}.`);
      process.exit(2);
    }
    const res = manager.setSkillEnabled(name, sub === 'enable');
    if (!res.ok) {
      console.error(`Error: ${res.error}`);
      process.exit(1);
    }
    console.log(`[OK] ${res.skill?.name}: ${sub === 'enable' ? 'activada' : 'desactivada'}`);
    return;
  }

  if (sub === 'prompt') {
    const val = (argv[1] || '').toLowerCase();
    if (val !== 'on' && val !== 'off') {
      console.error('Uso: claudia skills prompt <on|off>');
      process.exit(2);
    }
    const snap = manager.setInjectInPrompt(val === 'on');
    console.log(`[OK] Etiqueta <skills> en el prompt inicial: ${snap.injectInPrompt ? 'ON' : 'OFF'}`);
    return;
  }

  if (sub === 'init' || sub === 'new') {
    const rest = argv.slice(1);
    let scope: 'claudia' | 'project' = 'claudia';
    const nameParts: string[] = [];
    for (const a of rest) {
      if (a === '--project' || a === '-p') scope = 'project';
      else nameParts.push(a);
    }
    const name = nameParts.join('-').trim();
    if (!name) {
      console.error('Uso: claudia skills init <nombre> [--project]');
      process.exit(2);
    }
    const res = manager.initSkill(name, { scope });
    if (!res.ok) {
      console.error(`Error: ${res.error}`);
      process.exit(1);
    }
    console.log(`[OK] Skill creada: ${res.installed[0]?.filePath}`);
    return;
  }

  console.error(`Subcomando desconocido para skills: ${sub}`);
  printSkillsHelp();
  process.exit(2);
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  if (rawArgs[0] === 'skills' || rawArgs[0] === 'skill') {
    await runSkillsCommand(rawArgs.slice(1));
    process.exit(0);
  }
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
