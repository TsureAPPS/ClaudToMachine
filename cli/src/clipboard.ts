export async function copyToClipboard(text: string): Promise<boolean> {
  const candidates: Array<{ cmd: string[] }> =
    process.platform === 'win32'
      ? [{ cmd: ['clip.exe'] }]
      : process.platform === 'darwin'
        ? [{ cmd: ['pbcopy'] }]
        : [
            { cmd: ['wl-copy'] },
            { cmd: ['xclip', '-selection', 'clipboard'] },
            { cmd: ['xsel', '--clipboard', '--input'] },
          ];

  for (const candidate of candidates) {
    const bin = candidate.cmd[0];
    if (!bin || !Bun.which(bin)) continue;

    try {
      const proc = Bun.spawn(candidate.cmd, {
        stdin: 'pipe',
        stdout: 'ignore',
        stderr: 'ignore',
      });
      proc.stdin.write(text);
      proc.stdin.end();
      const exitCode = await proc.exited;
      if (exitCode === 0) return true;
    } catch {
      // Probar siguiente herramienta disponible
    }
  }

  return false;
}
