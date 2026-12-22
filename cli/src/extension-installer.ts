import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { copyToClipboard } from './clipboard.ts';
import {
  EMBEDDED_EXTENSION_FILES,
  EMBEDDED_EXTENSION_VERSION,
} from './extension-bundle.generated.ts';

export interface ExtensionInstallResult {
  dir: string;
  version: string;
  previousVersion: string | null;
  mode: 'install' | 'update';
  fileCount: number;
  copiedPath: boolean;
}

export function getDefaultExtensionDir(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'ClaudToMachine', 'extension');
  }
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(xdgData, 'claudtomachine', 'extension');
}

export function extractExtensionFiles(targetDir?: string): Omit<ExtensionInstallResult, 'copiedPath'> {
  const dir = resolve(targetDir || getDefaultExtensionDir());
  const manifestDest = join(dir, 'manifest.json');

  let previousVersion: string | null = null;
  let mode: 'install' | 'update' = 'install';

  if (existsSync(manifestDest)) {
    mode = 'update';
    try {
      const prev = JSON.parse(readFileSync(manifestDest, 'utf8')) as { version?: string };
      previousVersion = prev.version || null;
    } catch {
      previousVersion = null;
    }
  }

  mkdirSync(dir, { recursive: true });

  const entries = Object.entries(EMBEDDED_EXTENSION_FILES);
  for (const [relPath, base64Content] of entries) {
    const dest = join(dir, ...relPath.split('/'));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, Buffer.from(base64Content, 'base64'));
  }

  return {
    dir,
    version: EMBEDDED_EXTENSION_VERSION,
    previousVersion,
    mode,
    fileCount: entries.length,
  };
}

export async function installExtensionToUserDir(options?: {
  dir?: string;
  copyPath?: boolean;
}): Promise<ExtensionInstallResult> {
  const extracted = extractExtensionFiles(options?.dir);
  const shouldCopy = options?.copyPath !== false;
  const copiedPath = shouldCopy ? await copyToClipboard(extracted.dir) : false;

  return {
    ...extracted,
    copiedPath,
  };
}

export function openDirectoryInExplorer(dir: string): boolean {
  const cmd: string[] =
    process.platform === 'win32'
      ? ['explorer.exe', dir]
      : process.platform === 'darwin'
        ? ['open', dir]
        : ['xdg-open', dir];

  const bin = cmd[0];
  if (!bin || !Bun.which(bin)) return false;

  try {
    const proc = Bun.spawn(cmd, {
      stdout: 'ignore',
      stderr: 'ignore',
      stdin: 'ignore',
    });
    proc.unref();
    return true;
  } catch {
    return false;
  }
}

export function printExtensionInstallGuide(
  result: ExtensionInstallResult,
  options?: { openedExplorer?: boolean },
): void {
  const bold = (s: string) => `\x1b[1m${s}\x1b[0m`;
  const cyan = (s: string) => `\x1b[36m${s}\x1b[0m`;
  const green = (s: string) => `\x1b[32m${s}\x1b[0m`;
  const yellow = (s: string) => `\x1b[33m${s}\x1b[0m`;
  const dim = (s: string) => `\x1b[2m${s}\x1b[0m`;

  const actionTitle =
    result.mode === 'update'
      ? `Extensión ClaudToMachine actualizada (${result.previousVersion ? `v${result.previousVersion} → ` : ''}v${result.version})`
      : `Extensión ClaudToMachine v${result.version} extraída correctamente`;

  console.log('');
  console.log(green(`✓ ${actionTitle}`));
  console.log(`  ${dim('Archivos:')} ${result.fileCount} archivos listos`);
  console.log(`  ${dim('Carpeta: ')} ${yellow(bold(result.dir))}`);

  if (result.copiedPath) {
    console.log(`  ${green('✓ Ruta copiada al portapapeles')} ${dim('(lista para pegar con Ctrl+V)')}`);
  } else {
    console.log(`  ${dim('ℹ Copia la ruta de arriba manualmente para seleccionarla en Chrome.')}`);
  }

  if (options?.openedExplorer) {
    console.log(`  ${green('✓ Carpeta abierta en el explorador de archivos')}`);
  }

  console.log('');

  if (result.mode === 'update') {
    console.log(cyan(bold('Si YA tenías la extensión cargada en Chrome (solo actualizar):')));
    console.log('  1. Abre ' + bold('chrome://extensions') + ' en tu navegador.');
    console.log('  2. Busca la tarjeta ' + bold('ClaudToMachine') + ' y pulsa el icono de ' + bold('Recargar (↻)') + '.');
    console.log('  3. ¡Listo! No hace falta volver a seleccionar la carpeta.');
    console.log('');
    console.log(dim('Si es tu primera vez instalándola en este navegador, sigue los pasos de abajo:'));
    console.log('');
  }

  console.log(cyan(bold('Guía paso a paso para instalar en Chrome / Chromium / Brave / Edge:')));
  console.log('');
  console.log(bold('  Paso 1 · Abrir la página de extensiones'));
  console.log('    • Abre tu navegador y escribe en la barra de direcciones:');
  console.log(`      ${yellow(bold('chrome://extensions'))}`);
  console.log('    • Pulsa Enter.');
  console.log('');
  console.log(bold('  Paso 2 · Activar el Modo de desarrollador'));
  console.log('    • En la esquina superior derecha, activa el interruptor ' + bold('"Modo de desarrollador"') + ' (Developer mode).');
  console.log('    • Verás aparecer una barra nueva con botones arriba a la izquierda.');
  console.log('');
  console.log(bold('  Paso 3 · Cargar la carpeta de la extensión'));
  console.log('    • Haz clic en el botón ' + bold('"Cargar descomprimida"') + ' (Load unpacked).');
  console.log('    • En el selector de carpetas, pega la ruta (' + bold('Ctrl+V') + ') o navega hasta:');
  console.log(`      ${yellow(result.dir)}`);
  console.log('    • Haz clic en ' + bold('"Seleccionar carpeta"') + ' (Open / Select Folder).');
  console.log('');
  console.log(bold('  Paso 4 · Fijar el icono y abrir la Terminal lateral en Claude'));
  console.log('    • (Opcional) Pulsa el icono de extensiones (🧩) arriba a la derecha y fija ' + bold('ClaudToMachine') + ' (📌).');
  console.log('    • Abre ' + bold('https://claude.ai') + ', haz clic en el icono de ClaudToMachine y pulsa ' + bold('"Terminal ⇥"') + '.');
  console.log('    • Inicia la CLI ejecutando ' + bold('claudtomachine') + ': la extensión se conectará sola sin copiar ningún token.');
  console.log('');
}
