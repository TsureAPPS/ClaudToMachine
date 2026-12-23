(() => {
  'use strict';

  const STORAGE_KEY = 'ctm_panel_v4';
  const DEFAULT_PORTS = [48731, 48732, 48733, 48734, 48735];
  const DEFAULT_MAX_CHAIN_STEPS = 5;

  const DEFAULT_CONFIG = {
    port: DEFAULT_PORTS[0],
    token: '',
    cwd: '',
    autoApprove: false,
    autoCommand: true,
    autoSend: true,
    autoRotateAccount: true,
    maxChainSteps: DEFAULT_MAX_CHAIN_STEPS,
  };

  const SENSITIVE_PATTERNS = [
    { re: /(?:^|[;&|(\s])(sudo|doas)\b/i, label: 'privilegios elevados (sudo)' },
    { re: /(?:^|[;&|(\s])(rm|rmdir|shred|unlink|mkfs|fdisk|parted)\b/i, label: 'borrado o particionado' },
    { re: /(?:^|[;&|(\s])dd\s+if=/i, label: 'escritura de bajo nivel (dd)' },
    { re: /(?:^|[;&|(\s])Remove-Item\b/i, label: 'borrado (Remove-Item)' },
    {
      re: /(?:^|[;&|(\s])(apt|apt-get|dpkg|dnf|yum|pacman|zypper|apk|snap|flatpak|brew|choco|winget|pip|pip3|npm|pnpm|yarn|bun|cargo)\s+(install|remove|purge|uninstall|upgrade|dist-upgrade|autoremove|add|delete)\b/i,
      label: 'instalación o eliminación de paquetes',
    },
    {
      re: /(?:^|[;&|(\s])(systemctl|service)\s+(start|stop|restart|reload|enable|disable|mask|unmask)\b/i,
      label: 'modificación de servicios',
    },
    {
      re: /(?:^|[;&|(\s])(chmod|chown|chgrp|useradd|usermod|userdel|passwd|reboot|shutdown|poweroff|kill|killall|pkill)\b/i,
      label: 'permisos, usuarios o procesos',
    },
    {
      re: /(?:^|[;&|(\s])(Set-Item|New-Item|Set-Content|Add-Content|Stop-Process|Restart-Service|Stop-Service|Start-Service)\b/i,
      label: 'modificación en PowerShell',
    },
    { re: /(?:^|[;&|(\s])(tee|sed\s+-i|perl\s+-pi)\b/i, label: 'escritura en archivos' },
    {
      re: /(?:^|[;&|(\s])git\s+(push|commit|reset|clean|rebase|merge|checkout\s+--)\b/i,
      label: 'operación de escritura en Git',
    },
  ];

  function detectSensitiveCommand(command, requiresConfirmByTag = false) {
    if (requiresConfirmByTag) {
      return { needsConfirm: true, reason: 'Marcado [CTM:RUN confirm] por Claude' };
    }

    const cmd = typeof command === 'string' ? command : '';
    for (const rule of SENSITIVE_PATTERNS) {
      if (rule.re.test(cmd)) {
        return { needsConfirm: true, reason: `Cambio detectado: ${rule.label}` };
      }
    }

    const withoutSafeRedirects = cmd
      .replace(/[012]?>>?\s*\/dev\/null\b/g, '')
      .replace(/[012]?>&[012]\b/g, '')
      .replace(/\bNUL\b/gi, '');
    if (/(?:^|[^<>=])>{1,2}\s*[^\s&|;)]/.test(withoutSafeRedirects)) {
      return { needsConfirm: true, reason: 'Cambio detectado: redirección de escritura (>)' };
    }

    return { needsConfirm: false, reason: '' };
  }

  function hasChromeStorage() {
    return typeof chrome !== 'undefined' && chrome.storage && chrome.storage.local;
  }

  function normalizePort(raw) {
    const parsed = Number.parseInt(String(raw ?? ''), 10);
    if (!Number.isInteger(parsed) || parsed < 1024 || parsed > 65535) {
      return DEFAULT_PORTS[0];
    }
    return parsed;
  }

  function normalizeMaxChain(raw) {
    const parsed = Number.parseInt(String(raw ?? ''), 10);
    if (!Number.isInteger(parsed) || parsed < 1) return DEFAULT_MAX_CHAIN_STEPS;
    return Math.min(parsed, 20);
  }

  function normalizeConfig(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    return {
      port: normalizePort(src.port ?? DEFAULT_CONFIG.port),
      token: typeof src.token === 'string' ? src.token.trim() : '',
      cwd: typeof src.cwd === 'string' ? src.cwd.trim() : '',
      autoApprove: typeof src.autoApprove === 'boolean' ? src.autoApprove : DEFAULT_CONFIG.autoApprove,
      autoCommand: typeof src.autoCommand === 'boolean' ? src.autoCommand : DEFAULT_CONFIG.autoCommand,
      autoSend: typeof src.autoSend === 'boolean' ? src.autoSend : DEFAULT_CONFIG.autoSend,
      autoRotateAccount:
        typeof src.autoRotateAccount === 'boolean'
          ? src.autoRotateAccount
          : DEFAULT_CONFIG.autoRotateAccount,
      maxChainSteps: normalizeMaxChain(src.maxChainSteps ?? DEFAULT_CONFIG.maxChainSteps),
    };
  }

  async function loadConfig() {
    let saved = null;
    if (hasChromeStorage()) {
      const data = await chrome.storage.local.get(STORAGE_KEY);
      saved = data[STORAGE_KEY] || null;
    } else {
      try {
        saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || 'null');
      } catch {
        saved = null;
      }
    }
    return normalizeConfig(saved);
  }

  async function saveConfig(partial) {
    const current = await loadConfig();
    const next = normalizeConfig({ ...current, ...partial });
    if (hasChromeStorage()) {
      await chrome.storage.local.set({ [STORAGE_KEY]: next });
    } else {
      try {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } catch {
        // Ignorar errores de almacenamiento
      }
    }
    return next;
  }

  function onConfigChanged(callback) {
    if (typeof chrome !== 'undefined' && chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[STORAGE_KEY]) {
          callback(normalizeConfig(changes[STORAGE_KEY].newValue));
        }
      });
    }
  }

  function getBaseUrl(port) {
    return `http://127.0.0.1:${normalizePort(port)}`;
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = 1200) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      clearTimeout(timer);
    }
  }

  async function probePort(port, token) {
    try {
      const headers = {};
      if (token) headers.Authorization = `Bearer ${token}`;
      const res = await fetchWithTimeout(`${getBaseUrl(port)}/api/health`, { method: 'GET', headers }, 900);
      if (!res.ok) return null;
      const data = await res.json();
      if (data && data.ok && data.app === 'ClaudToMachine') {
        return { port, health: data };
      }
    } catch {
      // Puerto cerrado
    }
    return null;
  }

  async function pairWithCli(port) {
    const res = await fetchWithTimeout(
      `${getBaseUrl(port)}/api/pair`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ client: 'ClaudToMachine Chrome Extension' }),
      },
      1500,
    );
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || !data.ok || !data.token) {
      return {
        ok: false,
        error: data?.error || `No se pudo auto-vincular (HTTP ${res.status}).`,
      };
    }
    return { ok: true, token: data.token, data };
  }

  async function pushAutoApprove(port, token, enabled) {
    if (!token) return { ok: false };
    try {
      const res = await fetchWithTimeout(
        `${getBaseUrl(port)}/api/config`,
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`,
          },
          body: JSON.stringify({ autoApprove: Boolean(enabled) }),
        },
        1500,
      );
      if (!res.ok) return { ok: false };
      const data = await res.json();
      return { ok: true, autoApprove: Boolean(data.autoApprove) };
    } catch {
      return { ok: false };
    }
  }

  async function detectAndPair(config, { syncAutoApprove = true } = {}) {
    const preferred = normalizePort(config.port);
    const portsToTry = Array.from(new Set([preferred, ...DEFAULT_PORTS]));

    let found = null;
    for (const port of portsToTry) {
      found = await probePort(port, config.token);
      if (found) break;
    }

    if (!found) {
      return { connected: false, reason: 'not_found', portsToTry };
    }

    const { port, health } = found;
    let token = config.token;
    let pairedNow = false;

    if (!health.authValid) {
      if (health.autoPair) {
        const pair = await pairWithCli(port);
        if (!pair.ok) {
          return { connected: false, reason: 'pair_failed', port, health, error: pair.error };
        }
        token = pair.token;
        pairedNow = true;
        health.authValid = true;
      } else {
        return { connected: false, reason: 'strict_token', port, health };
      }
    }

    let nextAutoApprove = config.autoApprove;
    if (syncAutoApprove && config.autoApprove && !health.autoApprove) {
      const synced = await pushAutoApprove(port, token, true);
      if (synced.ok) health.autoApprove = true;
    } else if (health.autoApprove && !config.autoApprove && !syncAutoApprove) {
      nextAutoApprove = true;
    }

    const saved = await saveConfig({ port, token, autoApprove: nextAutoApprove });
    return {
      connected: true,
      port,
      token,
      health,
      pairedNow,
      config: saved,
    };
  }

  async function executeRequest(port, token, body) {
    const res = await fetch(`${getBaseUrl(port)}/api/execute`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({
      ok: false,
      error: `HTTP ${res.status}`,
    }));
    return { res, data };
  }

  async function delegateRequest(port, token, body) {
    const res = await fetch(`${getBaseUrl(port)}/api/agent/delegate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({
      ok: false,
      error: `HTTP ${res.status}`,
    }));
    return { res, data };
  }

  async function readSkillRequest(port, token, name) {
    const res = await fetch(`${getBaseUrl(port)}/api/skills/read`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({ name }),
    });
    const data = await res.json().catch(() => ({
      ok: false,
      error: `HTTP ${res.status}`,
    }));
    return { res, data };
  }

  function isClaudeUrl(url) {
    return typeof url === 'string' && /^https:\/\/claude\.ai(\/|$)/i.test(url);
  }

  async function queryActiveTab() {
    if (typeof chrome === 'undefined' || !chrome.tabs || !chrome.tabs.query) return null;
    try {
      const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      return tabs[0] || null;
    } catch {
      return null;
    }
  }

  async function sendMessageToClaudeTab(tabId, message) {
    try {
      return await chrome.tabs.sendMessage(tabId, message);
    } catch {
      if (chrome.scripting && chrome.scripting.executeScript) {
        await chrome.scripting.executeScript({
          target: { tabId },
          files: ['content-claude.js'],
        });
        return await chrome.tabs.sendMessage(tabId, message);
      }
      throw new Error('No se pudo comunicar con la pestaña de Claude.');
    }
  }

  async function copyText(text) {
    if (!text) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand('copy');
      document.body.removeChild(ta);
      return ok;
    }
  }

  function buildCtmProtocolPrompt(health, initialUserMessage = '') {
    const ua = typeof navigator !== 'undefined' ? navigator.userAgent || '' : '';
    const isWin = health ? health.platform === 'win32' : /Windows/i.test(ua);
    const isMac = health ? health.platform === 'darwin' : /Macintosh|Mac OS/i.test(ua);

    const osLabel = isWin
      ? `Windows (${health?.arch || 'x64'})`
      : isMac
        ? `macOS (${health?.arch || 'arm64'})`
        : `Linux (${health?.arch || 'x64'})`;
    const shellLabel = health?.shell || (isWin ? 'powershell.exe' : '/bin/bash');
    const codeLang = isWin ? 'powershell' : 'bash';

    const cwdLine = health?.cwd ? ` Directorio de trabajo actual: ${health.cwd}.` : '';
    const hasAcp = !health || Boolean(health.acpAvailable || health.acpConnected);
    const acpStatusLabel = health?.acpConnected
      ? `${health.acpAgentName || 'agente ACP'}${health.acpModel ? ` (${health.acpModel})` : ''} — conectado`
      : health?.acpAvailable
        ? `${health.acpAgentName || (health.acpPresets || []).join(' / ') || 'agente ACP'} — disponible (auto-conexión al delegar)`
        : 'agente local ACP (ej. OpenCode / Antigravity)';

    const lines = [
      'Estás conectado a mi máquina mediante el puente local ClaudToMachine.',
      `Entorno real de mi equipo: ${osLabel}, shell ${shellLabel}.${cwdLine}`,
      '',
      'Reglas de trabajo:',
      '1. NO digas que no puedes acceder a mi PC ni me pidas copiar/pegar comandos manualmente; mi extensión detecta tus bloques, ejecuta el comando o delega la tarea y te devuelve la salida aquí.',
      `2. Genera comandos SOLO para mi sistema y shell (${codeLang}). No incluyas versiones para otros sistemas operativos.`,
      '3. Para comandos rápidos de SOLO LECTURA / diagnóstico (git status, listar archivos, pruebas puntuales) usa exactamente esta estructura:',
      '',
      '[CTM:RUN]',
      'Motivo: <descripción breve en una línea>',
      `\`\`\`${codeLang}`,
      '<comando ejecutable puro, sin texto explicativo ni prompts como $>',
      '```',
      '[/CTM:RUN]',
      '',
      '4. Si un comando MODIFICA el sistema (instalar paquetes, editar/borrar archivos, reiniciar servicios o usar sudo), usa [CTM:RUN confirm] en lugar de [CTM:RUN] para que la extensión me pida aprobación antes de ejecutarlo.',
      '5. Encadenamiento:',
      '   - Si el paso 2 depende del resultado del paso 1, emite SOLO el paso 1 y espera mi respuesta con la salida.',
      '   - Si son consultas independientes, puedes emitir varios bloques [CTM:RUN] en el mismo mensaje; se ejecutarán en orden y recibirás todas las salidas juntas.',
      '   - No asumas que "cd" persiste entre bloques separados: usa rutas explícitas o "cd /ruta && comando" en el mismo bloque.',
      '6. Usa comandos no interactivos (sin paginadores ni prompts interactivos; usa flags como --no-pager, -y o head si la salida es larga).',
      '7. Cuando recibas la respuesta con la salida ("Comando ejecutado..." o "Resultado del agente delegado..."), analízala directamente y continúa con el siguiente paso.',
    ];

    if (hasAcp) {
      lines.push(
        `8. Delegación a IA local por protocolo ACP (${acpStatusLabel}):`,
        '   - Para tareas largas o pesadas de código (implementar funcionalidades, refactorizar múltiples archivos, explorar repositorios grandes o depurar errores complejos) y así ahorrar tokens en este chat, DELEGA al agente local usando exactamente:',
        '',
        '[CTM:DELEGATE]',
        'Motivo: <descripción breve de la tarea>',
        '<instrucción clara y autocontenida: objetivo, archivos/rutas relevantes, restricciones y qué verificar o resumir al terminar>',
        '[/CTM:DELEGATE]',
        '',
        '   - Reglas de delegación:',
        '     * NUNCA ejecutes `opencode`, `agy`, `gemini` ni otra IA de terminal dentro de `[CTM:RUN]`; usa siempre `[CTM:DELEGATE]`.',
        '     * Si la delegación implica cambios arriesgados y quieres pedir aprobación antes de lanzarla, usa `[CTM:DELEGATE confirm]`.',
        '     * El puente supervisa el agente por ACP (estado real, permisos interactivos, detección de ciclos infinitos y bloqueos) y te devolverá un resumen compacto al finalizar.',
        '     * Si el resultado indica `loop_detected`, `stalled` o `cancelled`, revisa el diagnóstico y reformula una subtarea más concreta o resuelve ese paso puntual con `[CTM:RUN]`.',
      );
    }

    lines.push(
      '9. Inspección de otras pestañas del navegador y puntero visual guía:',
      '   - Cuando el usuario te pida revisar o guiarlo en otra página web abierta en Chrome, puedes listar pestañas o leer su HTML limpio y elementos interactivos (con selectores CSS y coordenadas x,y) usando:',
      '',
      '[CTM:TAB]',
      'list',
      '[/CTM:TAB]',
      '',
      '   o para leer la pestaña activa distinta de Claude (o una específica):',
      '',
      '[CTM:TAB]',
      'action: read',
      'tabId: <id opcional>',
      'match: <texto parcial del título o URL opcional>',
      'selector: <selector CSS opcional para una sección concreta>',
      '[/CTM:TAB]',
      '',
      '   - Para señalar visualmente dónde debe hacer clic o mirar el usuario, dibuja un puntito rojo pulsante en esa pestaña durante unos segundos usando:',
      '',
      '[CTM:POINT]',
      'tabId: <id opcional; si se omite usa la última pestaña inspeccionada>',
      'selector: <selector CSS del elemento (preferido)>',
      'text: <texto visible del botón/enlace si no tienes selector exacto>',
      'x: <coordenada X aproximada en px o %>',
      'y: <coordenada Y aproximada en px o %>',
      'label: <indicación corta junto al puntito rojo>',
      'duration: <segundos, ej. 12>',
      '[/CTM:POINT]',
    );

    const activeSkills =
      health && health.skillsInjectEnabled !== false && Array.isArray(health.skills)
        ? health.skills.filter((s) => s && typeof s.name === 'string' && s.name.trim())
        : [];

    if (activeSkills.length > 0) {
      lines.push(
        '',
        '<skills>',
        'Tienes acceso a las siguientes skills instaladas localmente en la terminal del usuario.',
        'Si alguna skill aplica a la tarea actual, DEBES cargar sus instrucciones completas (SKILL.md) ANTES de proceder usando exactamente:',
        '',
        '[CTM:SKILL]',
        '<nombre-de-la-skill>',
        '[/CTM:SKILL]',
        '',
        'Si delegas una tarea con [CTM:DELEGATE] que requiera una skill, indica al agente ACP la ruta exacta de su SKILL.md.',
        '',
        'Skills disponibles:',
        ...activeSkills.map(
          (skill) =>
            `- ${skill.name} (${skill.path}): ${skill.description || 'Skill local instalada'}`,
        ),
        '</skills>',
      );
    }

    const cleanInitial = typeof initialUserMessage === 'string' ? initialUserMessage.trim() : '';
    if (cleanInitial) {
      lines.push(
        '',
        '---',
        'Primera instrucción del usuario (actúa directamente siguiendo el protocolo anterior, sin repetir las reglas):',
        cleanInitial,
      );
    } else {
      lines.push(
        '',
        'Confirma brevemente en una frase que entendiste el protocolo (sin incluir bloques [CTM:RUN], [CTM:DELEGATE], [CTM:SKILL], [CTM:TAB] ni [CTM:POINT] de ejemplo en tu confirmación) y espera mi siguiente instrucción.',
      );
    }

    return lines.join('\n');
  }

  function formatClock(date = new Date()) {
    return date.toLocaleTimeString('es-ES', { hour12: false });
  }

  globalThis.CTM = {
    STORAGE_KEY,
    DEFAULT_PORTS,
    DEFAULT_MAX_CHAIN_STEPS,
    normalizePort,
    normalizeMaxChain,
    loadConfig,
    saveConfig,
    onConfigChanged,
    getBaseUrl,
    detectAndPair,
    pushAutoApprove,
    executeRequest,
    delegateRequest,
    readSkillRequest,
    isClaudeUrl,
    queryActiveTab,
    sendMessageToClaudeTab,
    copyText,
    buildCtmProtocolPrompt,
    detectSensitiveCommand,
    formatClock,
  };
})();
