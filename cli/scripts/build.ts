import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import type { BunPlugin } from 'bun';
import { generateExtensionBundle } from './embed-extension.ts';

const reactDevtoolsStub: BunPlugin = {
  name: 'stub-react-devtools-core',
  setup(build) {
    build.onResolve({ filter: /^react-devtools-core$/ }, () => ({
      path: 'react-devtools-core',
      namespace: 'ctm-stub',
    }));
    build.onLoad({ filter: /.*/, namespace: 'ctm-stub' }, () => ({
      contents: 'export default { connectToDevTools() {} };',
      loader: 'js',
    }));
  },
};

type CompileTarget = 'bun-linux-x64' | 'bun-windows-x64' | 'local';

const arg = (process.argv[2] ?? 'local') as CompileTarget;
const cliRoot = resolve(import.meta.dir, '..');
const distDir = resolve(cliRoot, '..', 'dist');
mkdirSync(distDir, { recursive: true });

const entrypoint = resolve(cliRoot, 'src/index.tsx');

async function buildOne(target: CompileTarget): Promise<void> {
  const embedded = generateExtensionBundle();
  console.log(`✓ Extensión v${embedded.version} embebida (${embedded.fileCount} archivos)`);

  const outfile =
    target === 'bun-linux-x64'
      ? resolve(distDir, 'claudtomachine-linux-x86_64')
      : target === 'bun-windows-x64'
        ? resolve(distDir, 'claudtomachine-windows-x86_64.exe')
        : resolve(distDir, process.platform === 'win32' ? 'claudtomachine.exe' : 'claudtomachine');

  console.log(`→ Compilando ${target} -> ${outfile}`);

  const result = await Bun.build({
    entrypoints: [entrypoint],
    minify: true,
    plugins: [reactDevtoolsStub],
    compile:
      target === 'local'
        ? { outfile }
        : {
            target,
            outfile,
          },
  });

  if (!result.success) {
    for (const log of result.logs) {
      console.error(log);
    }
    process.exit(1);
  }

  console.log(`✓ Generado: ${outfile}`);
}

await buildOne(arg);
