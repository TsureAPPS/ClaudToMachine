import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

const cliRoot = resolve(import.meta.dir, '..');
const extensionDir = resolve(cliRoot, '..', 'extension');
const outputPath = resolve(cliRoot, 'src', 'extension-bundle.generated.ts');

function walkFiles(dir: string, acc: string[] = []): string[] {
  const entries = readdirSync(dir).sort();
  for (const name of entries) {
    if (name.startsWith('.')) continue;
    const full = join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      walkFiles(full, acc);
    } else if (st.isFile()) {
      acc.push(full);
    }
  }
  return acc;
}

export function generateExtensionBundle(): { version: string; fileCount: number; outputPath: string } {
  const manifestPath = join(extensionDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: string };
  const version = manifest.version || '0.0.0';

  const files = walkFiles(extensionDir);
  const record: Record<string, string> = {};

  for (const absPath of files) {
    const rel = relative(extensionDir, absPath).split('\\').join('/');
    record[rel] = readFileSync(absPath).toString('base64');
  }

  const lines = [
    '// Archivo generado automáticamente por cli/scripts/embed-extension.ts — no editar manualmente.',
    `export const EMBEDDED_EXTENSION_VERSION = ${JSON.stringify(version)};`,
    `export const EMBEDDED_EXTENSION_FILES: Record<string, string> = ${JSON.stringify(record, null, 2)};`,
    '',
  ];

  writeFileSync(outputPath, lines.join('\n'), 'utf8');
  return { version, fileCount: files.length, outputPath };
}

if (import.meta.main) {
  const res = generateExtensionBundle();
  console.log(`✓ Extensión v${res.version} embebida (${res.fileCount} archivos) -> ${res.outputPath}`);
}
