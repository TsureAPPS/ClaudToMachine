import { chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export interface ActiveSessionInfo {
  host: string;
  port: number;
  token: string;
  cwd: string;
  pid: number;
  updatedAt: string;
}

export function getSessionFilePath(): string {
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
    return join(localAppData, 'ClaudToMachine', 'session.json');
  }
  const xdgData = process.env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
  return join(xdgData, 'claudtomachine', 'session.json');
}

export function writeActiveSession(info: Omit<ActiveSessionInfo, 'updatedAt'>): void {
  const filePath = getSessionFilePath();
  try {
    mkdirSync(dirname(filePath), { recursive: true });
    const payload: ActiveSessionInfo = {
      ...info,
      updatedAt: new Date().toISOString(),
    };
    writeFileSync(filePath, JSON.stringify(payload, null, 2), 'utf8');
    if (process.platform !== 'win32') {
      try {
        chmodSync(filePath, 0o600);
      } catch {
        // Ignorar si el FS no soporta chmod
      }
    }
  } catch {
    // No bloquear el arranque si falla la escritura de metadatos
  }
}

export function readActiveSession(): ActiveSessionInfo | null {
  const filePath = getSessionFilePath();
  if (!existsSync(filePath)) return null;
  try {
    const raw = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ActiveSessionInfo>;
    if (
      typeof raw.host === 'string' &&
      typeof raw.port === 'number' &&
      typeof raw.token === 'string' &&
      raw.token.length > 0
    ) {
      return {
        host: raw.host,
        port: raw.port,
        token: raw.token,
        cwd: typeof raw.cwd === 'string' ? raw.cwd : process.cwd(),
        pid: typeof raw.pid === 'number' ? raw.pid : 0,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : '',
      };
    }
  } catch {
    return null;
  }
  return null;
}

export function clearActiveSession(expectedPid?: number): void {
  const filePath = getSessionFilePath();
  if (!existsSync(filePath)) return;
  try {
    if (typeof expectedPid === 'number') {
      const current = readActiveSession();
      if (current && current.pid !== expectedPid) return;
    }
    unlinkSync(filePath);
  } catch {
    // Ignorar
  }
}
