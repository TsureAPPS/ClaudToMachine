import React, { useEffect, useState } from 'react';
import { Box, Text, useApp, useInput } from 'ink';
import { copyToClipboard } from './clipboard.ts';
import {
  installExtensionToUserDir,
  openDirectoryInExplorer,
  type ExtensionInstallResult,
} from './extension-installer.ts';
import type { BridgeController } from './server.ts';
import { APP_NAME, APP_VERSION, type BridgeSnapshot, type CommandJob } from './types.ts';

interface AppProps {
  controller: BridgeController;
}

function formatTime(iso: string): string {
  try {
    return new Date(iso).toLocaleTimeString('es-ES', { hour12: false });
  } catch {
    return '--:--:--';
  }
}

function truncateLine(text: string, maxLen = 78): string {
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

function getStatusBadge(job: CommandJob): { symbol: string; color: string; label: string } {
  switch (job.status) {
    case 'pending_approval':
      return { symbol: '?', color: 'yellow', label: 'PEND' };
    case 'running':
      return { symbol: '*', color: 'cyan', label: 'RUN ' };
    case 'completed':
      return { symbol: '✓', color: 'green', label: 'OK  ' };
    case 'rejected':
      return { symbol: '⊘', color: 'magenta', label: 'RECH' };
    case 'failed':
      return { symbol: '✗', color: 'red', label: 'ERR ' };
  }
}

export function ClaudToMachineApp({ controller }: AppProps): React.ReactElement {
  const { exit } = useApp();
  const [snapshot, setSnapshot] = useState<BridgeSnapshot>(() => controller.getSnapshot());
  const [notice, setNotice] = useState<string>('Esperando conexión desde la extensión de Chrome...');
  const [extensionGuide, setExtensionGuide] = useState<ExtensionInstallResult | null>(null);

  useEffect(() => {
    return controller.subscribe((next) => {
      setSnapshot(next);
    });
  }, [controller]);

  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      controller.stop();
      exit();
      return;
    }

    if (extensionGuide) {
      if (key.escape || input.toLowerCase() === 'e' || input.toLowerCase() === 'b') {
        setExtensionGuide(null);
        setNotice('De vuelta en el monitor del servidor.');
        return;
      }
      if (input.toLowerCase() === 'q') {
        controller.stop();
        exit();
        return;
      }
      if (input.toLowerCase() === 'c') {
        void copyToClipboard(extensionGuide.dir).then((ok) => {
          setNotice(ok ? 'Ruta de la extensión copiada al portapapeles.' : 'No se pudo copiar la ruta.');
        });
        return;
      }
      if (input.toLowerCase() === 'u') {
        void copyToClipboard('chrome://extensions').then((ok) => {
          setNotice(ok ? 'URL "chrome://extensions" copiada al portapapeles.' : 'No se pudo copiar la URL.');
        });
        return;
      }
      if (input.toLowerCase() === 'o') {
        const opened = openDirectoryInExplorer(extensionGuide.dir);
        setNotice(
          opened
            ? 'Carpeta abierta en el explorador de archivos.'
            : 'No se pudo abrir el explorador automáticamente; usa la ruta mostrada.',
        );
      }
      return;
    }

    const currentPending = snapshot.pendingJobs[0];

    if (currentPending) {
      if (input.toLowerCase() === 'y' || key.return) {
        controller.approveJob(currentPending.id);
        setNotice(`Aprobado: ${truncateLine(currentPending.command, 55)}`);
        return;
      }
      if (input.toLowerCase() === 'n' || key.escape) {
        controller.rejectJob(currentPending.id);
        setNotice(`Rechazado: ${truncateLine(currentPending.command, 55)}`);
        return;
      }
    }

    if (input.toLowerCase() === 'q') {
      controller.stop();
      exit();
      return;
    }

    if (input.toLowerCase() === 'e') {
      setNotice('Extrayendo extensión de Chrome...');
      void installExtensionToUserDir({ copyPath: true })
        .then((res) => {
          setExtensionGuide(res);
          setNotice(
            res.copiedPath
              ? `Extensión v${res.version} lista y ruta copiada al portapapeles.`
              : `Extensión v${res.version} extraída en ${res.dir}.`,
          );
        })
        .catch((err) => {
          const msg = err instanceof Error ? err.message : String(err);
          setNotice(`Error al extraer la extensión: ${msg}`);
        });
      return;
    }

    if (input.toLowerCase() === 'a') {
      const nextAuto = controller.toggleAutoApprove();
      setNotice(
        nextAuto
          ? 'Modo AUTO activado: los comandos se ejecutarán sin confirmación.'
          : 'Modo CONFIRMAR activado: se pedirá aprobación antes de ejecutar.',
      );
      return;
    }

    if (input.toLowerCase() === 'c') {
      void copyToClipboard(snapshot.token).then((ok) => {
        setNotice(
          ok
            ? 'Token copiado al portapapeles.'
            : 'No se encontró wl-copy/xclip/clip.exe; copia el token manualmente.',
        );
      });
      return;
    }

    if (input.toLowerCase() === 'l') {
      controller.clearHistory();
      setNotice('Historial limpiado.');
    }
  });

  if (extensionGuide) {
    return (
      <Box flexDirection="column" padding={1}>
        <Box borderStyle="round" borderColor="cyan" paddingX={1} flexDirection="column">
          <Box justifyContent="space-between">
            <Text bold color="cyan">
              Guía de instalación · Extensión Chrome (v{extensionGuide.version})
            </Text>
            <Text color="green">● Servidor activo :{snapshot.port}</Text>
          </Box>

          <Box marginTop={1} flexDirection="column">
            <Text color="green">
              ✓ {extensionGuide.mode === 'update' ? 'Archivos actualizados' : 'Extensión extraída'} ({extensionGuide.fileCount} archivos)
            </Text>
            <Text>
              <Text dimColor>Carpeta: </Text>
              <Text color="yellow" bold>
                {extensionGuide.dir}
              </Text>
            </Text>
            {extensionGuide.copiedPath ? (
              <Text color="green">✓ Ruta ya copiada al portapapeles (lista para Ctrl+V)</Text>
            ) : null}
          </Box>

          {extensionGuide.mode === 'update' ? (
            <Box marginTop={1} flexDirection="column">
              <Text bold color="yellow">
                Si ya la tenías instalada en Chrome (actualización rápida):
              </Text>
              <Text>  Abre chrome://extensions y pulsa Recargar (↻) en ClaudToMachine.</Text>
            </Box>
          ) : null}

          <Box marginTop={1} flexDirection="column">
            <Text bold>Paso 1 · Abrir página de extensiones</Text>
            <Text>  Abre Chrome/Chromium/Brave y entra a: <Text color="yellow" bold>chrome://extensions</Text></Text>

            <Text bold>Paso 2 · Activar Modo de desarrollador</Text>
            <Text>  Activa el interruptor "Modo de desarrollador" (esquina superior derecha).</Text>

            <Text bold>Paso 3 · Cargar la carpeta extraída</Text>
            <Text>  Pulsa "Cargar descomprimida" (arriba a la izquierda), pega la ruta (Ctrl+V)</Text>
            <Text>  y selecciona la carpeta mostrada arriba.</Text>

            <Text bold>Paso 4 · Abrir Terminal lateral en Claude</Text>
            <Text>  Abre https://claude.ai, haz clic en ClaudToMachine y pulsa "Terminal ⇥".</Text>
            <Text>  Se conectará automáticamente a este servidor sin copiar ningún token.</Text>
          </Box>
        </Box>

        <Box marginTop={1} flexDirection="column">
          <Text color="cyan">{notice}</Text>
          <Text dimColor>
            [c] Copiar ruta · [u] Copiar chrome://extensions · [o] Abrir carpeta · [Esc/e] Volver · [q] Salir
          </Text>
        </Box>
      </Box>
    );
  }

  const activePending = snapshot.pendingJobs[0];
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
    <Box flexDirection="column" padding={1}>
      <Box
        borderStyle="round"
        borderColor="cyan"
        paddingX={1}
        flexDirection="column"
      >
        <Box justifyContent="space-between">
          <Text bold color="cyan">
            {APP_NAME} v{APP_VERSION}
          </Text>
          <Box gap={2}>
            <Text color="green">● ACTIVO</Text>
            <Text color={snapshot.autoApprove ? 'green' : 'yellow'} bold>
              [{snapshot.autoApprove ? 'MODO AUTO' : 'MODO CONFIRMAR'}]
            </Text>
          </Box>
        </Box>

        <Box marginTop={1} flexDirection="column">
          <Text>
            <Text dimColor>Servidor: </Text>
            <Text color="white" bold>
              http://{snapshot.host}:{snapshot.port}
            </Text>
            <Text dimColor>   Shell: </Text>
            <Text>{snapshot.shell}</Text>
          </Text>
          <Text>
            <Text dimColor>Vínculo:  </Text>
            {snapshot.autoPair ? (
              <Text color="green">Auto-detección activa</Text>
            ) : (
              <Text color="yellow">Token manual (--strict-token)</Text>
            )}
            <Text dimColor>   Token: </Text>
            <Text color="yellow">{snapshot.token}</Text>
          </Text>
          <Text>
            <Text dimColor>Directorio: </Text>
            <Text>{snapshot.cwd}</Text>
          </Text>
          <Text>
            <Text dimColor>Extensión:  </Text>
            {snapshot.lastExtensionSeenAt ? (
              <Text color="green">
                Conectada{snapshot.pairedOrigin ? ' (auto-vinculada)' : ''} · {formatTime(snapshot.lastExtensionSeenAt)}
              </Text>
            ) : (
              <Text dimColor>Esperando detección desde Chrome...</Text>
            )}
            <Text dimColor>   Ejecutados: </Text>
            <Text bold>{snapshot.totalExecuted}</Text>
          </Text>
        </Box>
      </Box>

      {activePending ? (
        <Box
          marginTop={1}
          borderStyle="double"
          borderColor="yellow"
          paddingX={1}
          flexDirection="column"
        >
          <Text bold color="yellow">
            SOLICITUD PENDIENTE ({snapshot.pendingJobs.length} en cola)
          </Text>
          <Box marginTop={1} flexDirection="column">
            <Text>
              <Text dimColor>Comando: </Text>
              <Text color="white" bold>
                {activePending.command}
              </Text>
            </Text>
            <Text>
              <Text dimColor>CWD:     </Text>
              <Text>{activePending.cwd}</Text>
            </Text>
          </Box>
          <Box marginTop={1}>
            <Text color="green" bold>
              [y / Enter] Aprobar
            </Text>
            <Text>   </Text>
            <Text color="red" bold>
              [n / Esc] Rechazar
            </Text>
          </Box>
        </Box>
      ) : null}

      <Box
        marginTop={1}
        borderStyle="single"
        borderColor="gray"
        paddingX={1}
        flexDirection="column"
      >
        <Text bold>Historial reciente</Text>
        {snapshot.history.length === 0 ? (
          <Text dimColor>Aún no se han recibido comandos desde Chrome.</Text>
        ) : (
          snapshot.history.slice(0, 7).map((job) => {
            const badge = getStatusBadge(job);
            const meta =
              job.durationMs !== undefined
                ? `exit=${job.exitCode ?? '?'} · ${job.durationMs}ms`
                : job.status;
            return (
              <Box key={job.id} justifyContent="space-between">
                <Text>
                  <Text dimColor>{formatTime(job.createdAt)} </Text>
                  <Text color={badge.color} bold>
                    {badge.symbol} {badge.label}
                  </Text>
                  <Text> {truncateLine(job.command, 52)}</Text>
                </Text>
                <Text dimColor>{meta}</Text>
              </Box>
            );
          })
        )}
      </Box>

      {previewOutput && latestFinished ? (
        <Box
          marginTop={1}
          borderStyle="single"
          borderColor="gray"
          paddingX={1}
          flexDirection="column"
        >
          <Text dimColor>
            Última salida ({truncateLine(latestFinished.command, 45)}):
          </Text>
          <Text>{previewOutput}</Text>
        </Box>
      ) : null}

      <Box marginTop={1} flexDirection="column">
        <Text color="cyan">{notice}</Text>
        <Text dimColor>
          [a] Auto/Confirmar · [e] Instalar extensión · [c] Copiar token · [l] Limpiar · [q] Salir
        </Text>
      </Box>
    </Box>
  );
}
