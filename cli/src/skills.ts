import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, extname, join, relative, resolve } from 'node:path';
import type {
  HealthSkillSummary,
  InstalledSkill,
  SkillScope,
  SkillsSnapshot,
} from './types.ts';

const MAX_SKILL_READ_BYTES = 48 * 1024;
const MAX_SCAN_DEPTH = 4;

interface SkillsConfigFile {
  injectInPrompt: boolean;
  disabledSkills: string[];
  sources: Record<string, { source: string; installedAt: string }>;
}

export interface InstallSkillOptions {
  scope?: 'claudia' | 'project';
  skillFilter?: string;
}

export interface InstallSkillResult {
  ok: boolean;
  installed: InstalledSkill[];
  targetDir: string;
  error?: string;
}

export interface ReadSkillResult {
  ok: boolean;
  skill?: InstalledSkill;
  content?: string;
  truncated?: boolean;
  formattedForClaude?: string;
  error?: string;
}

export interface SkillsController {
  getSnapshot(): SkillsSnapshot;
  getHealthSkills(): { injectInPrompt: boolean; skills: HealthSkillSummary[] };
  reload(): SkillsSnapshot;
  setInjectInPrompt(enabled: boolean): SkillsSnapshot;
  toggleInjectInPrompt(): SkillsSnapshot;
  setSkillEnabled(idOrName: string, enabled: boolean): { ok: boolean; skill?: InstalledSkill; error?: string };
  toggleSkillEnabled(idOrName: string): { ok: boolean; skill?: InstalledSkill; error?: string };
  install(source: string, options?: InstallSkillOptions): Promise<InstallSkillResult>;
  initSkill(name: string, options?: { scope?: 'claudia' | 'project'; description?: string }): InstallSkillResult;
  remove(idOrName: string): { ok: boolean; removed?: InstalledSkill; error?: string };
  readSkill(idOrName: string): ReadSkillResult;
  subscribe(listener: (snapshot: SkillsSnapshot) => void): () => void;
}

export function getClaudiaDataDir(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'ClaudToMachine');
  }
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(xdgData, 'claudtomachine');
}

export function getClaudiaSkillsDir(): string {
  return join(getClaudiaDataDir(), 'skills');
}

export function getProjectSkillsDir(cwd: string): string {
  return join(resolve(cwd), '.agents', 'skills');
}

function getSkillsConfigPath(): string {
  return join(getClaudiaDataDir(), 'skills-config.json');
}

function loadSkillsConfig(): SkillsConfigFile {
  const filePath = getSkillsConfigPath();
  if (!existsSync(filePath)) {
    return { injectInPrompt: true, disabledSkills: [], sources: {} };
  }
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<SkillsConfigFile>;
    return {
      injectInPrompt: typeof raw.injectInPrompt === 'boolean' ? raw.injectInPrompt : true,
      disabledSkills: Array.isArray(raw.disabledSkills)
        ? raw.disabledSkills.filter((x): x is string => typeof x === 'string')
        : [],
      sources:
        raw.sources && typeof raw.sources === 'object'
          ? (raw.sources as Record<string, { source: string; installedAt: string }>)
          : {},
    };
  } catch {
    return { injectInPrompt: true, disabledSkills: [], sources: {} };
  }
}

function saveSkillsConfig(cfg: SkillsConfigFile): void {
  const filePath = getSkillsConfigPath();
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    writeFileSync(filePath, JSON.stringify(cfg, null, 2), 'utf8');
  } catch {
    // Ignorar errores de escritura no críticos
  }
}

export function slugifySkillName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'custom-skill';
}

function stripQuotes(val: string): string {
  const trimmed = val.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseSkillFrontmatter(markdown: string, fallbackName: string): {
  name: string;
  description: string;
} {
  const text = markdown.replace(/^\uFEFF/, '');
  let name = fallbackName;
  let description = '';

  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (fmMatch) {
    const fm = fmMatch[1] ?? '';
    const lines = fm.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      const nameMatch = line.match(/^\s*name\s*:\s*(.*)$/i);
      if (nameMatch && nameMatch[1]?.trim()) {
        name = stripQuotes(nameMatch[1]);
        continue;
      }
      const descMatch = line.match(/^\s*description\s*:\s*(.*)$/i);
      if (descMatch) {
        const inlineVal = (descMatch[1] ?? '').trim();
        if (inlineVal === '|' || inlineVal === '>' || inlineVal === '|-' || inlineVal === '>-') {
          const blockLines: string[] = [];
          for (let j = i + 1; j < lines.length; j += 1) {
            const sub = lines[j] ?? '';
            if (/^\s+/.test(sub) || sub.trim() === '') {
              blockLines.push(sub.trim());
              i = j;
            } else {
              break;
            }
          }
          description = blockLines.join(' ').replace(/\s+/g, ' ').trim();
        } else if (inlineVal) {
          description = stripQuotes(inlineVal);
        }
      }
    }
  }

  if (!description) {
    const body = fmMatch ? text.slice(fmMatch[0].length) : text;
    for (const rawLine of body.split(/\r?\n/)) {
      const t = rawLine.trim();
      if (!t || t.startsWith('#') || t.startsWith('```') || t.startsWith('---')) continue;
      description = t.replace(/\s+/g, ' ').slice(0, 220);
      break;
    }
  }

  if (!description) {
    description = `Skill local (${name})`;
  }

  return {
    name: name.trim() || fallbackName,
    description: description.slice(0, 280),
  };
}

function listExtraFiles(skillDir: string): string[] {
  const results: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 3 || results.length >= 25) return;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === '.git' || entry.name === 'node_modules' || entry.name === '.DS_Store') continue;
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full, depth + 1);
      } else if (entry.isFile()) {
        const rel = relative(skillDir, full).replace(/\\/g, '/');
        if (rel.toLowerCase() !== 'skill.md') {
          results.push(rel);
        }
      }
      if (results.length >= 25) break;
    }
  };
  walk(skillDir, 0);
  return results;
}

function findSkillMdInDir(dir: string): string | null {
  const candidates = ['SKILL.md', 'skill.md'];
  for (const c of candidates) {
    const p = join(dir, c);
    if (existsSync(p)) {
      try {
        if (statSync(p).isFile()) return p;
      } catch {
        // Ignorar
      }
    }
  }
  return null;
}

function scanSkillsDirectory(
  rootDir: string,
  scope: SkillScope,
  removable: boolean,
  cfg: SkillsConfigFile,
): InstalledSkill[] {
  if (!existsSync(rootDir)) return [];
  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found: InstalledSkill[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
    if (entry.name.startsWith('.')) continue;

    const dirPath = join(rootDir, entry.name);
    const skillFile = findSkillMdInDir(dirPath);
    if (!skillFile) continue;

    let content = '';
    try {
      content = readFileSync(skillFile, 'utf8');
    } catch {
      continue;
    }

    const id = slugifySkillName(entry.name);
    const meta = parseSkillFrontmatter(content, entry.name);
    const isDisabled =
      cfg.disabledSkills.includes(id) || cfg.disabledSkills.includes(meta.name.toLowerCase());
    const sourceMeta = cfg.sources[id];

    found.push({
      id,
      name: meta.name,
      description: meta.description,
      filePath: skillFile,
      dirPath,
      scope,
      enabled: !isDisabled,
      removable,
      source: sourceMeta?.source,
      installedAt: sourceMeta?.installedAt,
      extraFiles: listExtraFiles(dirPath),
    });
  }

  return found;
}

function discoverAllSkills(cwd: string, cfg: SkillsConfigFile): InstalledSkill[] {
  const resolvedCwd = resolve(cwd);
  const home = homedir();
  const claudiaDir = getClaudiaSkillsDir();

  const roots: Array<{ dir: string; scope: SkillScope; removable: boolean }> = [
    { dir: join(resolvedCwd, '.claudia', 'skills'), scope: 'project', removable: true },
    { dir: join(resolvedCwd, '.agents', 'skills'), scope: 'project', removable: true },
    { dir: join(resolvedCwd, '.claude', 'skills'), scope: 'project', removable: true },
    { dir: claudiaDir, scope: 'claudia', removable: true },
    { dir: join(home, '.agents', 'skills'), scope: 'global', removable: false },
    { dir: join(home, '.claude', 'skills'), scope: 'global', removable: false },
  ];

  const byKey = new Map<string, InstalledSkill>();
  const seenDirs = new Set<string>();

  for (const root of roots) {
    const normRoot = resolve(root.dir);
    if (seenDirs.has(normRoot)) continue;
    seenDirs.add(normRoot);

    const items = scanSkillsDirectory(normRoot, root.scope, root.removable, cfg);
    for (const item of items) {
      const key = item.id.toLowerCase();
      if (!byKey.has(key)) {
        byKey.set(key, item);
      }
    }
  }

  return Array.from(byKey.values()).sort((a, b) => a.name.localeCompare(b.name));
}

function findSkillFoldersRecursively(rootDir: string, depth = 0): string[] {
  if (depth > MAX_SCAN_DEPTH) return [];
  const direct = findSkillMdInDir(rootDir);
  if (direct) return [rootDir];

  let entries;
  try {
    entries = readdirSync(rootDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const found: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (
      entry.name === '.git' ||
      entry.name === 'node_modules' ||
      entry.name === 'dist' ||
      entry.name === 'build'
    ) {
      continue;
    }
    found.push(...findSkillFoldersRecursively(join(rootDir, entry.name), depth + 1));
  }
  return found;
}

function normalizeUserInstallInput(raw: string): { cleanedSource: string; skillFilter?: string } {
  let text = raw.trim();
  // Permite pegar comandos como: npx skills add owner/repo --skill foo
  text = text
    .replace(/^(?:npx|bunx|pnpm\s+dlx)\s+(?:skills|add-skill)\s+(?:add|install)\s+/i, '')
    .replace(/^claudia\s+skills?\s+(?:add|install)\s+/i, '')
    .trim();

  let skillFilter: string | undefined;
  const skillFlagMatch = text.match(/(?:^|\s)(?:--skill|-s)\s+([^\s]+)/);
  if (skillFlagMatch) {
    skillFilter = stripQuotes(skillFlagMatch[1] ?? '');
    text = text.replace(skillFlagMatch[0], ' ').trim();
  }

  // Limpia flags sueltos tipo -y / --global
  text = text.replace(/(?:^|\s)(?:-y|--yes|-g|--global|--project)\b/g, ' ').trim();
  text = stripQuotes(text);

  // Soporta sintaxis owner/repo@skill-name
  const atMatch = text.match(/^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)@([A-Za-z0-9_.-]+)$/);
  if (atMatch) {
    text = atMatch[1] ?? text;
    if (!skillFilter) skillFilter = atMatch[2];
  }

  return { cleanedSource: text, skillFilter };
}

interface ParsedRemoteSource {
  kind: 'raw_md' | 'github_repo' | 'git_url';
  url: string;
  owner?: string;
  repo?: string;
  ref?: string;
  subpath?: string;
  skillFilter?: string;
}

function parseRemoteSource(source: string): ParsedRemoteSource | null {
  // 1) https://skills.sh/<owner>/<repo>/<skill>
  const skillsShMatch = source.match(
    /^https?:\/\/(?:www\.)?skills\.sh\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/([A-Za-z0-9_.-]+))?\/?$/i,
  );
  if (skillsShMatch) {
    const owner = skillsShMatch[1]!;
    const repo = skillsShMatch[2]!;
    const skillFilter = skillsShMatch[3];
    return {
      kind: 'github_repo',
      url: `https://github.com/${owner}/${repo}.git`,
      owner,
      repo,
      skillFilter,
    };
  }

  // 2) GitHub blob URL -> raw markdown
  const ghBlobMatch = source.match(
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/blob\/([^/]+)\/(.+\.md)$/i,
  );
  if (ghBlobMatch) {
    const [, owner, repo, ref, path] = ghBlobMatch;
    return {
      kind: 'raw_md',
      url: `https://raw.githubusercontent.com/${owner}/${repo}/${ref}/${path}`,
      owner,
      repo,
      ref,
      subpath: path,
    };
  }

  // 3) Direct raw markdown URL
  if (/^https?:\/\/.+\.md(?:\?.*)?$/i.test(source)) {
    return { kind: 'raw_md', url: source };
  }

  // 4) GitHub tree URL: https://github.com/owner/repo/tree/branch/path/to/skill
  const ghTreeMatch = source.match(
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/tree\/([^/]+)(?:\/(.+))?\/?$/i,
  );
  if (ghTreeMatch) {
    const [, owner, repo, ref, subpath] = ghTreeMatch;
    return {
      kind: 'github_repo',
      url: `https://github.com/${owner}/${repo}.git`,
      owner,
      repo,
      ref,
      subpath: subpath?.replace(/\/+$/, ''),
    };
  }

  // 5) GitHub repo URL: https://github.com/owner/repo(.git)
  const ghRepoMatch = source.match(
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
  );
  if (ghRepoMatch) {
    const [, owner, repo] = ghRepoMatch;
    return {
      kind: 'github_repo',
      url: `https://github.com/${owner}/${repo}.git`,
      owner,
      repo,
    };
  }

  // 6) Shorthand owner/repo(/subpath)
  if (!source.startsWith('.') && !source.startsWith('/') && !/^[A-Za-z]:[\\/]/.test(source)) {
    const shorthandMatch = source.match(
      /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)(?:\/(.+))?$/,
    );
    if (shorthandMatch) {
      const [, owner, repo, subpath] = shorthandMatch;
      return {
        kind: 'github_repo',
        url: `https://github.com/${owner}/${repo}.git`,
        owner,
        repo,
        subpath: subpath?.replace(/\/+$/, ''),
      };
    }
  }

  // 7) Any other git URL
  if (/^(?:https?:\/\/.+\.git|git@.+:.+)$/i.test(source)) {
    return { kind: 'git_url', url: source };
  }

  return null;
}

async function cloneRepoToTemp(url: string, ref?: string): Promise<string | null> {
  const gitBin = Bun.which('git');
  if (!gitBin) return null;

  const tmpRoot = mkdtempSync(join(tmpdir(), 'claudia-skill-'));
  const args = [gitBin, 'clone', '--depth', '1'];
  if (ref) {
    args.push('--branch', ref);
  }
  args.push(url, tmpRoot);

  const proc = Bun.spawn(args, {
    stdout: 'pipe',
    stderr: 'pipe',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
  const exitCode = await proc.exited;
  if (exitCode !== 0) {
    rmSync(tmpRoot, { recursive: true, force: true });
    return null;
  }
  return tmpRoot;
}

interface GitHubContentItem {
  type: 'file' | 'dir';
  name: string;
  path: string;
  download_url: string | null;
}

async function downloadGitHubDirViaApi(
  owner: string,
  repo: string,
  subpath: string,
  destDir: string,
  ref?: string,
  depth = 0,
): Promise<boolean> {
  if (depth > 3) return false;
  const cleanPath = subpath.replace(/^\/+|\/+$/g, '');
  const refQuery = ref ? `?ref=${encodeURIComponent(ref)}` : '';
  const apiUrl = `https://api.github.com/repos/${owner}/${repo}/contents/${cleanPath}${refQuery}`;

  const res = await fetch(apiUrl, {
    headers: {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'ClaudToMachine-Skills',
    },
  });
  if (!res.ok) return false;

  const data = (await res.json()) as GitHubContentItem | GitHubContentItem[];
  const items = Array.isArray(data) ? data : [data];
  mkdirSync(destDir, { recursive: true });

  for (const item of items) {
    if (item.type === 'file' && item.download_url) {
      const fileRes = await fetch(item.download_url, {
        headers: { 'User-Agent': 'ClaudToMachine-Skills' },
      });
      if (fileRes.ok) {
        const buf = new Uint8Array(await fileRes.arrayBuffer());
        writeFileSync(join(destDir, item.name), buf);
      }
    } else if (item.type === 'dir') {
      if (item.name === '.git' || item.name === 'node_modules') continue;
      await downloadGitHubDirViaApi(
        owner,
        repo,
        item.path,
        join(destDir, item.name),
        ref,
        depth + 1,
      );
    }
  }
  return true;
}

function copySkillFolderToTarget(
  srcSkillDir: string,
  targetSkillsRoot: string,
  sourceLabel: string,
  cfg: SkillsConfigFile,
): string {
  const skillFile = findSkillMdInDir(srcSkillDir);
  if (!skillFile) {
    throw new Error(`No se encontró SKILL.md en ${srcSkillDir}`);
  }
  const content = readFileSync(skillFile, 'utf8');
  const fallbackName = basename(srcSkillDir);
  const meta = parseSkillFrontmatter(content, fallbackName);
  const slug = slugifySkillName(meta.name || fallbackName);
  const destDir = join(targetSkillsRoot, slug);

  mkdirSync(targetSkillsRoot, { recursive: true });
  if (resolve(srcSkillDir) !== resolve(destDir)) {
    rmSync(destDir, { recursive: true, force: true });
    cpSync(srcSkillDir, destDir, {
      recursive: true,
      filter: (src) => {
        const name = basename(src);
        return name !== '.git' && name !== 'node_modules' && name !== '.DS_Store';
      },
    });
  }

  // Asegura nombre estándar SKILL.md en destino
  const destLower = join(destDir, 'skill.md');
  const destUpper = join(destDir, 'SKILL.md');
  if (existsSync(destLower) && !existsSync(destUpper)) {
    writeFileSync(destUpper, readFileSync(destLower, 'utf8'), 'utf8');
    rmSync(destLower, { force: true });
  }

  cfg.sources[slug] = {
    source: sourceLabel,
    installedAt: new Date().toISOString(),
  };
  cfg.disabledSkills = cfg.disabledSkills.filter(
    (item) => item !== slug && item !== meta.name.toLowerCase(),
  );
  return slug;
}

function installMarkdownTextAsSkill(
  markdown: string,
  fallbackName: string,
  targetSkillsRoot: string,
  sourceLabel: string,
  cfg: SkillsConfigFile,
): string {
  const meta = parseSkillFrontmatter(markdown, fallbackName);
  const slug = slugifySkillName(meta.name || fallbackName);
  const destDir = join(targetSkillsRoot, slug);
  mkdirSync(destDir, { recursive: true });

  const finalContent = /^---\r?\n/.test(markdown.replace(/^\uFEFF/, ''))
    ? markdown
    : `---\nname: ${slug}\ndescription: ${meta.description.replace(/\r?\n/g, ' ')}\n---\n\n${markdown}`;

  writeFileSync(join(destDir, 'SKILL.md'), finalContent, 'utf8');

  cfg.sources[slug] = {
    source: sourceLabel,
    installedAt: new Date().toISOString(),
  };
  cfg.disabledSkills = cfg.disabledSkills.filter(
    (item) => item !== slug && item !== meta.name.toLowerCase(),
  );
  return slug;
}

export function createSkillsManager(cwd: string): SkillsController {
  const resolvedCwd = resolve(cwd);
  const listeners = new Set<(snapshot: SkillsSnapshot) => void>();
  let config = loadSkillsConfig();
  let skills = discoverAllSkills(resolvedCwd, config);

  function getSnapshot(): SkillsSnapshot {
    const enabledCount = skills.filter((s) => s.enabled).length;
    return {
      injectInPrompt: config.injectInPrompt,
      skillsDir: getClaudiaSkillsDir(),
      projectSkillsDir: getProjectSkillsDir(resolvedCwd),
      skills: skills.map((s) => ({ ...s, extraFiles: [...s.extraFiles] })),
      enabledCount,
    };
  }

  function emit(): void {
    const snap = getSnapshot();
    for (const listener of listeners) {
      listener(snap);
    }
  }

  function reload(): SkillsSnapshot {
    config = loadSkillsConfig();
    skills = discoverAllSkills(resolvedCwd, config);
    emit();
    return getSnapshot();
  }

  function findSkill(idOrName: string): InstalledSkill | null {
    const q = idOrName.trim().toLowerCase();
    if (!q) return null;
    const slugQ = slugifySkillName(q);
    return (
      skills.find((s) => s.id.toLowerCase() === q) ||
      skills.find((s) => s.name.toLowerCase() === q) ||
      skills.find((s) => slugifySkillName(s.name) === slugQ) ||
      null
    );
  }

  function setInjectInPrompt(enabled: boolean): SkillsSnapshot {
    config.injectInPrompt = Boolean(enabled);
    saveSkillsConfig(config);
    emit();
    return getSnapshot();
  }

  function setSkillEnabled(
    idOrName: string,
    enabled: boolean,
  ): { ok: boolean; skill?: InstalledSkill; error?: string } {
    const target = findSkill(idOrName);
    if (!target) {
      return { ok: false, error: `Skill no encontrada: ${idOrName}` };
    }
    const idKey = target.id.toLowerCase();
    const nameKey = target.name.toLowerCase();
    if (enabled) {
      config.disabledSkills = config.disabledSkills.filter(
        (x) => x.toLowerCase() !== idKey && x.toLowerCase() !== nameKey,
      );
    } else if (!config.disabledSkills.includes(idKey)) {
      config.disabledSkills.push(idKey);
    }
    saveSkillsConfig(config);
    skills = discoverAllSkills(resolvedCwd, config);
    emit();
    const updated = findSkill(target.id) ?? target;
    return { ok: true, skill: updated };
  }

  async function install(
    rawSource: string,
    options: InstallSkillOptions = {},
  ): Promise<InstallSkillResult> {
    const targetDir =
      options.scope === 'project' ? getProjectSkillsDir(resolvedCwd) : getClaudiaSkillsDir();
    const { cleanedSource, skillFilter: parsedFilter } = normalizeUserInstallInput(rawSource);
    const skillFilter = (options.skillFilter || parsedFilter || '').trim().toLowerCase();

    if (!cleanedSource) {
      return {
        ok: false,
        installed: [],
        targetDir,
        error: 'Indica una ruta local, un repo GitHub (owner/repo) o una URL a SKILL.md.',
      };
    }

    const installedSlugs: string[] = [];
    let tmpDirToClean: string | null = null;

    try {
      // 1) Comprobar ruta local (absoluta, relativa o con ~)
      const expandedLocal = cleanedSource.startsWith('~/')
        ? join(homedir(), cleanedSource.slice(2))
        : cleanedSource;
      const resolvedLocal = resolve(resolvedCwd, expandedLocal);

      if (existsSync(resolvedLocal)) {
        const st = statSync(resolvedLocal);
        if (st.isFile()) {
          const md = readFileSync(resolvedLocal, 'utf8');
          const base = basename(resolvedLocal, extname(resolvedLocal));
          const fallback = base.toLowerCase() === 'skill' ? basename(dirname(resolvedLocal)) : base;
          const slug = installMarkdownTextAsSkill(md, fallback, targetDir, resolvedLocal, config);
          installedSlugs.push(slug);
        } else if (st.isDirectory()) {
          let folders = findSkillFoldersRecursively(resolvedLocal);
          if (skillFilter) {
            folders = folders.filter((dir) => {
              const folderSlug = slugifySkillName(basename(dir));
              const skillFile = findSkillMdInDir(dir);
              const metaName = skillFile
                ? slugifySkillName(parseSkillFrontmatter(readFileSync(skillFile, 'utf8'), basename(dir)).name)
                : folderSlug;
              return folderSlug === skillFilter || metaName === skillFilter || basename(dir).toLowerCase() === skillFilter;
            });
          }
          if (folders.length === 0) {
            return {
              ok: false,
              installed: [],
              targetDir,
              error: skillFilter
                ? `No se encontró la skill "${skillFilter}" dentro de ${resolvedLocal}.`
                : `No se encontró ningún archivo SKILL.md dentro de ${resolvedLocal}.`,
            };
          }
          for (const folder of folders) {
            installedSlugs.push(copySkillFolderToTarget(folder, targetDir, resolvedLocal, config));
          }
        }
      } else {
        // 2) Fuente remota (URL raw, GitHub repo/tree, skills.sh, shorthand owner/repo)
        const parsed = parseRemoteSource(cleanedSource);
        if (!parsed) {
          return {
            ok: false,
            installed: [],
            targetDir,
            error: `Ruta no encontrada y fuente remota no reconocida: ${cleanedSource}`,
          };
        }
        const effectiveFilter = skillFilter || (parsed.skillFilter || '').toLowerCase();

        if (parsed.kind === 'raw_md') {
          const res = await fetch(parsed.url, {
            headers: { 'User-Agent': 'ClaudToMachine-Skills' },
          });
          if (!res.ok) {
            return {
              ok: false,
              installed: [],
              targetDir,
              error: `No se pudo descargar ${parsed.url} (HTTP ${res.status}).`,
            };
          }
          const md = await res.text();
          const urlParts = new URL(parsed.url).pathname.split('/').filter(Boolean);
          const fileName = urlParts[urlParts.length - 1] || 'skill.md';
          const parentName = urlParts[urlParts.length - 2] || 'remote-skill';
          const fallback =
            fileName.toLowerCase() === 'skill.md'
              ? parentName
              : basename(fileName, extname(fileName));
          installedSlugs.push(
            installMarkdownTextAsSkill(md, fallback, targetDir, parsed.url, config),
          );
        } else {
          // Clonar con git o usar GitHub Contents API como fallback
          tmpDirToClean = await cloneRepoToTemp(parsed.url, parsed.ref);

          if (!tmpDirToClean && parsed.kind === 'github_repo' && parsed.owner && parsed.repo) {
            tmpDirToClean = mkdtempSync(join(tmpdir(), 'claudia-skill-api-'));
            const okApi = await downloadGitHubDirViaApi(
              parsed.owner,
              parsed.repo,
              parsed.subpath || '',
              tmpDirToClean,
              parsed.ref,
            );
            if (!okApi) {
              return {
                ok: false,
                installed: [],
                targetDir,
                error: `No se pudo descargar el repositorio ${parsed.owner}/${parsed.repo}. Verifica el nombre o tu conexión.`,
              };
            }
          }

          if (!tmpDirToClean) {
            return {
              ok: false,
              installed: [],
              targetDir,
              error: `No se pudo clonar ${parsed.url} (asegúrate de tener git instalado o usar una URL raw de SKILL.md).`,
            };
          }

          const scanBase =
            parsed.subpath && existsSync(join(tmpDirToClean, parsed.subpath))
              ? join(tmpDirToClean, parsed.subpath)
              : tmpDirToClean;

          let folders = findSkillFoldersRecursively(scanBase);
          if (effectiveFilter) {
            folders = folders.filter((dir) => {
              const folderSlug = slugifySkillName(basename(dir));
              const skillFile = findSkillMdInDir(dir);
              const metaName = skillFile
                ? slugifySkillName(parseSkillFrontmatter(readFileSync(skillFile, 'utf8'), basename(dir)).name)
                : folderSlug;
              return (
                folderSlug === effectiveFilter ||
                metaName === effectiveFilter ||
                basename(dir).toLowerCase() === effectiveFilter
              );
            });
          }

          if (folders.length === 0) {
            return {
              ok: false,
              installed: [],
              targetDir,
              error: effectiveFilter
                ? `No se encontró la skill "${effectiveFilter}" en ${cleanedSource}.`
                : `El repositorio ${cleanedSource} no contiene archivos SKILL.md.`,
            };
          }

          for (const folder of folders) {
            installedSlugs.push(copySkillFolderToTarget(folder, targetDir, cleanedSource, config));
          }
        }
      }

      saveSkillsConfig(config);
      skills = discoverAllSkills(resolvedCwd, config);
      emit();

      const installed = installedSlugs
        .map((slug) => findSkill(slug))
        .filter((s): s is InstalledSkill => s !== null);

      return {
        ok: true,
        installed,
        targetDir,
      };
    } catch (err) {
      return {
        ok: false,
        installed: [],
        targetDir,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      if (tmpDirToClean) {
        try {
          rmSync(tmpDirToClean, { recursive: true, force: true });
        } catch {
          // Ignorar
        }
      }
    }
  }

  function initSkill(
    rawName: string,
    options: { scope?: 'claudia' | 'project'; description?: string } = {},
  ): InstallSkillResult {
    const targetDir =
      options.scope === 'project' ? getProjectSkillsDir(resolvedCwd) : getClaudiaSkillsDir();
    const slug = slugifySkillName(rawName);
    const description =
      options.description?.trim() ||
      `Instrucciones y flujo de trabajo para ${slug}. Activa esta skill cuando el usuario trabaje en tareas relacionadas con ${slug}.`;

    const template = [
      '---',
      `name: ${slug}`,
      `description: ${description}`,
      '---',
      '',
      `# ${slug}`,
      '',
      '## Cuándo usar esta skill',
      `- Cuando el usuario pida tareas relacionadas con ${slug}.`,
      '',
      '## Instrucciones',
      '1. Describe aquí los pasos concretos, convenciones o comandos que debe seguir Claude.',
      '2. Puedes añadir archivos de referencia o scripts dentro de esta misma carpeta.',
      '',
    ].join('\n');

    try {
      installMarkdownTextAsSkill(template, slug, targetDir, 'local-init', config);
      saveSkillsConfig(config);
      skills = discoverAllSkills(resolvedCwd, config);
      emit();
      const created = findSkill(slug);
      return {
        ok: true,
        installed: created ? [created] : [],
        targetDir,
      };
    } catch (err) {
      return {
        ok: false,
        installed: [],
        targetDir,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function remove(idOrName: string): { ok: boolean; removed?: InstalledSkill; error?: string } {
    const target = findSkill(idOrName);
    if (!target) {
      return { ok: false, error: `Skill no encontrada: ${idOrName}` };
    }
    if (!target.removable) {
      return {
        ok: false,
        error: `La skill "${target.name}" es global externa (${target.dirPath}). Puedes desactivarla en lugar de borrarla.`,
      };
    }
    try {
      rmSync(target.dirPath, { recursive: true, force: true });
      delete config.sources[target.id];
      config.disabledSkills = config.disabledSkills.filter(
        (x) => x.toLowerCase() !== target.id.toLowerCase() && x.toLowerCase() !== target.name.toLowerCase(),
      );
      saveSkillsConfig(config);
      skills = discoverAllSkills(resolvedCwd, config);
      emit();
      return { ok: true, removed: target };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  function readSkill(idOrName: string): ReadSkillResult {
    // Recarga ligera para reflejar ediciones manuales recientes en SKILL.md
    skills = discoverAllSkills(resolvedCwd, config);
    const target = findSkill(idOrName);
    if (!target) {
      const available = skills
        .filter((s) => s.enabled)
        .map((s) => s.name)
        .join(', ');
      return {
        ok: false,
        error: `Skill no encontrada: "${idOrName}".${available ? ` Disponibles: ${available}` : ''}`,
      };
    }

    try {
      const rawBuf = readFileSync(target.filePath);
      const truncated = rawBuf.byteLength > MAX_SKILL_READ_BYTES;
      const content = truncated
        ? `${rawBuf.subarray(0, MAX_SKILL_READ_BYTES).toString('utf8')}\n\n[... contenido truncado a ${MAX_SKILL_READ_BYTES} bytes ...]`
        : rawBuf.toString('utf8');

      const parts = [
        `Skill cargada: ${target.name} (${target.filePath})`,
        '',
        content.trim(),
      ];

      if (target.extraFiles.length > 0) {
        parts.push(
          '',
          `Archivos auxiliares en ${target.dirPath}:`,
          ...target.extraFiles.map((rel) => `- ${rel}`),
        );
      }

      return {
        ok: true,
        skill: target,
        content,
        truncated,
        formattedForClaude: parts.join('\n'),
      };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  return {
    getSnapshot,
    getHealthSkills() {
      const enabled = skills
        .filter((s) => s.enabled)
        .map((s) => ({
          name: s.name,
          description: s.description,
          path: s.filePath,
          scope: s.scope,
        }));
      return {
        injectInPrompt: config.injectInPrompt,
        skills: enabled,
      };
    },
    reload,
    setInjectInPrompt,
    toggleInjectInPrompt() {
      return setInjectInPrompt(!config.injectInPrompt);
    },
    setSkillEnabled,
    toggleSkillEnabled(idOrName: string) {
      const target = findSkill(idOrName);
      if (!target) {
        return { ok: false, error: `Skill no encontrada: ${idOrName}` };
      }
      return setSkillEnabled(target.id, !target.enabled);
    },
    install,
    initSkill,
    remove,
    readSkill,
    subscribe(listener) {
      listeners.add(listener);
      listener(getSnapshot());
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
