# ClaudToMachine

Puente local entre una extensión de Chrome y una CLI interactiva (Bun + React Ink) para ejecutar comandos sugeridos en chats de Claude y devolver la salida directamente al portapapeles y al navegador, sin copiar y pegar manualmente.

- **Sitio web y documentación:** https://tsureapps.github.io/ClaudToMachine/
- **Releases y descargas:** https://github.com/TsureAPPS/ClaudToMachine/releases/latest
- **Catálogo TsureAPPS:** https://tsureapps.github.io/.github/

## Arquitectura

```text
ClaudToMachine/
├── cli/                 # CLI autocontenida (Bun + TypeScript + React Ink) con servidor local en puerto alto
├── extension/           # Extensión de Chrome (Manifest V3) — consola de pruebas + base de integración
├── docs/                # Sitio web Fluent 2, instaladores (install.sh / install.ps1) y catalog.json
└── .github/workflows/   # Compilación automática multiplataforma y releases
```

1. La **CLI (`claudtomachine`)** levanta un servidor HTTP local escuchando únicamente en `127.0.0.1` en un puerto alto (`48731` por defecto) con auto-vinculación exclusiva para orígenes `chrome-extension://`.
2. La **extensión de Chrome** detecta automáticamente la CLI en `48731–48735`, se vincula sin copiar tokens manualmente, permite activar **Auto-aprobar** desde el propio navegador y devuelve `stdout`, `stderr`, código de salida y salida formateada para pegar en Claude.
3. La **interfaz TUI con React Ink** permite ver la conexión en tiempo real, cambiar entre modo de confirmación manual (`Confirmar`) o ejecución directa (`Auto`), aprobar/rechazar comandos y revisar el historial.

## Instalación rápida

### Linux (x86_64)

```bash
curl -fsSL https://tsureapps.github.io/ClaudToMachine/install.sh | bash
```

### Windows (x86_64 · PowerShell)

```powershell
irm https://tsureapps.github.io/ClaudToMachine/install.ps1 | iex
```

### Extensión de Chrome (instalación guiada desde la CLI)

La extensión viene **embebida dentro del binario de la CLI**, así que no necesitas clonar el repositorio ni descargar zips aparte:

```bash
claudtomachine install-extension
```

El comando extrae/actualiza la extensión en `~/.local/share/claudtomachine/extension` (o `%LOCALAPPDATA%\ClaudToMachine\extension` en Windows), copia la ruta al portapapeles y muestra la guía paso a paso para cargarla en `chrome://extensions`. También puedes abrir esta guía dentro de la TUI pulsando la tecla `e`.

## Características principales

- **CLI autocontenida con React Ink:** compila a un único ejecutable nativo con `bun build --compile` sin requerir Node ni Bun instalado en el equipo destino.
- **Servidor local seguro en puerto alto:** escucha solo en `127.0.0.1:48731` (configurable), requiere token Bearer y soporta modo de confirmación manual antes de ejecutar cada comando.
- **Consola de pruebas en Chrome (MV3):** interfaz dedicada en el navegador con cuadro de entrada de comandos, cuadro de salida estructurada, indicador de conexión y copiado rápido al portapapeles.
- **Salida lista para Claude:** formatea automáticamente comando, código de salida, `stdout` y `stderr` en un bloque Markdown limpio para pegar en el chat.
- **Protocolo estándar `[CTM:RUN]`:** prompt inyectable en un clic (adaptado al SO/shell de tu CLI) para que Claude entregue cada comando con etiqueta y motivo en lugar de responder que no tiene acceso a tu PC.

## Protocolo estándar `[CTM:RUN]` para Claude

Desde el panel lateral puedes pulsar **Insertar/Enviar protocolo CTM en Claude** (o **Copiar prompt** para guardarlo en un Proyecto de Claude). Con este estándar, Claude emite cada comando así:

````markdown
[CTM:RUN]
Motivo: Consultar sistema operativo, CPU y memoria RAM.
```bash
uname -a && free -h
```
[/CTM:RUN]
````

La extensión reconoce automáticamente la etiqueta `[CTM:RUN]`, muestra cada comando en el feed **Terminal en vivo** con barra de carga y salida de respuesta, y con **Auto comando** + **Auto envío** activados ejecuta y devuelve el resultado a Claude automáticamente sin intervención manual.

## Uso y controles de la CLI

```bash
# Iniciar TUI interactiva (puerto 48731, confirmación manual activa)
claudtomachine

# Cambiar puerto y activar ejecución automática sin confirmación
claudtomachine --port 51234 --auto

# Usar un token fijo (útil para desarrollo local)
claudtomachine --token mi-token-local

# Exigir token manual (desactiva la auto-vinculación de la extensión)
claudtomachine --strict-token

# Modo sin TUI (headless, ideal para scripts o pruebas)
claudtomachine --headless --auto --token mi-token-local
```

| Acción en la TUI | Tecla |
| :--- | :--- |
| Aprobar comando pendiente | `y` o `Enter` |
| Rechazar comando pendiente | `n` o `Esc` |
| Alternar modo Confirmar / Auto | `a` |
| Instalar / actualizar extensión Chrome (guía) | `e` |
| Copiar token al portapapeles | `c` |
| Limpiar historial en pantalla | `l` |
| Salir y cerrar servidor | `q` o `Ctrl+C` |

## Compilar desde código fuente

Requiere [Bun](https://bun.sh/) (`>= 1.1`).

```bash
git clone https://github.com/TsureAPPS/ClaudToMachine.git
cd ClaudToMachine/cli
bun install

# Ejecutar en desarrollo
bun run dev

# Compilar binario autocontenido para tu plataforma
bun run build

# Compilar binarios Linux y Windows en ../dist/
bun run build:all
```

## Licencia

[MIT](./LICENSE)
