(() => {
  'use strict';

  const CTM = window.CTM;

  const connBadge = document.getElementById('conn-badge');
  const openSidePanelBtn = document.getElementById('open-sidepanel-btn');
  const autoApproveToggle = document.getElementById('auto-approve-toggle');
  const detectBtn = document.getElementById('detect-btn');
  const envInfo = document.getElementById('env-info');
  const advancedDetails = document.getElementById('advanced-details');
  const portInput = document.getElementById('port-input');
  const tokenInput = document.getElementById('token-input');
  const toggleTokenBtn = document.getElementById('toggle-token-btn');
  const cwdInput = document.getElementById('cwd-input');

  const claudeTabBadge = document.getElementById('claude-tab-badge');
  const sendPromptBtn = document.getElementById('send-prompt-btn');
  const copyPromptBtn = document.getElementById('copy-prompt-btn');
  const autoCommandToggle = document.getElementById('auto-command-toggle');
  const autoCommandState = document.getElementById('auto-command-state');
  const autoSendToggle = document.getElementById('auto-send-toggle');
  const autoSendState = document.getElementById('auto-send-state');
  const maxChainInput = document.getElementById('max-chain-input');
  const statusLine = document.getElementById('status-line');

  let config = null;
  let lastHealth = null;
  let isConnected = false;
  let currentWindowId = null;
  let activeClaudeTabId = null;
  let claudeEditorReady = false;

  if (typeof chrome !== 'undefined' && chrome.windows && chrome.windows.getCurrent) {
    chrome.windows.getCurrent((win) => {
      if (win && typeof win.id === 'number') {
        currentWindowId = win.id;
      }
    });
  }

  function setBadge(kind, text) {
    connBadge.className = `badge badge--${kind}`;
    connBadge.textContent = text;
  }

  function setStatus(text, kind = '') {
    statusLine.className = kind ? `status-line status-line--${kind}` : 'status-line';
    statusLine.textContent = text;
  }

  function updateToggleLabels() {
    autoCommandState.textContent = autoCommandToggle.checked ? 'Activado' : 'Desactivado';
    autoSendState.textContent = autoSendToggle.checked ? 'Activado' : 'Desactivado';
  }

  function applyConfigToUi(cfg) {
    config = cfg;
    portInput.value = String(cfg.port);
    tokenInput.value = cfg.token;
    cwdInput.value = cfg.cwd;
    autoApproveToggle.checked = cfg.autoApprove;
    autoCommandToggle.checked = cfg.autoCommand;
    autoSendToggle.checked = cfg.autoSend;
    maxChainInput.value = String(cfg.maxChainSteps);
    updateToggleLabels();
  }

  function renderEnvInfo(health, pairedAuto) {
    const modeLabel = health.autoApprove ? 'AUTO' : 'CONFIRMAR';
    const pairTag = pairedAuto ? ' · Auto-vínculo' : '';
    envInfo.innerHTML =
      `<strong>${health.app} v${health.version}</strong> · <code>${health.platform}/${health.arch}</code> · ` +
      `<code>${health.shell}</code> · <strong>${modeLabel}</strong>${pairTag}<br/>` +
      `CWD: <code>${health.cwd}</code>`;
  }

  async function detectCli({ silent = false } = {}) {
    if (!silent) setBadge('idle', 'Detectando...');
    const current = await CTM.loadConfig();
    const result = await CTM.detectAndPair(current, { syncAutoApprove: true });

    if (!result.connected) {
      isConnected = false;
      lastHealth = null;
      if (result.reason === 'strict_token') {
        setBadge('warn', 'Token manual');
        advancedDetails.open = true;
        renderEnvInfo(result.health, false);
        setStatus('La CLI exige token manual (--strict-token).', 'warn');
      } else if (result.reason === 'pair_failed') {
        setBadge('warn', 'Error vínculo');
        advancedDetails.open = true;
        envInfo.textContent = result.error;
      } else {
        setBadge('err', 'CLI offline');
        envInfo.innerHTML =
          `No se detectó <code>claudtomachine</code> en <code>${(result.portsToTry || CTM.DEFAULT_PORTS).join(', ')}</code>.`;
      }
      return false;
    }

    isConnected = true;
    lastHealth = result.health;
    applyConfigToUi(result.config);
    setBadge('ok', `:${result.port}`);
    renderEnvInfo(result.health, result.pairedNow || result.health.autoPair);
    return true;
  }

  async function checkClaudeTab() {
    const tab = await CTM.queryActiveTab();
    if (!tab || typeof tab.id !== 'number' || !CTM.isClaudeUrl(tab.url)) {
      activeClaudeTabId = null;
      claudeEditorReady = false;
      claudeTabBadge.className = 'badge badge--idle';
      claudeTabBadge.textContent = 'Solo en claude.ai';
      sendPromptBtn.disabled = true;
      return;
    }

    activeClaudeTabId = tab.id;
    try {
      const ping = await CTM.sendMessageToClaudeTab(tab.id, { type: 'CLAUDE_PING' });
      if (ping && ping.ok && ping.found) {
        claudeEditorReady = true;
        claudeTabBadge.className = 'badge badge--ok';
        claudeTabBadge.textContent = 'Claude listo';
        sendPromptBtn.disabled = false;
      } else {
        claudeEditorReady = false;
        claudeTabBadge.className = 'badge badge--warn';
        claudeTabBadge.textContent = 'Sin input';
        sendPromptBtn.disabled = true;
      }
    } catch {
      claudeEditorReady = false;
      claudeTabBadge.className = 'badge badge--warn';
      claudeTabBadge.textContent = 'Recarga claude.ai';
      sendPromptBtn.disabled = true;
    }
  }

  openSidePanelBtn.addEventListener('click', () => {
    if (typeof chrome !== 'undefined' && chrome.sidePanel && chrome.sidePanel.open && currentWindowId !== null) {
      chrome.sidePanel
        .open({ windowId: currentWindowId })
        .then(() => window.close())
        .catch(() => setStatus('No se pudo abrir la barra lateral.', 'err'));
      return;
    }
    if (typeof chrome !== 'undefined' && chrome.tabs && chrome.runtime) {
      chrome.tabs.create({ url: chrome.runtime.getURL('sidepanel.html') });
    }
  });

  detectBtn.addEventListener('click', async () => {
    await CTM.saveConfig({
      port: CTM.normalizePort(portInput.value),
      token: tokenInput.value.trim(),
      cwd: cwdInput.value.trim(),
    });
    const ok = await detectCli();
    if (ok) setStatus(`CLI conectada en puerto ${portInput.value}.`, 'ok');
  });

  autoApproveToggle.addEventListener('change', async () => {
    const enabled = autoApproveToggle.checked;
    const saved = await CTM.saveConfig({ autoApprove: enabled });
    applyConfigToUi(saved);

    if (!isConnected) await detectCli({ silent: true });
    if (isConnected) {
      const res = await CTM.pushAutoApprove(saved.port, saved.token, enabled);
      if (res.ok && lastHealth) {
        lastHealth.autoApprove = res.autoApprove;
        renderEnvInfo(lastHealth, true);
      }
      setStatus(
        res.ok
          ? enabled
            ? 'CLI en MODO AUTO ✓'
            : 'CLI en MODO CONFIRMAR'
          : 'No se pudo sincronizar con la CLI.',
        res.ok ? (enabled ? 'ok' : 'warn') : 'err',
      );
    }
  });

  toggleTokenBtn.addEventListener('click', () => {
    const isPassword = tokenInput.type === 'password';
    tokenInput.type = isPassword ? 'text' : 'password';
    toggleTokenBtn.textContent = isPassword ? 'Ocultar' : 'Ver';
  });

  autoCommandToggle.addEventListener('change', async () => {
    updateToggleLabels();
    await CTM.saveConfig({ autoCommand: autoCommandToggle.checked });
    setStatus(
      autoCommandToggle.checked ? 'Auto comando activado ✓' : 'Auto comando desactivado',
      autoCommandToggle.checked ? 'ok' : 'warn',
    );
  });

  autoSendToggle.addEventListener('change', async () => {
    updateToggleLabels();
    await CTM.saveConfig({ autoSend: autoSendToggle.checked });
    setStatus(
      autoSendToggle.checked ? 'Auto envío activado ✓' : 'Auto envío desactivado',
      autoSendToggle.checked ? 'ok' : 'warn',
    );
  });

  maxChainInput.addEventListener('change', async () => {
    const normalized = CTM.normalizeMaxChain(maxChainInput.value);
    maxChainInput.value = String(normalized);
    await CTM.saveConfig({ maxChainSteps: normalized });
    setStatus(`Límite de cadena: ${normalized} pasos ✓`, 'ok');
  });

  [portInput, tokenInput, cwdInput].forEach((el) => {
    el.addEventListener('change', async () => {
      await CTM.saveConfig({
        port: CTM.normalizePort(portInput.value),
        token: tokenInput.value.trim(),
        cwd: cwdInput.value.trim(),
      });
    });
  });

  sendPromptBtn.addEventListener('click', async () => {
    if (!claudeEditorReady || activeClaudeTabId === null) {
      await checkClaudeTab();
    }
    if (!claudeEditorReady || activeClaudeTabId === null) {
      setStatus('Abre un chat en claude.ai para insertar el prompt.', 'warn');
      return;
    }

    sendPromptBtn.disabled = true;
    setStatus('Enviando protocolo CTM a Claude...', 'warn');
    try {
      await detectCli({ silent: true });
      const prompt = CTM.buildCtmProtocolPrompt(lastHealth);
      const res = await CTM.sendMessageToClaudeTab(activeClaudeTabId, {
        type: 'CLAUDE_INSERT_TEXT',
        text: prompt,
        mode: 'replace',
        autoSend: true,
      });
      if (res && res.ok && res.sent) {
        setStatus('Protocolo CTM enviado ✓', 'ok');
      } else if (res && res.ok) {
        setStatus(`Insertado, pero no se pulsó Enviar: ${res.sendError || ''}`, 'warn');
      } else {
        setStatus(res?.error || 'No se pudo enviar el prompt.', 'err');
      }
    } catch (err) {
      setStatus(err?.message || 'Error al enviar el prompt.', 'err');
    } finally {
      sendPromptBtn.disabled = !claudeEditorReady;
    }
  });

  copyPromptBtn.addEventListener('click', async () => {
    await detectCli({ silent: true });
    const ok = await CTM.copyText(CTM.buildCtmProtocolPrompt(lastHealth));
    setStatus(ok ? 'Prompt CTM copiado ✓' : 'No se pudo copiar.', ok ? 'ok' : 'warn');
  });

  CTM.onConfigChanged((next) => {
    applyConfigToUi(next);
  });

  void CTM.loadConfig().then(async (cfg) => {
    applyConfigToUi(cfg);
    await Promise.all([detectCli(), checkClaudeTab()]);
  });
})();
