(() => {
  'use strict';

  const CTM = window.CTM;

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

  let state = null;
  let port = null;
  let reconnectTimer = null;
  let statusTimer = null;
  let lastSeenStatusId = 0;
  const expandedItemIds = new Set();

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

  function sendBgMessage(message) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(message, (res) => {
          void chrome.runtime.lastError;
          resolve(res || null);
        });
      } catch {
        resolve(null);
      }
    });
  }

  function setCliPill(kind, text) {
    cliPillBtn.className = `badge badge--${kind} badge--btn`;
    cliPillBtn.textContent = text;
  }

  function setClaudePill(kind, text) {
    claudePill.className = `badge badge--${kind}`;
    claudePill.textContent = text;
  }

  function renderModeSummary(cfg) {
    if (!modeSummary || !cfg) return;
    const cmdTxt = cfg.autoCommand ? 'ON' : 'OFF';
    const sendTxt = cfg.autoSend ? 'ON' : 'OFF';
    modeSummary.textContent = `Auto cmd: ${cmdTxt} · Auto envío: ${sendTxt} · Límite: ${cfg.maxChainSteps}`;
  }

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

  function buildBatchMessageForCopy(item) {
    if (!state || !item.batchId) {
      return item.formattedForClaude || buildOutputPreview(item);
    }
    const summary = state.batchesSummary && state.batchesSummary[item.batchId];
    if (!summary || !Array.isArray(summary.itemIds) || summary.itemIds.length <= 1) {
      return item.formattedForClaude || buildOutputPreview(item);
    }
    if (summary.combinedMessage) return summary.combinedMessage;

    const batchItems = summary.itemIds
      .map((id) => state.feedItems.find((fi) => fi.id === id))
      .filter(Boolean);
    const executed = batchItems.filter(
      (i) => i.status === 'done' || i.status === 'error' || i.status === 'rejected',
    );
    if (executed.length === 0) return item.formattedForClaude || buildOutputPreview(item);

    const total = batchItems.length;
    const parts = [`Resultados del lote (${executed.length}/${total} comandos ejecutados):`];
    batchItems.forEach((bi, idx) => {
      const stepHeader = `\n### Paso ${idx + 1}/${total}${bi.reason ? ` — ${bi.reason}` : ''}`;
      if (bi.status === 'done' || bi.status === 'error') {
        parts.push(stepHeader, bi.formattedForClaude || buildOutputPreview(bi));
      } else if (bi.status === 'rejected') {
        parts.push(
          stepHeader,
          `El usuario rechazó ejecutar este comando:\n\`\`\`${bi.language}\n${bi.command}\n\`\`\``,
        );
      } else if (bi.status === 'cancelled') {
        parts.push(stepHeader, `_(${bi.cancelReason || 'Omitido'})_`);
      }
    });
    return parts.join('\n');
  }

  function renderChainBar() {
    if (!chainBar || !chainStatusText || !chainResumeBtn || !chainStopBtn || !state || !state.config) {
      return;
    }

    const maxSteps = state.config.maxChainSteps;
    const feedItems = state.feedItems || [];
    const hasPendingConfirm = feedItems.some((item) => item.status === 'confirm');
    const isRunningNow = Boolean(state.isQueueRunning);

    if (
      !isRunningNow &&
      !hasPendingConfirm &&
      !state.chainPausedReason &&
      !state.waitingForClaudeReply &&
      state.chainSteps === 0
    ) {
      chainStatusText.textContent = `Cadena · 0/${maxSteps}`;
      chainBar.hidden = true;
      return;
    }

    chainBar.hidden = false;
    let paused = false;
    let showResume = false;
    let showStop = true;
    let text = '';

    if (hasPendingConfirm || state.chainPausedReason === 'confirm') {
      paused = true;
      text = `Cadena pausada (${state.chainSteps}/${maxSteps}) · Requiere aprobación`;
    } else if (state.chainPausedReason === 'limit') {
      paused = true;
      showResume = true;
      chainResumeBtn.textContent = `Continuar (+${maxSteps})`;
      text = `Límite de cadena alcanzado (${state.chainSteps}/${maxSteps})`;
    } else if (state.chainPausedReason === 'stopped' || state.chainStoppedByUser) {
      paused = true;
      showResume = state.hasPausedBatches || feedItems.some((i) => i.status === 'pending');
      chainResumeBtn.textContent = 'Reanudar';
      showStop = false;
      text = `Cadena detenida (${state.chainSteps}/${maxSteps})`;
    } else if (isRunningNow && state.activeBatchInfo) {
      const info = state.activeBatchInfo;
      const batchLabel = info.total > 1 ? ` · Lote ${info.currentIndex}/${info.total}` : '';
      text = `Cadena · Paso ${state.chainSteps + 1}/${maxSteps}${batchLabel}`;
    } else if (state.waitingForClaudeReply || state.assistantStreamingNow) {
      text = `Cadena · Paso ${state.chainSteps}/${maxSteps} · Esperando a Claude...`;
    } else {
      text = `Cadena activa · ${state.chainSteps}/${maxSteps} pasos`;
    }

    chainBar.className = paused ? 'chain-bar chain-bar--paused' : 'chain-bar';
    chainStatusText.textContent = text;
    if (chainResetBtn) chainResetBtn.hidden = state.chainSteps === 0 && state.chainPausedReason !== 'limit';
    chainResumeBtn.hidden = !showResume;
    chainStopBtn.hidden = !showStop;
  }

  function renderTerminalFeed({ scrollTop = false } = {}) {
    if (!terminalFeed || !terminalEmpty || !feedCount || !state) return;

    const feedItems = state.feedItems || [];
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
            : state.config?.autoApprove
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

      if (
        item.status === 'done' ||
        item.status === 'error' ||
        item.status === 'cancelled' ||
        item.status === 'rejected'
      ) {
        const outText = buildOutputPreview(item);
        const lineCount = outText.split('\n').length;
        const isLongOutput = lineCount > 7 || outText.length > 420;
        const isExpanded = expandedItemIds.has(item.id);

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
          expandBtn.textContent = isExpanded ? 'Contraer' : 'Expandir';
          expandBtn.addEventListener('click', () => {
            if (expandedItemIds.has(item.id)) {
              expandedItemIds.delete(item.id);
            } else {
              expandedItemIds.add(item.id);
            }
            renderTerminalFeed();
          });
          outLabel.appendChild(expandBtn);
        }

        const outPre = document.createElement('pre');
        outPre.className = isExpanded ? 'term-item__out term-item__out--expanded' : 'term-item__out';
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
          void sendBgMessage({ type: 'CTM_BG_ITEM_ACTION', action: 'reject', itemId: item.id });
        });

        const approveBtn = document.createElement('button');
        approveBtn.type = 'button';
        approveBtn.className = 'btn btn--primary btn--xs';
        approveBtn.textContent = '✓ Aprobar y ejecutar';
        approveBtn.addEventListener('click', () => {
          void sendBgMessage({ type: 'CTM_BG_ITEM_ACTION', action: 'approve', itemId: item.id });
        });

        actions.appendChild(rejectBtn);
        actions.appendChild(approveBtn);
      } else if (
        item.status === 'pending' ||
        item.status === 'done' ||
        item.status === 'error' ||
        item.status === 'cancelled'
      ) {
        const runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.className = item.status === 'pending' ? 'btn btn--primary btn--xs' : 'btn btn--ghost btn--xs';
        runBtn.textContent = item.status === 'pending' ? '▶ Ejecutar' : '↻ Re-ejecutar';
        runBtn.addEventListener('click', () => {
          void sendBgMessage({ type: 'CTM_BG_ITEM_ACTION', action: 'run', itemId: item.id });
        });
        actions.appendChild(runBtn);
      }

      if (item.status === 'done' || item.status === 'error' || item.status === 'rejected') {
        const copyItemBtn = document.createElement('button');
        copyItemBtn.type = 'button';
        copyItemBtn.className = 'btn btn--ghost btn--xs';
        copyItemBtn.textContent = 'Copiar';
        copyItemBtn.addEventListener('click', async () => {
          const textToCopy = buildBatchMessageForCopy(item);
          const ok = await CTM.copyText(textToCopy);
          copyItemBtn.textContent = ok ? 'Copiado ✓' : 'Error';
          setTimeout(() => {
            copyItemBtn.textContent = 'Copiar';
          }, 1400);
        });
        actions.appendChild(copyItemBtn);

        const batchSummary = item.batchId && state.batchesSummary ? state.batchesSummary[item.batchId] : null;
        const isMultiBatch = Boolean(batchSummary && batchSummary.itemIds && batchSummary.itemIds.length > 1);

        if (state.claudeEditorReady && item.sentState !== 'sent') {
          const sendItemBtn = document.createElement('button');
          sendItemBtn.type = 'button';
          sendItemBtn.className = 'btn btn--primary btn--xs';
          sendItemBtn.textContent =
            item.status === 'rejected'
              ? 'Notificar rechazo'
              : isMultiBatch
                ? 'Enviar lote a Claude'
                : 'Enviar a Claude';
          sendItemBtn.addEventListener('click', () => {
            void sendBgMessage({ type: 'CTM_BG_ITEM_ACTION', action: 'send', itemId: item.id });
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

  function applyState(nextState) {
    if (!nextState) return;
    state = nextState;

    setCliPill(state.cliStatusKind || 'idle', state.cliStatusText || 'CLI...');
    setClaudePill(state.claudeStatusKind || 'idle', state.claudeStatusText || 'Sin Claude');
    renderModeSummary(state.config);

    if (emptySendPromptBtn) {
      emptySendPromptBtn.disabled = !state.claudeEditorReady;
    }

    if (
      state.statusEvent &&
      state.statusEvent.id &&
      state.statusEvent.id !== lastSeenStatusId &&
      Date.now() - state.statusEvent.at < 5000
    ) {
      lastSeenStatusId = state.statusEvent.id;
      setStatus(state.statusEvent.text, state.statusEvent.kind);
    }

    renderTerminalFeed({ scrollTop: Boolean(state.scrollTop) });
    renderChainBar();
  }

  function connectBackgroundPort() {
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }

    try {
      port = chrome.runtime.connect({ name: 'ctm-sidepanel' });
      port.onMessage.addListener((msg) => {
        if (msg && msg.type === 'CTM_STATE_UPDATE' && msg.state) {
          applyState(msg.state);
        }
      });
      port.onDisconnect.addListener(() => {
        port = null;
        reconnectTimer = setTimeout(() => {
          connectBackgroundPort();
        }, 350);
      });
    } catch {
      reconnectTimer = setTimeout(() => {
        connectBackgroundPort();
      }, 600);
    }
  }

  // =========================================================================
  // Eventos de UI (delegados al Service Worker)
  // =========================================================================

  cliPillBtn.addEventListener('click', () => {
    void sendBgMessage({ type: 'CTM_BG_DETECT_CLI', silent: false });
  });

  scanNowBtn.addEventListener('click', () => {
    void sendBgMessage({ type: 'CTM_BG_SCAN_NOW' });
  });

  clearFeedBtn.addEventListener('click', () => {
    void sendBgMessage({ type: 'CTM_BG_CLEAR_FEED' });
  });

  closeSidePanelBtn?.addEventListener('click', () => {
    // El Service Worker continúa ejecutando en segundo plano aunque se cierre el panel
    window.close();
  });

  emptySendPromptBtn?.addEventListener('click', async () => {
    emptySendPromptBtn.disabled = true;
    try {
      await sendBgMessage({ type: 'CTM_BG_SEND_PROMPT' });
    } finally {
      emptySendPromptBtn.disabled = !state?.claudeEditorReady;
    }
  });

  chainResetBtn?.addEventListener('click', () => {
    void sendBgMessage({ type: 'CTM_BG_CHAIN_ACTION', action: 'reset' });
  });

  chainStopBtn.addEventListener('click', () => {
    void sendBgMessage({ type: 'CTM_BG_CHAIN_ACTION', action: 'pause' });
  });

  chainResumeBtn.addEventListener('click', () => {
    void sendBgMessage({ type: 'CTM_BG_CHAIN_ACTION', action: 'resume' });
  });

  // Inicialización
  connectBackgroundPort();
  void sendBgMessage({ type: 'CTM_BG_GET_STATE' }).then((res) => {
    if (res && res.ok && res.state) {
      applyState(res.state);
    }
  });
})();
