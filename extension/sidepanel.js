(() => {
  'use strict';

  const CTM = window.CTM;
  const CLI_POLL_MS = 3000;
  const CLAUDE_POLL_MS = 900;
  const CHAIN_IDLE_RESET_MS = 45_000;
  const MAX_FEED_ITEMS = 50;

  const feedCount = document.getElementById('feed-count');
  const cliPillBtn = document.getElementById('cli-pill-btn');
  const claudePill = document.getElementById('claude-pill');
  const scanNowBtn = document.getElementById('scan-now-btn');
  const clearFeedBtn = document.getElementById('clear-feed-btn');
  const closeSidePanelBtn = document.getElementById('close-sidepanel-btn');
  const modeSummary = document.getElementById('mode-summary');
  const statusLine = document.getElementById('status-line');

  const chainBar = document.getElementById('chain-bar');
  const chainStatusText = document.getElementById('chain-status-text');
  const chainResetBtn = document.getElementById('chain-reset-btn');
  const chainResumeBtn = document.getElementById('chain-resume-btn');
  const chainStopBtn = document.getElementById('chain-stop-btn');

  const terminalEmpty = document.getElementById('terminal-empty');
  const emptySendPromptBtn = document.getElementById('empty-send-prompt-btn');
  const terminalFeed = document.getElementById('terminal-feed');

  // Configuración sincronizada con el popup
  let config = null;
  let isConnected = false;
  let isDetecting = false;
  let lastHealth = null;

  // Estado de pestaña Claude
  let activeClaudeTabId = null;
  let claudeEditorReady = false;
  let currentConvKey = null;
  let lastSeenHumanCount = 0;
  let expectedAutoHumanCount = null;
  let assistantStreamingNow = false;
  const seededBlockIds = new Set();
  const handledBlockIds = new Set();

  // Estado de cadena y lotes
  let chainSteps = 0;
  let lastChainActivityAt = 0;
  let chainResetTimer = null;
  let chainStoppedByUser = false;
  let chainPausedReason = null; // null | 'limit' | 'stopped' | 'confirm'
  let waitingForClaudeReply = false;
  let activeBatch = null;
  const batchQueue = [];
  const pausedBatches = [];
  let isQueueRunning = false;

  // Feed de items
  let feedItems = [];
  let statusTimer = null;
  let lastDockBannerKey = '';

  function setStatus(text, kind = '') {
    if (!statusLine) return;
    statusLine.className = kind ? `mode-strip__status status-line--${kind}` : 'mode-strip__status';
    statusLine.textContent = text;
    if (statusTimer) clearTimeout(statusTimer);
    if (text) {
      statusTimer = setTimeout(() => {
        statusLine.textContent = '';
      }, 4500);
    }
  }

  function renderModeSummary() {
    if (!modeSummary || !config) return;
    const cmdTxt = config.autoCommand ? 'ON' : 'OFF';
    const sendTxt = config.autoSend ? 'ON' : 'OFF';
    modeSummary.textContent = `Auto cmd: ${cmdTxt} · Auto envío: ${sendTxt} · Límite: ${config.maxChainSteps}`;
  }

  function setCliPill(kind, text) {
    cliPillBtn.className = `badge badge--${kind} badge--btn`;
    cliPillBtn.textContent = text;
  }

  function setClaudePill(kind, text) {
    claudePill.className = `badge badge--${kind}`;
    claudePill.textContent = text;
  }

  // =========================================================================
  // Conexión con la CLI local
  // =========================================================================

  async function detectCli({ silent = false } = {}) {
    if (isDetecting) return isConnected;
    isDetecting = true;
    try {
      if (!silent) setCliPill('idle', 'CLI...');
      const current = await CTM.loadConfig();
      const result = await CTM.detectAndPair(current, { syncAutoApprove: true });

      if (!result.connected) {
        isConnected = false;
        lastHealth = null;
        if (result.reason === 'strict_token') {
          setCliPill('warn', 'Token');
        } else {
          setCliPill('err', 'CLI off');
        }
        return false;
      }

      isConnected = true;
      lastHealth = result.health;
      config = result.config;
      renderModeSummary();
      setCliPill('ok', `CLI :${result.port}`);
      return true;
    } finally {
      isDetecting = false;
    }
  }

  // =========================================================================
  // Escritura en Claude
  // =========================================================================

  async function writeTextToClaude(text, { mode = 'append', autoSend = false } = {}) {
    const clean = (text || '').trim();
    if (!clean) return { ok: false, error: 'Texto vacío.' };

    if (!claudeEditorReady || activeClaudeTabId === null) {
      await pollClaudeTab();
    }
    if (!claudeEditorReady || activeClaudeTabId === null) {
      return { ok: false, error: 'No hay una pestaña activa de claude.ai lista.' };
    }

    try {
      const res = await CTM.sendMessageToClaudeTab(activeClaudeTabId, {
        type: 'CLAUDE_INSERT_TEXT',
        text: clean,
        mode,
        autoSend,
      });

      if (res && res.ok && autoSend && res.sent) {
        expectedAutoHumanCount = lastSeenHumanCount + 1;
      }
      return res;
    } catch (err) {
      return { ok: false, error: err?.message || 'Error al escribir en Claude.' };
    }
  }

  function clearChainResetTimer() {
    if (chainResetTimer) {
      clearTimeout(chainResetTimer);
      chainResetTimer = null;
    }
  }

  function touchChainActivity() {
    lastChainActivityAt = Date.now();
    scheduleChainIdleReset();
  }

  function scheduleChainIdleReset() {
    clearChainResetTimer();
    if (chainSteps === 0 && !waitingForClaudeReply) return;

    chainResetTimer = setTimeout(() => {
      chainResetTimer = null;
      const hasPendingConfirm = feedItems.some((item) => item.status === 'confirm');
      const isBusy = Boolean(activeBatch) || isQueueRunning || assistantStreamingNow || hasPendingConfirm;
      if (isBusy) {
        // Todavía en curso: posponemos la comprobación
        scheduleChainIdleReset();
        return;
      }

      if (Date.now() - lastChainActivityAt >= CHAIN_IDLE_RESET_MS - 200) {
        chainSteps = 0;
        lastChainActivityAt = 0;
        waitingForClaudeReply = false;
        if (chainPausedReason === 'limit') {
          chainPausedReason = null;
        }
        renderChainBar();
      }
    }, CHAIN_IDLE_RESET_MS);
  }

  function syncClaudeDockBanner() {
    if (activeClaudeTabId === null || !claudeEditorReady || !config) return;

    const maxSteps = config.maxChainSteps;
    const confirmItem = feedItems.find((item) => item.status === 'confirm');

    let payload = null;
    if (confirmItem) {
      const batchSuffix =
        confirmItem.stepTotal > 1 ? ` · Lote ${confirmItem.stepIndex}/${confirmItem.stepTotal}` : '';
      payload = {
        kind: 'confirm',
        itemId: confirmItem.id,
        command: confirmItem.command,
        reason: confirmItem.reason || '',
        confirmReason: confirmItem.confirmReason || 'Requiere confirmación',
        stepLabel: `Cadena ${chainSteps}/${maxSteps}${batchSuffix}`,
      };
    } else if (chainPausedReason === 'limit') {
      payload = {
        kind: 'limit',
        itemId: null,
        command: '',
        reason: 'Se alcanzó el límite de pasos automáticos consecutivos. Puedes continuar, pausar o resetear el contador.',
        confirmReason: `${chainSteps}/${maxSteps} pasos`,
        resumeLabel: `Continuar (+${maxSteps})`,
        stepLabel: `Límite ${chainSteps}/${maxSteps}`,
      };
    }

    const nextKey = payload ? `${activeClaudeTabId}:${JSON.stringify(payload)}` : `${activeClaudeTabId}:hidden`;
    if (nextKey === lastDockBannerKey) return;
    lastDockBannerKey = nextKey;

    if (payload) {
      void CTM.sendMessageToClaudeTab(activeClaudeTabId, {
        type: 'CLAUDE_SHOW_DOCK_BANNER',
        payload,
      }).catch(() => {});
    } else {
      void CTM.sendMessageToClaudeTab(activeClaudeTabId, {
        type: 'CLAUDE_HIDE_DOCK_BANNER',
      }).catch(() => {});
    }
  }

  // =========================================================================
  // Barra de cadena
  // =========================================================================

  function renderChainBar() {
    if (!chainBar || !chainStatusText || !chainResumeBtn || !chainStopBtn || !config) return;

    const maxSteps = config.maxChainSteps;
    const hasPendingConfirm = feedItems.some((item) => item.status === 'confirm');
    const isRunningNow = Boolean(activeBatch) || isQueueRunning;

    if (!isRunningNow && !hasPendingConfirm && !chainPausedReason && !waitingForClaudeReply && chainSteps === 0) {
      chainStatusText.textContent = `Cadena · 0/${maxSteps}`;
      chainBar.hidden = true;
      syncClaudeDockBanner();
      return;
    }

    chainBar.hidden = false;
    let paused = false;
    let showResume = false;
    let showStop = true;
    let text = '';

    if (hasPendingConfirm || chainPausedReason === 'confirm') {
      paused = true;
      text = `Cadena pausada (${chainSteps}/${maxSteps}) · Requiere aprobación`;
    } else if (chainPausedReason === 'limit') {
      paused = true;
      showResume = true;
      chainResumeBtn.textContent = `Continuar (+${maxSteps})`;
      text = `Límite de cadena alcanzado (${chainSteps}/${maxSteps})`;
    } else if (chainPausedReason === 'stopped' || chainStoppedByUser) {
      paused = true;
      showResume = pausedBatches.length > 0 || feedItems.some((i) => i.status === 'pending');
      chainResumeBtn.textContent = 'Reanudar';
      showStop = false;
      text = `Cadena detenida (${chainSteps}/${maxSteps})`;
    } else if (isRunningNow && activeBatch) {
      const doneCount = activeBatch.items.filter((i) => i.status === 'done' || i.status === 'error').length;
      const currentIdx = Math.min(doneCount + 1, activeBatch.items.length);
      const batchLabel = activeBatch.items.length > 1 ? ` · Lote ${currentIdx}/${activeBatch.items.length}` : '';
      text = `Cadena · Paso ${chainSteps + 1}/${maxSteps}${batchLabel}`;
    } else if (waitingForClaudeReply || assistantStreamingNow) {
      text = `Cadena · Paso ${chainSteps}/${maxSteps} · Esperando a Claude...`;
    } else {
      text = `Cadena activa · ${chainSteps}/${maxSteps} pasos`;
    }

    chainBar.className = paused ? 'chain-bar chain-bar--paused' : 'chain-bar';
    chainStatusText.textContent = text;
    if (chainResetBtn) chainResetBtn.hidden = chainSteps === 0 && chainPausedReason !== 'limit';
    chainResumeBtn.hidden = !showResume;
    chainStopBtn.hidden = !showStop;
    syncClaudeDockBanner();
  }

  // =========================================================================
  // Terminal en vivo y lotes por turno
  // =========================================================================

  function scrollFeedToTop() {
    if (!terminalFeed) return;
    requestAnimationFrame(() => {
      terminalFeed.scrollTop = 0;
    });
  }

  function buildOutputPreview(item) {
    if (item.status === 'cancelled') return item.cancelReason || 'Cancelado.';
    if (item.status === 'rejected') return 'Comando rechazado por el usuario.';
    const chunks = [];
    if (item.stdout && item.stdout.trimEnd()) chunks.push(item.stdout.trimEnd());
    if (item.stderr && item.stderr.trimEnd()) chunks.push(`stderr:\n${item.stderr.trimEnd()}`);
    if (chunks.length === 0) {
      return item.error ? `Error: ${item.error}` : '(Sin salida en stdout ni stderr)';
    }
    return chunks.join('\n\n');
  }

  function buildBatchMessageForClaude(batch) {
    const executed = batch.items.filter(
      (i) => i.status === 'done' || i.status === 'error' || i.status === 'rejected',
    );
    if (executed.length === 0) return '';

    if (batch.items.length === 1) {
      const single = executed[0];
      if (single.status === 'rejected') {
        return `El usuario rechazó ejecutar este comando:\n\`\`\`${single.language}\n${single.command}\n\`\`\`\nPropón una alternativa o explica qué necesitas.`;
      }
      return single.formattedForClaude || buildOutputPreview(single);
    }

    const total = batch.items.length;
    const parts = [`Resultados del lote (${executed.length}/${total} comandos ejecutados):`];
    batch.items.forEach((item, idx) => {
      const stepHeader = `\n### Paso ${idx + 1}/${total}${item.reason ? ` — ${item.reason}` : ''}`;
      if (item.status === 'done' || item.status === 'error') {
        parts.push(stepHeader, item.formattedForClaude || buildOutputPreview(item));
      } else if (item.status === 'rejected') {
        parts.push(
          stepHeader,
          `El usuario rechazó ejecutar este comando:\n\`\`\`${item.language}\n${item.command}\n\`\`\``,
        );
      } else if (item.status === 'cancelled') {
        parts.push(stepHeader, `_(${item.cancelReason || 'Omitido'})_`);
      }
    });

    return parts.join('\n');
  }

  function findFeedItemByBlockId(blockId) {
    return feedItems.find((item) => item.blockId === blockId) || null;
  }

  function createOrUpdateItemFromBlock(block, status, { batch = null, stepIndex = 1, stepTotal = 1 } = {}) {
    const sensitivity = CTM.detectSensitiveCommand(block.command, Boolean(block.requiresConfirmByTag));
    let item = findFeedItemByBlockId(block.id);

    if (!item) {
      item = {
        id: `item_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
        blockId: block.id,
        turnKey: block.turnKey,
        batch,
        stepIndex,
        stepTotal,
        command: block.command,
        reason: block.reason || '',
        language: block.language || 'bash',
        needsConfirm: sensitivity.needsConfirm,
        confirmReason: sensitivity.reason,
        approvedByUser: false,
        status,
        cancelReason: '',
        createdAt: CTM.formatClock(),
        exitCode: null,
        durationMs: null,
        stdout: '',
        stderr: '',
        formattedForClaude: '',
        error: '',
        expanded: false,
        sentState: 'idle',
      };
    } else {
      item.command = block.command;
      if (block.reason) item.reason = block.reason;
      if (block.language) item.language = block.language;
      item.needsConfirm = sensitivity.needsConfirm;
      item.confirmReason = sensitivity.reason;
      if (batch) item.batch = batch;
      item.stepIndex = stepIndex;
      item.stepTotal = stepTotal;
      item.status = status;
    }

    return item;
  }

  function insertItemsAtTop(items) {
    const toPrepend = items.filter((item) => !feedItems.includes(item));
    if (toPrepend.length > 0) {
      feedItems.unshift(...toPrepend);
      if (feedItems.length > MAX_FEED_ITEMS) {
        feedItems.length = MAX_FEED_ITEMS;
      }
    }
  }

  function enqueueBatch(batch) {
    if (!batchQueue.includes(batch)) {
      batchQueue.push(batch);
    }
    void processBatchQueue();
  }

  async function sendBatchResultToClaude(batch, autoSend = true) {
    const message = buildBatchMessageForClaude(batch);
    if (!message) return false;

    batch.combinedMessage = message;
    batch.items.forEach((item) => {
      if (item.status === 'done' || item.status === 'error' || item.status === 'rejected') {
        item.sentState = 'sending';
      }
    });
    renderTerminalFeed();

    const res = await writeTextToClaude(message, { mode: 'append', autoSend });
    if (res && res.ok) {
      const nextState = autoSend && res.sent ? 'sent' : 'pasted';
      batch.sentCombined = nextState === 'sent';
      batch.items.forEach((item) => {
        if (item.status === 'done' || item.status === 'error' || item.status === 'rejected') {
          item.sentState = autoSend && res.sendError ? 'failed' : nextState;
        }
      });

      if (autoSend && res.sendError) {
        setStatus(`No se pudo pulsar Enviar: ${res.sendError}`, 'warn');
      } else if (nextState === 'sent') {
        waitingForClaudeReply = true;
        setStatus('Respuesta enviada ✓', 'ok');
      } else {
        setStatus('Respuesta pegada ✓', 'ok');
      }
      renderTerminalFeed();
      renderChainBar();
      return true;
    }

    batch.items.forEach((item) => {
      if (item.sentState === 'sending') item.sentState = 'failed';
    });
    setStatus(res?.error || 'Error al enviar a Claude', 'err');
    renderTerminalFeed();
    renderChainBar();
    return false;
  }

  async function executeSingleItem(item) {
    item.status = 'running';
    item.error = '';
    item.sentState = 'idle';
    renderTerminalFeed({ scrollTop: true });
    renderChainBar();

    if (!isConnected || !config?.token) {
      const okConn = await detectCli({ silent: true });
      if (!okConn) {
        item.status = 'error';
        item.error = 'CLI no conectada. Inicia claudtomachine en tu terminal.';
        renderTerminalFeed();
        return false;
      }
    }

    const body = {
      command: item.command,
      source: 'chrome-sidepanel-terminal',
    };
    if (config.cwd) body.cwd = config.cwd;

    try {
      let { res, data } = await CTM.executeRequest(config.port, config.token, body);

      if (res.status === 401) {
        const reconnected = await detectCli({ silent: true });
        if (reconnected) {
          ({ res, data } = await CTM.executeRequest(config.port, config.token, body));
        }
      }

      if (res.status === 403 && data.rejected) {
        item.status = 'rejected';
        item.exitCode = -1;
        item.error = 'Comando rechazado en la terminal.';
        item.formattedForClaude = data.formattedForClaude || '';
        renderTerminalFeed();
        return false;
      }

      if (!res.ok) {
        item.status = 'error';
        item.error = data.error || `Error HTTP ${res.status}`;
        renderTerminalFeed();
        return false;
      }

      item.exitCode = data.exitCode;
      item.durationMs = data.durationMs;
      item.stdout = data.stdout || '';
      item.stderr = data.stderr || '';
      item.formattedForClaude = data.formattedForClaude || '';
      item.status = data.ok ? 'done' : 'error';
      if (!data.ok && data.timedOut) item.error = 'Tiempo límite agotado.';

      renderTerminalFeed();
      return Boolean(data.ok);
    } catch {
      isConnected = false;
      setCliPill('err', 'CLI off');
      item.status = 'error';
      item.error = 'Se perdió la conexión con el servidor local de la CLI.';
      renderTerminalFeed();
      return false;
    }
  }

  function cancelRemainingInBatch(batch, startIndex, reason) {
    for (let j = startIndex; j < batch.items.length; j += 1) {
      const next = batch.items[j];
      if (next.status === 'pending' || next.status === 'confirm' || next.status === 'streaming') {
        next.status = 'cancelled';
        next.cancelReason = reason;
      }
    }
  }

  async function processBatchQueue() {
    if (isQueueRunning) return;
    isQueueRunning = true;

    try {
      while (batchQueue.length > 0) {
        const batch = batchQueue.shift();
        if (!batch || batch.stopped) continue;

        activeBatch = batch;
        batch.pausedForConfirm = false;
        renderChainBar();

        let paused = false;

        for (let i = 0; i < batch.items.length; i += 1) {
          const item = batch.items[i];

          if (batch.stopped || chainStoppedByUser) {
            cancelRemainingInBatch(batch, i, 'Detenido por el usuario.');
            break;
          }

          if (item.status === 'done' || item.status === 'error' || item.status === 'rejected' || item.status === 'cancelled') {
            continue;
          }

          if (item.needsConfirm && !item.approvedByUser) {
            item.status = 'confirm';
            batch.pausedForConfirm = true;
            chainPausedReason = 'confirm';
            paused = true;
            setStatus('Requiere aprobación', 'warn');
            renderTerminalFeed({ scrollTop: true });
            renderChainBar();
            break;
          }

          const ok = await executeSingleItem(item);

          if (!ok && i < batch.items.length - 1) {
            cancelRemainingInBatch(
              batch,
              i + 1,
              `Omitido porque el paso ${i + 1}/${batch.items.length} falló.`,
            );
            renderTerminalFeed();
            break;
          }
        }

        activeBatch = null;

        if (paused) {
          renderChainBar();
          continue;
        }

        if (batch.stopped) {
          renderTerminalFeed();
          renderChainBar();
          continue;
        }

        if (batch.triggeredAutomatically && !batch.countedInChain) {
          if (lastChainActivityAt > 0 && Date.now() - lastChainActivityAt > CHAIN_IDLE_RESET_MS) {
            chainSteps = 0;
          }
          chainSteps += 1;
          batch.countedInChain = true;
          touchChainActivity();
        }

        if (chainPausedReason === 'confirm') {
          chainPausedReason = null;
        }

        if (config?.autoSend && !batch.sentCombined) {
          await sendBatchResultToClaude(batch, true);
          touchChainActivity();
        }

        renderTerminalFeed();
        renderChainBar();
      }
    } finally {
      activeBatch = null;
      isQueueRunning = false;
      renderChainBar();
    }
  }

  function approveConfirmItem(item) {
    item.approvedByUser = true;
    item.status = 'pending';
    chainPausedReason = null;
    chainStoppedByUser = false;

    const batch = item.batch || {
      turnKey: item.turnKey,
      items: [item],
      triggeredAutomatically: false,
      countedInChain: false,
      stopped: false,
      sentCombined: false,
    };
    item.batch = batch;
    batch.stopped = false;
    enqueueBatch(batch);
  }

  async function rejectConfirmItem(item) {
    item.status = 'rejected';
    chainPausedReason = null;

    const batch = item.batch || {
      turnKey: item.turnKey,
      items: [item],
      triggeredAutomatically: false,
      countedInChain: true,
      stopped: false,
      sentCombined: false,
    };
    item.batch = batch;

    const idx = batch.items.indexOf(item);
    if (idx >= 0 && idx < batch.items.length - 1) {
      cancelRemainingInBatch(batch, idx + 1, 'Omitido porque el usuario rechazó el paso anterior.');
    }

    renderTerminalFeed();
    renderChainBar();

    if (config?.autoSend) {
      await sendBatchResultToClaude(batch, true);
    } else {
      setStatus('Comando rechazado', 'warn');
    }
  }

  function renderTerminalFeed({ scrollTop = false } = {}) {
    if (!terminalFeed || !terminalEmpty || !feedCount) return;

    const prevScrollTop = terminalFeed.scrollTop;
    feedCount.textContent = String(feedItems.length);

    if (feedItems.length === 0) {
      terminalFeed.hidden = true;
      terminalEmpty.hidden = false;
      terminalFeed.innerHTML = '';
      return;
    }

    terminalEmpty.hidden = true;
    terminalFeed.hidden = false;
    terminalFeed.innerHTML = '';

    feedItems.forEach((item) => {
      const card = document.createElement('article');
      const cssState = item.status === 'rejected' ? 'error' : item.status;
      card.className = `term-item term-item--${cssState}`;

      const top = document.createElement('div');
      top.className = 'term-item__top';

      const badges = document.createElement('div');
      badges.className = 'term-item__badges';

      const statePill = document.createElement('span');
      if (item.status === 'streaming') {
        statePill.className = 'term-pill term-pill--warn';
        statePill.textContent = 'Recibiendo...';
      } else if (item.status === 'confirm') {
        statePill.className = 'term-pill term-pill--warn';
        statePill.textContent = 'Requiere aprobación';
      } else if (item.status === 'pending') {
        statePill.className = 'term-pill term-pill--warn';
        statePill.textContent = 'Pendiente';
      } else if (item.status === 'running') {
        statePill.className = 'term-pill term-pill--running';
        statePill.textContent = 'Ejecutando';
      } else if (item.status === 'cancelled') {
        statePill.className = 'term-pill';
        statePill.textContent = 'Omitido';
      } else if (item.status === 'rejected') {
        statePill.className = 'term-pill term-pill--err';
        statePill.textContent = 'Rechazado';
      } else if (item.status === 'done') {
        statePill.className = 'term-pill term-pill--ok';
        statePill.textContent = `OK · exit ${item.exitCode ?? 0} · ${item.durationMs ?? 0}ms`;
      } else {
        statePill.className = 'term-pill term-pill--err';
        statePill.textContent =
          item.exitCode !== null && item.exitCode !== -1 ? `ERR · exit ${item.exitCode}` : 'Error';
      }
      badges.appendChild(statePill);

      if (item.stepTotal > 1) {
        const stepPill = document.createElement('span');
        stepPill.className = 'term-pill';
        stepPill.textContent = `${item.stepIndex}/${item.stepTotal}`;
        badges.appendChild(stepPill);
      }

      const langPill = document.createElement('span');
      langPill.className = 'term-pill';
      langPill.textContent = item.language;
      badges.appendChild(langPill);

      if (item.sentState === 'sent') {
        const sentPill = document.createElement('span');
        sentPill.className = 'term-pill term-pill--sent';
        sentPill.textContent = 'Enviado ✓';
        badges.appendChild(sentPill);
      } else if (item.sentState === 'pasted') {
        const sentPill = document.createElement('span');
        sentPill.className = 'term-pill term-pill--sent';
        sentPill.textContent = 'Pegado ✓';
        badges.appendChild(sentPill);
      } else if (item.sentState === 'sending') {
        const sentPill = document.createElement('span');
        sentPill.className = 'term-pill term-pill--running';
        sentPill.textContent = 'Enviando...';
        badges.appendChild(sentPill);
      }

      const timeEl = document.createElement('span');
      timeEl.className = 'term-item__time';
      timeEl.textContent = item.createdAt;

      top.appendChild(badges);
      top.appendChild(timeEl);
      card.appendChild(top);

      if (item.reason) {
        const reasonEl = document.createElement('p');
        reasonEl.className = 'term-item__reason';
        reasonEl.textContent = item.reason;
        card.appendChild(reasonEl);
      }

      if (item.status === 'confirm' && item.confirmReason) {
        const warnEl = document.createElement('p');
        warnEl.className = 'term-item__warn';
        warnEl.textContent = item.confirmReason;
        card.appendChild(warnEl);
      }

      const cmdEl = document.createElement('pre');
      cmdEl.className = 'term-item__cmd';
      cmdEl.textContent = item.command;
      card.appendChild(cmdEl);

      if (item.status === 'running' || item.status === 'streaming') {
        const progWrap = document.createElement('div');
        progWrap.className = 'progress-wrap';

        const progLabel = document.createElement('span');
        progLabel.className = 'progress-label';
        progLabel.textContent =
          item.status === 'streaming'
            ? 'Claude está escribiendo el comando...'
            : config?.autoApprove
              ? 'Ejecutando en CLI local...'
              : 'Esperando aprobación en terminal...';

        const track = document.createElement('div');
        track.className = 'progress-track';
        const bar = document.createElement('div');
        bar.className = 'progress-bar';
        track.appendChild(bar);

        progWrap.appendChild(progLabel);
        progWrap.appendChild(track);
        card.appendChild(progWrap);
      }

      if (item.status === 'done' || item.status === 'error' || item.status === 'cancelled' || item.status === 'rejected') {
        const outText = buildOutputPreview(item);
        const lineCount = outText.split('\n').length;
        const isLongOutput = lineCount > 7 || outText.length > 420;

        const outWrap = document.createElement('div');
        outWrap.className = 'term-item__out-wrap';

        const outLabel = document.createElement('div');
        outLabel.className = 'term-item__out-label';

        const labelSpan = document.createElement('span');
        labelSpan.textContent = isLongOutput ? `Respuesta (${lineCount} líneas)` : 'Respuesta';
        outLabel.appendChild(labelSpan);

        if (isLongOutput) {
          const expandBtn = document.createElement('button');
          expandBtn.type = 'button';
          expandBtn.className = 'term-expand-btn';
          expandBtn.textContent = item.expanded ? 'Contraer' : 'Expandir';
          expandBtn.addEventListener('click', () => {
            item.expanded = !item.expanded;
            renderTerminalFeed();
          });
          outLabel.appendChild(expandBtn);
        }

        const outPre = document.createElement('pre');
        outPre.className = item.expanded ? 'term-item__out term-item__out--expanded' : 'term-item__out';
        outPre.textContent = outText;

        outWrap.appendChild(outLabel);
        outWrap.appendChild(outPre);
        card.appendChild(outWrap);
      }

      const actions = document.createElement('div');
      actions.className = 'term-item__actions';

      if (item.status === 'confirm') {
        const rejectBtn = document.createElement('button');
        rejectBtn.type = 'button';
        rejectBtn.className = 'btn btn--danger btn--xs';
        rejectBtn.textContent = '✕ Rechazar';
        rejectBtn.addEventListener('click', () => {
          void rejectConfirmItem(item);
        });

        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.className = 'btn btn--primary btn--xs';
        approveBtn.textContent = '✓ Aprobar y ejecutar';
        approveBtn.addEventListener('click', () => {
          approveConfirmItem(item);
        });

        actions.appendChild(rejectBtn);
        actions.appendChild(approveBtn);
      } else if (item.status === 'pending' || item.status === 'done' || item.status === 'error' || item.status === 'cancelled') {
        const runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.className = item.status === 'pending' ? 'btn btn--primary btn--xs' : 'btn btn--ghost btn--xs';
        runBtn.textContent = item.status === 'pending' ? '▶ Ejecutar' : '↻ Re-ejecutar';
        runBtn.addEventListener('click', () => {
          item.approvedByUser = true;
          item.status = 'pending';
          item.sentState = 'idle';
          const singleBatch = {
            turnKey: item.turnKey,
            items: [item],
            triggeredAutomatically: false,
            countedInChain: true,
            stopped: false,
            sentCombined: false,
          };
          item.batch = singleBatch;
          enqueueBatch(singleBatch);
        });
        actions.appendChild(runBtn);
      }

      if (item.status === 'done' || item.status === 'error' || item.status === 'rejected') {
        const copyItemBtn = document.createElement('button');
        copyItemBtn.type = 'button';
        copyItemBtn.className = 'btn btn--ghost btn--xs';
        copyItemBtn.textContent = 'Copiar';
        copyItemBtn.addEventListener('click', async () => {
          const textToCopy =
            item.batch && item.batch.items.length > 1
              ? buildBatchMessageForClaude(item.batch)
              : item.formattedForClaude || buildOutputPreview(item);
          const ok = await CTM.copyText(textToCopy);
          copyItemBtn.textContent = ok ? 'Copiado ✓' : 'Error';
          setTimeout(() => {
            copyItemBtn.textContent = 'Copiar';
          }, 1400);
        });
        actions.appendChild(copyItemBtn);

        if (claudeEditorReady && item.sentState !== 'sent') {
          const sendItemBtn = document.createElement('button');
          sendItemBtn.type = 'button';
          sendItemBtn.className = 'btn btn--primary btn--xs';
          sendItemBtn.textContent =
            item.status === 'rejected'
              ? 'Notificar rechazo'
              : item.batch && item.batch.items.length > 1
                ? 'Enviar lote a Claude'
                : 'Enviar a Claude';
          sendItemBtn.addEventListener('click', () => {
            const targetBatch = item.batch || {
              turnKey: item.turnKey,
              items: [item],
              triggeredAutomatically: false,
              countedInChain: true,
              stopped: false,
              sentCombined: false,
            };
            void sendBatchResultToClaude(targetBatch, true);
          });
          actions.appendChild(sendItemBtn);
        }
      }

      if (actions.childNodes.length > 0) {
        card.appendChild(actions);
      }

      terminalFeed.appendChild(card);
    });

    if (scrollTop) {
      scrollFeedToTop();
    } else {
      terminalFeed.scrollTop = prevScrollTop;
    }
  }

  // =========================================================================
  // Escaneo periódico de bloques [CTM:RUN] en claude.ai
  // =========================================================================

  function resetChainStateForNewHumanTurn() {
    clearChainResetTimer();
    chainSteps = 0;
    lastChainActivityAt = 0;
    chainStoppedByUser = false;
    chainPausedReason = null;
    waitingForClaudeReply = false;
    pausedBatches.length = 0;
    renderChainBar();
  }

  function syncProtocolBlocks(data) {
    if (!config) return;
    const convKey = data.convId || `tab:${activeClaudeTabId}`;
    const allBlocks = Array.isArray(data.blocks) ? data.blocks : [];
    const protocolBlocks = allBlocks.filter((b) => b.isProtocol);
    const humanCount = typeof data.humanMessageCount === 'number' ? data.humanMessageCount : 0;
    assistantStreamingNow = Boolean(data.streaming);

    if (currentConvKey === `tab:${activeClaudeTabId}` && data.convId) {
      currentConvKey = data.convId;
    }

    if (convKey !== currentConvKey) {
      currentConvKey = convKey;
      lastSeenHumanCount = humanCount;
      expectedAutoHumanCount = null;
      seededBlockIds.clear();
      handledBlockIds.clear();
      resetChainStateForNewHumanTurn();

      const chronological = [...protocolBlocks].reverse();
      const lastTurnBlocks = [];
      chronological.forEach((block) => {
        if (!block.isStreaming) {
          seededBlockIds.add(block.id);
          if (block.isLastMessage) lastTurnBlocks.push(block);
        }
      });

      if (lastTurnBlocks.length > 0) {
        const seedBatch = {
          turnKey: lastTurnBlocks[0].turnKey,
          items: [],
          triggeredAutomatically: false,
          countedInChain: true,
          stopped: false,
          sentCombined: false,
        };
        const created = lastTurnBlocks.map((b, idx) => {
          const item = createOrUpdateItemFromBlock(b, 'pending', {
            batch: seedBatch,
            stepIndex: idx + 1,
            stepTotal: lastTurnBlocks.length,
          });
          seedBatch.items.push(item);
          return item;
        });
        insertItemsAtTop(created);
        renderTerminalFeed({ scrollTop: true });
      }
      renderChainBar();
      return;
    }

    if (humanCount > lastSeenHumanCount) {
      if (expectedAutoHumanCount !== null && humanCount <= expectedAutoHumanCount) {
        expectedAutoHumanCount = null;
      } else {
        resetChainStateForNewHumanTurn();
      }
      lastSeenHumanCount = humanCount;
    }

    const chronological = [...protocolBlocks].reverse();
    const turnsMap = new Map();

    for (const block of chronological) {
      if (seededBlockIds.has(block.id) || handledBlockIds.has(block.id)) continue;
      const list = turnsMap.get(block.turnKey) || [];
      list.push(block);
      turnsMap.set(block.turnKey, list);
    }

    for (const [turnKey, blocks] of turnsMap.entries()) {
      const stillStreaming = blocks.some((b) => b.isStreaming);

      if (stillStreaming) {
        waitingForClaudeReply = false;
        if (chainSteps > 0) touchChainActivity();
        const streamingItems = blocks.map((b, idx) =>
          createOrUpdateItemFromBlock(b, 'streaming', {
            stepIndex: idx + 1,
            stepTotal: blocks.length,
          }),
        );
        insertItemsAtTop(streamingItems);
        renderTerminalFeed({ scrollTop: true });
        renderChainBar();
        continue;
      }

      waitingForClaudeReply = false;
      blocks.forEach((b) => handledBlockIds.add(b.id));

      const batch = {
        turnKey,
        items: [],
        triggeredAutomatically: config.autoCommand,
        countedInChain: false,
        stopped: false,
        sentCombined: false,
      };

      // Si pasó más del rango de inactividad desde el último comando, reiniciamos el contador de cadena
      if (lastChainActivityAt > 0 && Date.now() - lastChainActivityAt > CHAIN_IDLE_RESET_MS) {
        chainSteps = 0;
        lastChainActivityAt = 0;
        if (chainPausedReason === 'limit') chainPausedReason = null;
      }

      const maxSteps = config.maxChainSteps;
      const canAutoRun = config.autoCommand && !chainStoppedByUser && chainSteps < maxSteps;

      const batchItems = blocks.map((b, idx) => {
        const item = createOrUpdateItemFromBlock(b, 'pending', {
          batch,
          stepIndex: idx + 1,
          stepTotal: blocks.length,
        });
        batch.items.push(item);
        return item;
      });

      insertItemsAtTop(batchItems);
      renderTerminalFeed({ scrollTop: true });

      if (canAutoRun) {
        enqueueBatch(batch);
      } else if (config.autoCommand && chainSteps >= maxSteps && !chainStoppedByUser) {
        chainPausedReason = 'limit';
        pausedBatches.push(batch);
        setStatus(`Límite ${maxSteps} pasos alcanzado`, 'warn');
      } else if (config.autoCommand && chainStoppedByUser) {
        chainPausedReason = 'stopped';
        pausedBatches.push(batch);
      }

      renderChainBar();
    }

    renderChainBar();
  }

  async function pollClaudeTab() {
    const tab = await CTM.queryActiveTab();
    if (!tab || typeof tab.id !== 'number' || !CTM.isClaudeUrl(tab.url)) {
      activeClaudeTabId = null;
      claudeEditorReady = false;
      setClaudePill('idle', 'Sin Claude');
      if (emptySendPromptBtn) emptySendPromptBtn.disabled = true;
      return;
    }

    activeClaudeTabId = tab.id;
    try {
      const ping = await CTM.sendMessageToClaudeTab(tab.id, { type: 'CLAUDE_PING' });
      if (ping && ping.ok && ping.found) {
        claudeEditorReady = true;
        setClaudePill('ok', 'Claude');
        if (emptySendPromptBtn) emptySendPromptBtn.disabled = false;
      } else {
        claudeEditorReady = false;
        setClaudePill('warn', 'Sin input');
        if (emptySendPromptBtn) emptySendPromptBtn.disabled = true;
      }

      const data = await CTM.sendMessageToClaudeTab(tab.id, {
        type: 'CLAUDE_GET_COMMANDS',
        scope: 'all',
      });
      if (data && data.ok) {
        syncProtocolBlocks(data);
      }
    } catch {
      claudeEditorReady = false;
      setClaudePill('warn', 'Recargar');
      if (emptySendPromptBtn) emptySendPromptBtn.disabled = true;
    }
  }

  // =========================================================================
  // Eventos de UI y sincronización con el popup
  // =========================================================================

  cliPillBtn.addEventListener('click', () => {
    void detectCli().then((ok) => {
      setStatus(ok ? `CLI conectada :${config.port}` : 'CLI no detectada', ok ? 'ok' : 'err');
    });
  });

  scanNowBtn.addEventListener('click', () => {
    void pollClaudeTab();
  });

  clearFeedBtn.addEventListener('click', () => {
    feedItems = feedItems.filter(
      (item) => item.status === 'running' || item.status === 'streaming' || item.status === 'confirm',
    );
    renderTerminalFeed();
  });

  closeSidePanelBtn?.addEventListener('click', () => {
    if (activeClaudeTabId !== null) {
      void CTM.sendMessageToClaudeTab(activeClaudeTabId, {
        type: 'CLAUDE_HIDE_DOCK_BANNER',
      }).catch(() => {});
    }
    window.close();
  });

  emptySendPromptBtn?.addEventListener('click', async () => {
    emptySendPromptBtn.disabled = true;
    setStatus('Enviando protocolo CTM...', 'warn');
    try {
      const res = await writeTextToClaude(CTM.buildCtmProtocolPrompt(lastHealth), {
        mode: 'replace',
        autoSend: true,
      });
      if (res && res.ok && res.sent) {
        resetChainStateForNewHumanTurn();
        setStatus('Protocolo CTM enviado ✓', 'ok');
      } else {
        setStatus(res?.error || res?.sendError || 'No se pudo enviar', 'err');
      }
    } finally {
      emptySendPromptBtn.disabled = !claudeEditorReady;
    }
  });

  function handleResetChain() {
    clearChainResetTimer();
    chainSteps = 0;
    lastChainActivityAt = 0;
    waitingForClaudeReply = false;
    chainStoppedByUser = false;
    if (chainPausedReason === 'limit' || chainPausedReason === 'stopped') {
      chainPausedReason = null;
    }
    setStatus(`Contador reseteado (0/${config?.maxChainSteps ?? CTM.DEFAULT_MAX_CHAIN_STEPS}) ✓`, 'ok');
    renderChainBar();
  }

  function handleStopChain() {
    chainStoppedByUser = true;
    chainPausedReason = 'stopped';
    waitingForClaudeReply = false;

    if (activeBatch) activeBatch.stopped = true;
    while (batchQueue.length > 0) {
      const queued = batchQueue.shift();
      if (queued) {
        queued.stopped = true;
        cancelRemainingInBatch(queued, 0, 'Detenido por el usuario.');
      }
    }
    feedItems.forEach((item) => {
      if (item.status === 'confirm') {
        item.status = 'cancelled';
        item.cancelReason = 'Cadena detenida por el usuario.';
      }
    });

    setStatus('Cadena detenida', 'warn');
    renderTerminalFeed();
    renderChainBar();
  }

  function handleResumeChain() {
    chainStoppedByUser = false;
    chainPausedReason = null;
    chainSteps = 0;

    while (pausedBatches.length > 0) {
      const next = pausedBatches.shift();
      if (next && !next.stopped) enqueueBatch(next);
    }

    setStatus('Cadena reanudada ✓', 'ok');
    renderChainBar();
  }

  chainResetBtn?.addEventListener('click', handleResetChain);
  chainStopBtn.addEventListener('click', handleStopChain);
  chainResumeBtn.addEventListener('click', handleResumeChain);

  if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
    chrome.runtime.onMessage.addListener((message) => {
      if (!message || message.type !== 'CTM_DOCK_ACTION') return;

      const confirmItem =
        (message.itemId ? feedItems.find((i) => i.id === message.itemId && i.status === 'confirm') : null) ||
        feedItems.find((i) => i.status === 'confirm');

      switch (message.action) {
        case 'approve':
          if (confirmItem) approveConfirmItem(confirmItem);
          break;
        case 'reject':
          if (confirmItem) void rejectConfirmItem(confirmItem);
          break;
        case 'pause':
          handleStopChain();
          break;
        case 'reset':
          handleResetChain();
          break;
        case 'resume':
          handleResumeChain();
          break;
      }
    });
  }

  CTM.onConfigChanged((next) => {
    const prevPort = config?.port;
    const prevAutoApprove = config?.autoApprove;
    config = next;
    renderModeSummary();
    renderChainBar();

    if (prevPort !== next.port) {
      void detectCli({ silent: true });
    } else if (prevAutoApprove !== next.autoApprove && isConnected && next.token) {
      void CTM.pushAutoApprove(next.port, next.token, next.autoApprove);
    }
  });

  if (typeof chrome !== 'undefined' && chrome.tabs) {
    chrome.tabs.onActivated?.addListener(() => {
      void pollClaudeTab();
    });
    chrome.tabs.onUpdated?.addListener((_tabId, changeInfo, tab) => {
      if (tab.active && (changeInfo.status === 'complete' || changeInfo.url)) {
        void pollClaudeTab();
      }
    });
  }

  void CTM.loadConfig().then(async (cfg) => {
    config = cfg;
    renderModeSummary();
    renderTerminalFeed();
    renderChainBar();
    await Promise.all([detectCli(), pollClaudeTab()]);

    setInterval(() => {
      if (!isConnected) void detectCli({ silent: true });
    }, CLI_POLL_MS);

    setInterval(() => {
      void pollClaudeTab();
    }, CLAUDE_POLL_MS);
  });
})();
