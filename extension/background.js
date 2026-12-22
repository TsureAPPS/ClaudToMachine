/* global importScripts, CTM */
'use strict';

importScripts('shared.js');

const SESSION_STATE_KEY = 'ctm_bg_runtime_v1';
const CLI_POLL_MS = 3000;
const CHAIN_IDLE_RESET_MS = 45_000;
const MAX_FEED_ITEMS = 50;
const MAX_TRACKED_BLOCK_IDS = 400;

// ===========================================================================
// Estado en memoria (hidratado desde chrome.storage.session)
// ===========================================================================

let initialized = false;
let initPromise = null;

let config = null;
let isConnected = false;
let isDetecting = false;
let lastHealth = null;
let cliStatusKind = 'idle';
let cliStatusText = 'CLI...';

let activeClaudeTabId = null;
let tabStates = {}; // Record<string, TabState>
let feedItems = [];
let batchesById = {}; // Record<string, Batch>

let chainSteps = 0;
let lastChainActivityAt = 0;
let chainResetTimer = null;
let chainStoppedByUser = false;
let chainPausedReason = null; // null | 'limit' | 'stopped' | 'confirm'
let waitingForClaudeReply = false;
let activeBatchId = null;
let batchQueue = [];
let pausedBatchIds = [];
let isQueueRunning = false;

let lastStatusEvent = null;
let statusSeq = 0;
let cliPollTimer = null;
let persistTimer = null;

const sidepanelPorts = new Set();
const lastDockBannerKeys = new Map(); // tabId -> key
const tabConversations = new Map(); // tabId -> { convTitle, currentModel, currentEffort, messages }

// Identidad de perfil/navegador y soporte multi-ventana/multi-pestaña
const CLIENT_ID_STORAGE_KEY = 'ctm_client_id_v1';
let extensionClientId = '';
let cliPinnedTabId = null;
let knownClaudeTabs = []; // Array<{ tabId, windowId, title, url, active }>

// WebSocket hacia la CLI local (modo Remote Web bidireccional)
const KEEPALIVE_ALARM_NAME = 'ctm-keepalive';
let cliWs = null;
let cliWsHeartbeatTimer = null;
let cliWsReconnectTimer = null;
let remoteActiveScanTimer = null;
let cliWsConnecting = false;
let lastRemotePushKey = '';
let isScanningRemoteTab = false;
let cliSessionAutoApprove = false;

// ===========================================================================
// Persistencia de sesión (sobrevive suspensión del Service Worker en MV3)
// ===========================================================================

function hasSessionStorage() {
  return typeof chrome !== 'undefined' && chrome.storage && chrome.storage.session;
}

function pruneBatches() {
  const referenced = new Set();
  for (const item of feedItems) {
    if (item.batchId) referenced.add(item.batchId);
  }
  for (const id of batchQueue) referenced.add(id);
  for (const id of pausedBatchIds) referenced.add(id);
  if (activeBatchId) referenced.add(activeBatchId);

  for (const id of Object.keys(batchesById)) {
    if (!referenced.has(id)) {
      delete batchesById[id];
    }
  }
}

function trimArrayTail(arr, maxLen) {
  if (!Array.isArray(arr) || arr.length <= maxLen) return Array.isArray(arr) ? arr : [];
  return arr.slice(arr.length - maxLen);
}

function serializeRuntimeState() {
  pruneBatches();

  const serializedTabs = {};
  for (const [key, st] of Object.entries(tabStates)) {
    serializedTabs[key] = {
      tabId: st.tabId,
      url: st.url || '',
      editorReady: Boolean(st.editorReady),
      currentConvKey: st.currentConvKey || null,
      lastSeenHumanCount: Number.isFinite(st.lastSeenHumanCount) ? st.lastSeenHumanCount : 0,
      expectedAutoHumanCount:
        typeof st.expectedAutoHumanCount === 'number' ? st.expectedAutoHumanCount : null,
      streaming: Boolean(st.streaming),
      seededBlockIds: trimArrayTail(st.seededBlockIds, MAX_TRACKED_BLOCK_IDS),
      handledBlockIds: trimArrayTail(st.handledBlockIds, MAX_TRACKED_BLOCK_IDS),
      awaitingInitialHydration: Boolean(st.awaitingInitialHydration),
      lastSeenAt: st.lastSeenAt || Date.now(),
    };
  }

  return {
    activeClaudeTabId,
    tabStates: serializedTabs,
    feedItems: feedItems.slice(0, MAX_FEED_ITEMS),
    batchesById,
    chainSteps,
    lastChainActivityAt,
    chainStoppedByUser,
    chainPausedReason,
    waitingForClaudeReply,
    pausedBatchIds: [...pausedBatchIds],
  };
}

function schedulePersistSession(immediate = false) {
  if (!hasSessionStorage()) return;
  if (persistTimer) {
    clearTimeout(persistTimer);
    persistTimer = null;
  }

  const doSave = () => {
    persistTimer = null;
    try {
      const payload = serializeRuntimeState();
      void chrome.storage.session.set({ [SESSION_STATE_KEY]: payload }).catch(() => {});
    } catch {
      // Ignorar errores de serialización
    }
  };

  if (immediate) {
    doSave();
  } else {
    persistTimer = setTimeout(doSave, 120);
  }
}

async function restoreSessionState() {
  if (!hasSessionStorage()) return;
  try {
    const data = await chrome.storage.session.get(SESSION_STATE_KEY);
    const saved = data && data[SESSION_STATE_KEY];
    if (!saved || typeof saved !== 'object') return;

    activeClaudeTabId = typeof saved.activeClaudeTabId === 'number' ? saved.activeClaudeTabId : null;
    tabStates = saved.tabStates && typeof saved.tabStates === 'object' ? saved.tabStates : {};
    feedItems = Array.isArray(saved.feedItems) ? saved.feedItems.slice(0, MAX_FEED_ITEMS) : [];
    batchesById = saved.batchesById && typeof saved.batchesById === 'object' ? saved.batchesById : {};
    chainSteps = Number.isFinite(saved.chainSteps) ? saved.chainSteps : 0;
    lastChainActivityAt = Number.isFinite(saved.lastChainActivityAt) ? saved.lastChainActivityAt : 0;
    chainStoppedByUser = Boolean(saved.chainStoppedByUser);
    chainPausedReason = saved.chainPausedReason || null;
    waitingForClaudeReply = Boolean(saved.waitingForClaudeReply);
    pausedBatchIds = Array.isArray(saved.pausedBatchIds) ? [...saved.pausedBatchIds] : [];

    // Si el service worker se reinició inesperadamente con items huérfanos en 'running'
    if (!isQueueRunning) {
      for (const item of feedItems) {
        if (item.status === 'running') {
          item.status = 'error';
          item.error = item.error || 'La ejecución se interrumpió al reiniciarse el worker.';
        }
      }
    }

    // Limpiar pestañas que ya no existan
    const existingTabIds = Object.keys(tabStates);
    if (existingTabIds.length > 0 && chrome.tabs && chrome.tabs.get) {
      await Promise.all(
        existingTabIds.map(async (key) => {
          const numId = Number(key);
          if (!Number.isInteger(numId)) {
            delete tabStates[key];
            return;
          }
          try {
            const tab = await chrome.tabs.get(numId);
            if (!tab || !CTM.isClaudeUrl(tab.url)) {
              delete tabStates[key];
            }
          } catch {
            delete tabStates[key];
          }
        }),
      );
    }

    if (activeClaudeTabId !== null && !tabStates[String(activeClaudeTabId)]) {
      activeClaudeTabId = null;
    }

    scheduleChainIdleReset();
  } catch {
    // Iniciar con estado limpio si falla la lectura de sesión
  }
}

async function ensureInitialized() {
  if (initialized) return;
  if (!initPromise) {
    initPromise = (async () => {
      config = await CTM.loadConfig();
      await restoreSessionState();
      initialized = true;
      updateActionBadge();
    })();
  }
  await initPromise;
}

// ===========================================================================
// Helpers de estado, lotes y UI broadcast
// ===========================================================================

function getTabState(tabId) {
  if (typeof tabId !== 'number') return null;
  const key = String(tabId);
  if (!tabStates[key]) {
    tabStates[key] = {
      tabId,
      url: '',
      editorReady: false,
      currentConvKey: null,
      lastSeenHumanCount: 0,
      expectedAutoHumanCount: null,
      streaming: false,
      seededBlockIds: [],
      handledBlockIds: [],
      awaitingInitialHydration: false,
      lastSeenAt: Date.now(),
    };
  }
  return tabStates[key];
}

function getBatch(batchId) {
  return batchId ? batchesById[batchId] || null : null;
}

function getBatchItems(batch) {
  if (!batch || !Array.isArray(batch.itemIds)) return [];
  return batch.itemIds
    .map((id) => feedItems.find((item) => item.id === id))
    .filter(Boolean);
}

function createBatch({ tabId, convKey, turnKey, triggeredAutomatically = false, countedInChain = false }) {
  const id = `batch_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const batch = {
    id,
    tabId: typeof tabId === 'number' ? tabId : activeClaudeTabId,
    convKey: convKey || null,
    turnKey: turnKey || '',
    itemIds: [],
    triggeredAutomatically: Boolean(triggeredAutomatically),
    countedInChain: Boolean(countedInChain),
    stopped: false,
    sentCombined: false,
    pausedForConfirm: false,
    combinedMessage: '',
  };
  batchesById[id] = batch;
  return batch;
}

function anyTabStreaming() {
  return Object.values(tabStates).some((st) => Boolean(st.streaming));
}

function protectClaudeTabFromDiscard(tabId) {
  if (typeof tabId !== 'number' || !chrome?.tabs?.update) return;
  try {
    void chrome.tabs.update(tabId, { autoDiscardable: false }).catch(() => {});
  } catch {
    // Ignorar si la pestaña no admite la propiedad
  }
}

function ensureKeepaliveAlarm(active) {
  if (!chrome?.alarms) return;
  try {
    if (active) {
      chrome.alarms.create(KEEPALIVE_ALARM_NAME, { periodInMinutes: 0.5 });
    } else {
      void chrome.alarms.clear(KEEPALIVE_ALARM_NAME).catch(() => {});
    }
  } catch {
    // Ignorar
  }
}

function detectBrowserLabel() {
  try {
    const brands = navigator?.userAgentData?.brands;
    if (Array.isArray(brands)) {
      const names = brands.map((b) => String(b.brand || ''));
      if (names.some((n) => /brave/i.test(n))) return 'Brave';
      if (names.some((n) => /edge/i.test(n))) return 'Edge';
      if (names.some((n) => /opera/i.test(n))) return 'Opera';
      if (names.some((n) => /vivaldi/i.test(n))) return 'Vivaldi';
    }
    const ua = String(navigator?.userAgent || '');
    if (/Edg\//i.test(ua)) return 'Edge';
    if (/OPR\//i.test(ua)) return 'Opera';
    if (/Vivaldi/i.test(ua)) return 'Vivaldi';
    if (/Brave/i.test(ua)) return 'Brave';
    if (/Chrome\//i.test(ua)) return 'Chrome';
  } catch {
    // Ignorar
  }
  return 'Browser';
}

async function ensureExtensionClientId() {
  if (extensionClientId) return extensionClientId;
  try {
    if (chrome?.storage?.local) {
      const data = await chrome.storage.local.get(CLIENT_ID_STORAGE_KEY);
      if (typeof data[CLIENT_ID_STORAGE_KEY] === 'string' && data[CLIENT_ID_STORAGE_KEY].trim()) {
        extensionClientId = data[CLIENT_ID_STORAGE_KEY].trim();
        return extensionClientId;
      }
      const generated = `ext_${Math.random().toString(36).slice(2, 8)}`;
      extensionClientId = generated;
      await chrome.storage.local.set({ [CLIENT_ID_STORAGE_KEY]: generated });
      return extensionClientId;
    }
  } catch {
    // Ignorar
  }
  extensionClientId = `ext_${Math.random().toString(36).slice(2, 8)}`;
  return extensionClientId;
}

async function refreshKnownClaudeTabs() {
  if (!chrome?.tabs?.query) return knownClaudeTabs;
  try {
    const tabs = await chrome.tabs.query({ url: 'https://claude.ai/*' });
    knownClaudeTabs = tabs
      .filter((t) => typeof t.id === 'number' && CTM.isClaudeUrl(t.url))
      .map((t) => ({
        tabId: t.id,
        windowId: typeof t.windowId === 'number' ? t.windowId : 0,
        title: typeof t.title === 'string' ? t.title.replace(/\s*[-–—]\s*Claude\s*$/i, '').trim() : '',
        url: t.url || '',
        active: Boolean(t.active),
      }));

    // Si la pestaña fijada por la CLI se cerró, limpiar el pin
    if (
      typeof cliPinnedTabId === 'number' &&
      !knownClaudeTabs.some((t) => t.tabId === cliPinnedTabId)
    ) {
      cliPinnedTabId = null;
    }
  } catch {
    // Ignorar
  }
  return knownClaudeTabs;
}

async function resolveTargetClaudeTabId(preferredTabId = null) {
  const effectivePreferred =
    typeof preferredTabId === 'number'
      ? preferredTabId
      : typeof cliPinnedTabId === 'number'
        ? cliPinnedTabId
        : null;

  if (typeof effectivePreferred === 'number') {
    try {
      const tab = await chrome.tabs.get(effectivePreferred);
      if (tab && CTM.isClaudeUrl(tab.url)) {
        protectClaudeTabFromDiscard(effectivePreferred);
        return effectivePreferred;
      }
    } catch {
      if (effectivePreferred === cliPinnedTabId) {
        cliPinnedTabId = null;
      }
    }
  }

  const activeTab = await CTM.queryActiveTab();
  if (activeTab && typeof activeTab.id === 'number' && CTM.isClaudeUrl(activeTab.url)) {
    activeClaudeTabId = activeTab.id;
    protectClaudeTabFromDiscard(activeTab.id);
    return activeTab.id;
  }

  if (typeof activeClaudeTabId === 'number' && tabStates[String(activeClaudeTabId)]) {
    try {
      const tab = await chrome.tabs.get(activeClaudeTabId);
      if (tab && CTM.isClaudeUrl(tab.url)) {
        protectClaudeTabFromDiscard(activeClaudeTabId);
        return activeClaudeTabId;
      }
    } catch {
      delete tabStates[String(activeClaudeTabId)];
      activeClaudeTabId = null;
    }
  }

  const candidates = Object.values(tabStates).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  for (const st of candidates) {
    try {
      const tab = await chrome.tabs.get(st.tabId);
      if (tab && CTM.isClaudeUrl(tab.url)) {
        activeClaudeTabId = st.tabId;
        protectClaudeTabFromDiscard(st.tabId);
        return st.tabId;
      }
    } catch {
      delete tabStates[String(st.tabId)];
    }
  }

  // Fallback directo en Chrome: funciona aunque la ventana esté minimizada o sin foco
  if (chrome?.tabs?.query) {
    try {
      const claudeTabs = await chrome.tabs.query({ url: 'https://claude.ai/*' });
      const preferred = claudeTabs.find((t) => t.active && typeof t.id === 'number') || claudeTabs[0];
      if (preferred && typeof preferred.id === 'number') {
        activeClaudeTabId = preferred.id;
        protectClaudeTabFromDiscard(preferred.id);
        return preferred.id;
      }
    } catch {
      // Ignorar
    }
  }

  return null;
}

function computeClaudePillState() {
  const states = Object.values(tabStates);
  const activeState = activeClaudeTabId !== null ? tabStates[String(activeClaudeTabId)] : null;

  if (activeState) {
    if (activeState.editorReady) {
      return { ready: true, kind: 'ok', text: 'Claude' };
    }
    return { ready: false, kind: 'warn', text: 'Sin input' };
  }

  const anyReady = states.find((st) => st.editorReady);
  if (anyReady) {
    return { ready: true, kind: 'ok', text: 'Claude' };
  }

  if (states.length > 0) {
    return { ready: false, kind: 'warn', text: 'Sin input' };
  }

  return { ready: false, kind: 'idle', text: 'Sin Claude' };
}

function updateActionBadge() {
  if (typeof chrome === 'undefined' || !chrome.action || !chrome.action.setBadgeText) return;
  try {
    const hasConfirm = feedItems.some((item) => item.status === 'confirm');
    const isRunning = Boolean(activeBatchId) || isQueueRunning || feedItems.some((item) => item.status === 'running');

    if (hasConfirm) {
      void chrome.action.setBadgeText({ text: '!' });
      void chrome.action.setBadgeBackgroundColor({ color: '#d99b26' });
    } else if (chainPausedReason === 'limit') {
      void chrome.action.setBadgeText({ text: 'MAX' });
      void chrome.action.setBadgeBackgroundColor({ color: '#d99b26' });
    } else if (isRunning) {
      void chrome.action.setBadgeText({ text: '...' });
      void chrome.action.setBadgeBackgroundColor({ color: '#2f81f7' });
    } else {
      void chrome.action.setBadgeText({ text: '' });
    }
  } catch {
    // Ignorar errores de badge
  }
}

function buildUiStateSnapshot({ scrollTop = false } = {}) {
  const claudePill = computeClaudePillState();
  const activeBatch = getBatch(activeBatchId);
  let activeBatchInfo = null;
  if (activeBatch) {
    const items = getBatchItems(activeBatch);
    const doneCount = items.filter((i) => i.status === 'done' || i.status === 'error').length;
    activeBatchInfo = {
      id: activeBatch.id,
      total: items.length,
      currentIndex: Math.min(doneCount + 1, Math.max(items.length, 1)),
    };
  }

  const batchesSummary = {};
  for (const [id, batch] of Object.entries(batchesById)) {
    batchesSummary[id] = {
      id: batch.id,
      itemIds: batch.itemIds,
      combinedMessage: batch.combinedMessage || '',
    };
  }

  return {
    config,
    isConnected,
    cliStatusKind,
    cliStatusText,
    lastHealth,
    claudeEditorReady: claudePill.ready,
    claudeStatusKind: claudePill.kind,
    claudeStatusText: claudePill.text,
    activeClaudeTabId,
    chainSteps,
    chainStoppedByUser,
    chainPausedReason,
    waitingForClaudeReply,
    assistantStreamingNow: anyTabStreaming(),
    isQueueRunning: Boolean(activeBatchId) || isQueueRunning,
    activeBatchInfo,
    hasPausedBatches: pausedBatchIds.length > 0,
    feedItems,
    batchesSummary,
    statusEvent: lastStatusEvent,
    scrollTop,
  };
}

function broadcastState({ scrollTop = false, persist = true } = {}) {
  updateActionBadge();
  syncAllDockBanners();
  pushRemoteClaudeStateToCli(false);
  if (persist) schedulePersistSession();

  if (sidepanelPorts.size === 0) return;
  const payload = {
    type: 'CTM_STATE_UPDATE',
    state: buildUiStateSnapshot({ scrollTop }),
  };

  for (const port of Array.from(sidepanelPorts)) {
    try {
      port.postMessage(payload);
    } catch {
      sidepanelPorts.delete(port);
    }
  }
}

function emitStatus(text, kind = '') {
  statusSeq += 1;
  lastStatusEvent = {
    id: statusSeq,
    text,
    kind,
    at: Date.now(),
  };
  broadcastState({ persist: false });
}

// ===========================================================================
// Conexión con la CLI local
// ===========================================================================

function ensureCliPollState() {
  if (sidepanelPorts.size > 0 && !cliPollTimer) {
    cliPollTimer = setInterval(() => {
      if (!isConnected) {
        void detectCli({ silent: true });
      }
    }, CLI_POLL_MS);
  } else if (sidepanelPorts.size === 0 && cliPollTimer) {
    clearInterval(cliPollTimer);
    cliPollTimer = null;
  }
}

async function detectCli({ silent = false } = {}) {
  await ensureInitialized();
  if (isDetecting) return isConnected;
  isDetecting = true;
  try {
    if (!silent) {
      cliStatusKind = 'idle';
      cliStatusText = 'CLI...';
      broadcastState({ persist: false });
    }
    const current = await CTM.loadConfig();
    const result = await CTM.detectAndPair(current, { syncAutoApprove: true });

    if (!result.connected) {
      isConnected = false;
      lastHealth = null;
      if (result.reason === 'strict_token') {
        cliStatusKind = 'warn';
        cliStatusText = 'Token';
      } else {
        cliStatusKind = 'err';
        cliStatusText = 'CLI off';
      }
      broadcastState({ persist: false });
      return false;
    }

    isConnected = true;
    lastHealth = result.health;
    config = result.config;
    cliStatusKind = 'ok';
    cliStatusText = `CLI :${result.port}`;
    broadcastState({ persist: false });
    if (Object.keys(tabStates).length > 0) {
      void ensureCliWebSocket();
    }
    return true;
  } finally {
    isDetecting = false;
  }
}

// ===========================================================================
// Puente WebSocket bidireccional hacia la CLI (Modo Remote Web)
// ===========================================================================

function getPrimaryClaudeTabState() {
  if (typeof cliPinnedTabId === 'number' && tabStates[String(cliPinnedTabId)]) {
    return tabStates[String(cliPinnedTabId)];
  }
  if (activeClaudeTabId !== null && tabStates[String(activeClaudeTabId)]) {
    return tabStates[String(activeClaudeTabId)];
  }
  const all = Object.values(tabStates).sort((a, b) => (b.lastSeenAt || 0) - (a.lastSeenAt || 0));
  return all[0] || null;
}

function buildClaudeTabsSummary() {
  const byTabId = new Map();

  for (const kt of knownClaudeTabs) {
    const st = tabStates[String(kt.tabId)] || null;
    const conv = tabConversations.get(kt.tabId) || null;
    const convId =
      st && st.currentConvKey && !String(st.currentConvKey).startsWith('tab:')
        ? st.currentConvKey
        : null;
    byTabId.set(kt.tabId, {
      tabId: kt.tabId,
      windowId: kt.windowId,
      convId,
      convTitle: conv?.convTitle || kt.title || 'Chat de Claude',
      currentModel: conv?.currentModel || null,
      currentEffort: conv?.currentEffort || null,
      url: st?.url || kt.url || '',
      claudeReady: Boolean(st ? st.editorReady : true),
      streaming: Boolean(st && st.streaming),
      activeInBrowser: Boolean(kt.active),
      messageCount: Array.isArray(conv?.messages) ? conv.messages.length : 0,
    });
  }

  for (const st of Object.values(tabStates)) {
    if (byTabId.has(st.tabId)) continue;
    const conv = tabConversations.get(st.tabId) || null;
    const convId =
      st.currentConvKey && !String(st.currentConvKey).startsWith('tab:')
        ? st.currentConvKey
        : null;
    byTabId.set(st.tabId, {
      tabId: st.tabId,
      windowId: 0,
      convId,
      convTitle: conv?.convTitle || 'Chat de Claude',
      currentModel: conv?.currentModel || null,
      currentEffort: conv?.currentEffort || null,
      url: st.url || '',
      claudeReady: Boolean(st.editorReady),
      streaming: Boolean(st.streaming),
      activeInBrowser: st.tabId === activeClaudeTabId,
      messageCount: Array.isArray(conv?.messages) ? conv.messages.length : 0,
    });
  }

  return Array.from(byTabId.values());
}

function buildRemoteClaudePayload() {
  const st = getPrimaryClaudeTabState();
  const conv = st ? tabConversations.get(st.tabId) : null;
  const confirmItem = feedItems.find((item) => item.status === 'confirm') || null;
  const tabs = buildClaudeTabsSummary();

  return {
    clientId: extensionClientId || 'ext_default',
    browserLabel: detectBrowserLabel(),
    activeTabId: st?.tabId ?? tabs[0]?.tabId ?? null,
    tabs,
    connected: Boolean(st || tabs.length > 0),
    claudeReady: Boolean(st && st.editorReady),
    convId: st && st.currentConvKey && !String(st.currentConvKey).startsWith('tab:') ? st.currentConvKey : null,
    convTitle: conv?.convTitle || 'Chat de Claude',
    currentModel: conv?.currentModel || null,
    currentEffort: conv?.currentEffort || null,
    url: st?.url || '',
    streaming: Boolean(st && st.streaming),
    messages: Array.isArray(conv?.messages) ? conv.messages : [],
    pendingConfirm: confirmItem
      ? {
          itemId: confirmItem.id,
          command: confirmItem.command,
          reason: confirmItem.reason || '',
          confirmReason: confirmItem.confirmReason || 'Requiere confirmación',
        }
      : null,
    chainPausedReason: chainPausedReason || null,
    chainSteps,
    maxChainSteps: config?.maxChainSteps ?? CTM.DEFAULT_MAX_CHAIN_STEPS,
  };
}

function pushRemoteClaudeStateToCli(force = false) {
  if (!cliWs || cliWs.readyState !== WebSocket.OPEN) return;
  const state = buildRemoteClaudePayload();
  const key = JSON.stringify(state);
  if (!force && key === lastRemotePushKey) return;
  lastRemotePushKey = key;
  try {
    cliWs.send(JSON.stringify({ type: 'remote_claude_state', state }));
  } catch {
    // Ignorar errores de envío; onclose reconectará
  }
}

function stopRemoteActiveScanLoop() {
  if (remoteActiveScanTimer) {
    clearInterval(remoteActiveScanTimer);
    remoteActiveScanTimer = null;
  }
}

function startRemoteActiveScanLoop() {
  if (remoteActiveScanTimer) return;
  // Este timer corre en el Service Worker (no sufre throttling de pestaña minimizada/oculta)
  remoteActiveScanTimer = setInterval(() => {
    if (!cliWs || cliWs.readyState !== WebSocket.OPEN) {
      stopRemoteActiveScanLoop();
      return;
    }
    if (isScanningRemoteTab) return;
    isScanningRemoteTab = true;
    void (async () => {
      try {
        await refreshKnownClaudeTabs();
        const targetId = await resolveTargetClaudeTabId();
        if (targetId !== null) {
          await scanClaudeTab(targetId);
        }
        pushRemoteClaudeStateToCli(false);
      } finally {
        isScanningRemoteTab = false;
      }
    })();
  }, 1000);
}

function scheduleCliWsReconnect(delayMs = 2500) {
  if (cliWsReconnectTimer) return;
  cliWsReconnectTimer = setTimeout(() => {
    cliWsReconnectTimer = null;
    void (async () => {
      const targetId = await resolveTargetClaudeTabId();
      if (targetId !== null) {
        await ensureCliWebSocket();
      } else {
        ensureKeepaliveAlarm(false);
      }
    })();
  }, delayMs);
}

function closeCliWebSocket() {
  if (cliWsHeartbeatTimer) {
    clearInterval(cliWsHeartbeatTimer);
    cliWsHeartbeatTimer = null;
  }
  if (cliWsReconnectTimer) {
    clearTimeout(cliWsReconnectTimer);
    cliWsReconnectTimer = null;
  }
  stopRemoteActiveScanLoop();
  lastRemotePushKey = '';
  if (cliWs) {
    try {
      cliWs.close();
    } catch {
      // Ignorar
    }
    cliWs = null;
  }
}

async function handleDockActionPayload(action, itemId = null) {
  const confirmItem =
    (itemId ? feedItems.find((i) => i.id === itemId && i.status === 'confirm') : null) ||
    feedItems.find((i) => i.status === 'confirm');

  switch (action) {
    case 'approve':
      if (confirmItem) approveConfirmItem(confirmItem);
      break;
    case 'reject':
      if (confirmItem) await rejectConfirmItem(confirmItem);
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
}

async function handleCliWsMessage(rawText) {
  let msg;
  try {
    msg = JSON.parse(rawText);
  } catch {
    return;
  }
  if (!msg || typeof msg.type !== 'string') return;

  if (msg.type === 'pong') return;

  if (msg.type === 'remote_request_sync') {
    await ensureExtensionClientId();
    await refreshKnownClaudeTabs();
    const targetId = await resolveTargetClaudeTabId();
    if (targetId !== null) {
      await scanClaudeTab(targetId);
    } else {
      await bootstrapOpenClaudeTabs();
    }
    pushRemoteClaudeStateToCli(true);
    return;
  }

  if (msg.type === 'remote_select_tab') {
    const requestedTabId = typeof msg.tabId === 'number' ? msg.tabId : null;
    await refreshKnownClaudeTabs();
    if (requestedTabId !== null) {
      cliPinnedTabId = requestedTabId;
      activeClaudeTabId = requestedTabId;
      await scanClaudeTab(requestedTabId);
    }
    pushRemoteClaudeStateToCli(true);
    return;
  }

  if (msg.type === 'remote_get_transcript') {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const requestedTabId = typeof msg.tabId === 'number' ? msg.tabId : null;
    const targetId = await resolveTargetClaudeTabId(requestedTabId);
    let payload = {
      type: 'remote_transcript_result',
      id,
      ok: false,
      tabId: targetId,
      convTitle: 'Chat de Claude',
      url: '',
      currentModel: null,
      currentEffort: null,
      messages: [],
      error: 'No hay ninguna pestaña de claude.ai abierta en este navegador.',
    };
    if (targetId !== null) {
      try {
        await scanClaudeTab(targetId);
        const st = tabStates[String(targetId)] || null;
        const conv = tabConversations.get(targetId) || null;
        payload = {
          type: 'remote_transcript_result',
          id,
          ok: true,
          tabId: targetId,
          convTitle: conv?.convTitle || 'Chat de Claude',
          url: st?.url || '',
          currentModel: conv?.currentModel || null,
          currentEffort: conv?.currentEffort || null,
          messages: Array.isArray(conv?.messages) ? conv.messages : [],
          error: '',
        };
      } catch (err) {
        payload.error = err instanceof Error ? err.message : 'Error leyendo el historial del chat.';
      }
    }
    if (cliWs && cliWs.readyState === WebSocket.OPEN) {
      cliWs.send(JSON.stringify(payload));
    }
    return;
  }

  if (msg.type === 'remote_send') {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const rawText = typeof msg.text === 'string' ? msg.text : '';
    const mode = msg.mode === 'append' ? 'append' : 'replace';
    const autoSend = msg.autoSend !== false;
    const prependProtocol = Boolean(msg.prependProtocol);
    const requestedTabId = typeof msg.targetTabId === 'number' ? msg.targetTabId : null;

    const targetId = await resolveTargetClaudeTabId(requestedTabId);
    if (targetId === null) {
      if (cliWs && cliWs.readyState === WebSocket.OPEN) {
        cliWs.send(
          JSON.stringify({
            type: 'remote_send_ack',
            id,
            ok: false,
            sent: false,
            error: 'No hay ninguna pestaña de claude.ai abierta en Chrome.',
          }),
        );
      }
      return;
    }

    let finalText = rawText;
    if (prependProtocol) {
      await detectCli({ silent: true });
      finalText = CTM.buildCtmProtocolPrompt(lastHealth, rawText);
    }

    const res = await writeTextToClaude(finalText, { tabId: targetId, mode, autoSend });
    if (res && res.ok && res.sent) {
      // Es un mensaje nuevo del usuario desde la TUI -> reiniciar cadena como turno humano
      const st = getTabState(targetId);
      if (st) st.expectedAutoHumanCount = null;
      resetChainStateForNewHumanTurn();
    }

    if (cliWs && cliWs.readyState === WebSocket.OPEN) {
      cliWs.send(
        JSON.stringify({
          type: 'remote_send_ack',
          id,
          ok: Boolean(res?.ok),
          sent: Boolean(res?.sent),
          error: res?.error || res?.sendError || '',
        }),
      );
    }
    return;
  }

  if (msg.type === 'remote_send_prompt') {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const requestedTabId = typeof msg.targetTabId === 'number' ? msg.targetTabId : null;
    await detectCli({ silent: true });
    const targetId = await resolveTargetClaudeTabId(requestedTabId);
    const res =
      targetId !== null
        ? await writeTextToClaude(CTM.buildCtmProtocolPrompt(lastHealth), {
            tabId: targetId,
            mode: 'replace',
            autoSend: true,
          })
        : { ok: false, error: 'No hay ninguna pestaña de claude.ai abierta.' };

    if (res && res.ok && res.sent) {
      const st = targetId !== null ? getTabState(targetId) : null;
      if (st) st.expectedAutoHumanCount = null;
      resetChainStateForNewHumanTurn();
    }

    if (cliWs && cliWs.readyState === WebSocket.OPEN) {
      cliWs.send(
        JSON.stringify({
          type: 'remote_send_ack',
          id,
          ok: Boolean(res?.ok),
          sent: Boolean(res?.sent),
          error: res?.error || res?.sendError || '',
        }),
      );
    }
    return;
  }

  if (msg.type === 'cli_auto_approve_sync') {
    const nextEnabled = Boolean(msg.enabled);
    cliSessionAutoApprove = nextEnabled;
    if (nextEnabled) {
      // Aprobar inmediatamente cualquier item pendiente en confirmación en Chrome
      const pendingConfirms = feedItems.filter((item) => item.status === 'confirm');
      for (const item of pendingConfirms) {
        approveConfirmItem(item);
      }
    }
    broadcastState({ persist: false });
    return;
  }

  if (msg.type === 'remote_list_models') {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const scope = msg.scope === 'models' || msg.scope === 'efforts' ? msg.scope : 'all';
    const requestedTabId = typeof msg.targetTabId === 'number' ? msg.targetTabId : null;
    const targetId = await resolveTargetClaudeTabId(requestedTabId);
    let res;
    if (targetId === null) {
      res = { ok: false, error: 'No hay ninguna pestaña de claude.ai abierta en Chrome.' };
    } else {
      try {
        res = await CTM.sendMessageToClaudeTab(targetId, { type: 'CLAUDE_LIST_MODELS', scope });
      } catch (err) {
        res = {
          ok: false,
          error: err instanceof Error ? err.message : 'No se pudo consultar los modelos en Claude.',
        };
      }
    }
    if (res && res.ok && targetId !== null) {
      const existing = tabConversations.get(targetId) || { convTitle: 'Chat de Claude', messages: [] };
      tabConversations.set(targetId, {
        ...existing,
        currentModel: res.currentModel || existing.currentModel || null,
        currentEffort: res.currentEffort || existing.currentEffort || null,
      });
      pushRemoteClaudeStateToCli(true);
    }
    if (cliWs && cliWs.readyState === WebSocket.OPEN) {
      cliWs.send(
        JSON.stringify({
          type: 'remote_models_result',
          id,
          scope,
          ok: Boolean(res?.ok),
          currentModel: res?.currentModel || null,
          currentModelName: res?.currentModelName || null,
          currentEffort: res?.currentEffort || null,
          models: Array.isArray(res?.models) ? res.models : [],
          efforts: Array.isArray(res?.efforts) ? res.efforts : [],
          lockedCount: typeof res?.lockedCount === 'number' ? res.lockedCount : 0,
          error: res?.error || '',
        }),
      );
    }
    return;
  }

  if (msg.type === 'remote_select_model') {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const requestedTabId = typeof msg.targetTabId === 'number' ? msg.targetTabId : null;
    const targetId = await resolveTargetClaudeTabId(requestedTabId);
    let res;
    if (targetId === null) {
      res = { ok: false, error: 'No hay ninguna pestaña de claude.ai abierta en Chrome.' };
    } else {
      try {
        res = await CTM.sendMessageToClaudeTab(targetId, {
          type: 'CLAUDE_SELECT_MODEL',
          modelId: typeof msg.modelId === 'string' ? msg.modelId : '',
          modelName: typeof msg.modelName === 'string' ? msg.modelName : '',
          effort: typeof msg.effort === 'string' ? msg.effort : '',
        });
      } catch (err) {
        res = {
          ok: false,
          error: err instanceof Error ? err.message : 'No se pudo cambiar el modelo en Claude.',
        };
      }
    }
    if (res && res.ok && targetId !== null) {
      const existing = tabConversations.get(targetId) || { convTitle: 'Chat de Claude', messages: [] };
      tabConversations.set(targetId, {
        ...existing,
        currentModel: res.currentModel || existing.currentModel || null,
        currentEffort: res.currentEffort || existing.currentEffort || null,
      });
      pushRemoteClaudeStateToCli(true);
    }
    if (cliWs && cliWs.readyState === WebSocket.OPEN) {
      cliWs.send(
        JSON.stringify({
          type: 'remote_model_select_ack',
          id,
          ok: Boolean(res?.ok),
          currentModel: res?.currentModel || null,
          currentModelName: res?.currentModelName || null,
          currentEffort: res?.currentEffort || null,
          selectedName: res?.selectedName || '',
          selectedEffort: res?.selectedEffort || '',
          error: res?.error || '',
        }),
      );
    }
    return;
  }

  if (msg.type === 'remote_dock_action') {
    await handleDockActionPayload(msg.action, msg.itemId || null);
    pushRemoteClaudeStateToCli(true);
  }
}

async function ensureCliWebSocket() {
  await ensureInitialized();
  await ensureExtensionClientId();
  await refreshKnownClaudeTabs();
  if (typeof WebSocket === 'undefined') return;
  const targetTabId = await resolveTargetClaudeTabId();
  if (targetTabId === null) {
    ensureKeepaliveAlarm(false);
    return;
  }
  ensureKeepaliveAlarm(true);

  if (cliWs && (cliWs.readyState === WebSocket.OPEN || cliWs.readyState === WebSocket.CONNECTING)) {
    return;
  }
  if (cliWsConnecting) return;

  cliWsConnecting = true;
  try {
    if (!isConnected || !config?.token) {
      const ok = await detectCli({ silent: true });
      if (!ok || !config?.token) {
        scheduleCliWsReconnect(3000);
        return;
      }
    }

    if (cliWs && (cliWs.readyState === WebSocket.OPEN || cliWs.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const wsUrl = `ws://127.0.0.1:${config.port}/api/ws?token=${encodeURIComponent(config.token)}`;
    const socket = new WebSocket(wsUrl);
    cliWs = socket;

    socket.addEventListener('open', () => {
      if (cliWs !== socket) {
        try {
          socket.close();
        } catch {
          // Ignorar
        }
        return;
      }
      if (cliWsReconnectTimer) {
        clearTimeout(cliWsReconnectTimer);
        cliWsReconnectTimer = null;
      }
      lastRemotePushKey = '';
      if (cliWsHeartbeatTimer) clearInterval(cliWsHeartbeatTimer);
      cliWsHeartbeatTimer = setInterval(() => {
        if (cliWs && cliWs.readyState === WebSocket.OPEN) {
          try {
            cliWs.send(JSON.stringify({ type: 'ping' }));
          } catch {
            // Ignorar
          }
        }
      }, 15_000);
      startRemoteActiveScanLoop();
      void scanClaudeTab(targetTabId).then(() => {
        pushRemoteClaudeStateToCli(true);
      });
    });

    socket.addEventListener('message', (event) => {
      const data = typeof event.data === 'string' ? event.data : '';
      if (data) void handleCliWsMessage(data);
    });

    socket.addEventListener('close', () => {
      if (cliWs === socket) {
        if (cliWsHeartbeatTimer) {
          clearInterval(cliWsHeartbeatTimer);
          cliWsHeartbeatTimer = null;
        }
        stopRemoteActiveScanLoop();
        cliWs = null;
        isConnected = false;
        cliSessionAutoApprove = false;
        lastRemotePushKey = '';
        scheduleCliWsReconnect(2500);
      }
    });

    socket.addEventListener('error', () => {
      // close se disparará a continuación
    });
  } finally {
    cliWsConnecting = false;
  }
}

// ===========================================================================
// Escritura en Claude y banner nativo en el dock
// ===========================================================================

async function writeTextToClaude(text, { tabId = null, mode = 'append', autoSend = false } = {}) {
  const clean = (text || '').trim();
  if (!clean) return { ok: false, error: 'Texto vacío.' };

  const targetTabId = await resolveTargetClaudeTabId(tabId);
  if (targetTabId === null) {
    return { ok: false, error: 'No hay una pestaña de claude.ai lista.' };
  }

  try {
    const res = await CTM.sendMessageToClaudeTab(targetTabId, {
      type: 'CLAUDE_INSERT_TEXT',
      text: clean,
      mode,
      autoSend,
    });

    if (res && res.ok && autoSend && res.sent) {
      const st = getTabState(targetTabId);
      if (st) {
        st.expectedAutoHumanCount = st.lastSeenHumanCount + 1;
        schedulePersistSession();
      }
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
    const isBusy = Boolean(activeBatchId) || isQueueRunning || anyTabStreaming() || hasPendingConfirm;
    if (isBusy) {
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
      broadcastState();
    }
  }, CHAIN_IDLE_RESET_MS);
}

function syncAllDockBanners() {
  if (!config) return;

  const maxSteps = config.maxChainSteps;
  const confirmItem = feedItems.find((item) => item.status === 'confirm');

  let targetTabId = null;
  let payload = null;

  if (confirmItem) {
    targetTabId = typeof confirmItem.tabId === 'number' ? confirmItem.tabId : activeClaudeTabId;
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
    const firstPaused = pausedBatchIds.length > 0 ? getBatch(pausedBatchIds[0]) : null;
    targetTabId =
      firstPaused && typeof firstPaused.tabId === 'number' ? firstPaused.tabId : activeClaudeTabId;
    payload = {
      kind: 'limit',
      itemId: null,
      command: '',
      reason:
        'Se alcanzó el límite de pasos automáticos consecutivos. Puedes continuar, pausar o resetear el contador.',
      confirmReason: `${chainSteps}/${maxSteps} pasos`,
      resumeLabel: `Continuar (+${maxSteps})`,
      stepLabel: `Límite ${chainSteps}/${maxSteps}`,
    };
  }

  const allKnownTabIds = new Set([
    ...Object.values(tabStates).map((s) => s.tabId),
    ...lastDockBannerKeys.keys(),
  ]);
  if (typeof targetTabId === 'number') allKnownTabIds.add(targetTabId);

  for (const tabId of allKnownTabIds) {
    if (typeof tabId !== 'number') continue;
    const isTarget = payload && tabId === targetTabId;
    const nextKey = isTarget ? `${tabId}:${JSON.stringify(payload)}` : `${tabId}:hidden`;
    if (lastDockBannerKeys.get(tabId) === nextKey) continue;
    lastDockBannerKeys.set(tabId, nextKey);

    if (isTarget) {
      void CTM.sendMessageToClaudeTab(tabId, {
        type: 'CLAUDE_SHOW_DOCK_BANNER',
        payload,
      }).catch(() => {
        lastDockBannerKeys.delete(tabId);
      });
    } else {
      void CTM.sendMessageToClaudeTab(tabId, {
        type: 'CLAUDE_HIDE_DOCK_BANNER',
      }).catch(() => {
        lastDockBannerKeys.delete(tabId);
      });
    }
  }
}

// ===========================================================================
// Ejecución de comandos y cola de lotes por turno
// ===========================================================================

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
  const items = getBatchItems(batch);
  const executed = items.filter(
    (i) => i.status === 'done' || i.status === 'error' || i.status === 'rejected',
  );
  if (executed.length === 0) return '';

  if (items.length === 1) {
    const single = executed[0];
    if (single.status === 'rejected') {
      return `El usuario rechazó ejecutar este comando:\n\`\`\`${single.language}\n${single.command}\n\`\`\`\nPropón una alternativa o explica qué necesitas.`;
    }
    return single.formattedForClaude || buildOutputPreview(single);
  }

  const total = items.length;
  const parts = [`Resultados del lote (${executed.length}/${total} comandos ejecutados):`];
  items.forEach((item, idx) => {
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

function findFeedItemByBlock(blockId, convKey) {
  return (
    feedItems.find((item) => item.blockId === blockId && (!convKey || item.convKey === convKey)) ||
    null
  );
}

function createOrUpdateItemFromBlock(
  block,
  status,
  { tabId, convKey, batchId = null, stepIndex = 1, stepTotal = 1 } = {},
) {
  const blockType =
    block.blockType === 'delegate'
      ? 'delegate'
      : block.blockType === 'skill'
        ? 'skill'
        : 'run';
  const sensitivity =
    blockType === 'skill'
      ? { needsConfirm: false, reason: '' }
      : blockType === 'delegate'
        ? {
            needsConfirm: Boolean(block.requiresConfirmByTag),
            reason: block.requiresConfirmByTag ? 'Marcado [CTM:DELEGATE confirm] por Claude' : '',
          }
        : CTM.detectSensitiveCommand(block.command, Boolean(block.requiresConfirmByTag));
  let item = findFeedItemByBlock(block.id, convKey);

  if (!item) {
    item = {
      id: `item_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      blockId: block.id,
      blockType,
      tabId: typeof tabId === 'number' ? tabId : activeClaudeTabId,
      convKey: convKey || null,
      turnKey: block.turnKey,
      batchId,
      stepIndex,
      stepTotal,
      command: block.command,
      reason: block.reason || '',
      language: block.language || (blockType === 'delegate' ? 'acp' : 'bash'),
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
      sentState: 'idle',
    };
  } else {
    item.blockType = blockType;
    if (typeof tabId === 'number') item.tabId = tabId;
    if (convKey) item.convKey = convKey;
    item.command = block.command;
    if (block.reason) item.reason = block.reason;
    if (block.language) item.language = block.language;
    item.needsConfirm = sensitivity.needsConfirm;
    item.confirmReason = sensitivity.reason;
    if (batchId) item.batchId = batchId;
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

function enqueueBatch(batchId) {
  if (!batchId || !batchesById[batchId]) return;
  if (!batchQueue.includes(batchId)) {
    batchQueue.push(batchId);
  }
  void processBatchQueue();
}

async function sendBatchResultToClaude(batch, autoSend = true) {
  if (!batch) return false;
  const items = getBatchItems(batch);
  const message = buildBatchMessageForClaude(batch);
  if (!message) return false;

  batch.combinedMessage = message;
  items.forEach((item) => {
    if (item.status === 'done' || item.status === 'error' || item.status === 'rejected') {
      item.sentState = 'sending';
    }
  });
  broadcastState();

  const res = await writeTextToClaude(message, {
    tabId: batch.tabId,
    mode: 'append',
    autoSend,
  });

  if (res && res.ok) {
    const nextState = autoSend && res.sent ? 'sent' : 'pasted';
    batch.sentCombined = nextState === 'sent';
    items.forEach((item) => {
      if (item.status === 'done' || item.status === 'error' || item.status === 'rejected') {
        item.sentState = autoSend && res.sendError ? 'failed' : nextState;
      }
    });

    if (autoSend && res.sendError) {
      emitStatus(`No se pudo pulsar Enviar: ${res.sendError}`, 'warn');
    } else if (nextState === 'sent') {
      waitingForClaudeReply = true;
      emitStatus('Respuesta enviada ✓', 'ok');
    } else {
      emitStatus('Respuesta pegada ✓', 'ok');
    }
    broadcastState();
    return true;
  }

  items.forEach((item) => {
    if (item.sentState === 'sending') item.sentState = 'failed';
  });
  emitStatus(res?.error || 'Error al enviar a Claude', 'err');
  broadcastState();
  return false;
}

async function executeSingleItem(item) {
  item.status = 'running';
  item.error = '';
  item.sentState = 'idle';
  broadcastState({ scrollTop: true });

  if (!isConnected || !config?.token) {
    const okConn = await detectCli({ silent: true });
    if (!okConn) {
      item.status = 'error';
      item.error = 'CLI no conectada. Inicia claudtomachine en tu terminal.';
      broadcastState();
      return false;
    }
  }

  const sourceName = sidepanelPorts.size > 0 ? 'chrome-sidepanel-terminal' : 'chrome-background-worker';

  // Lectura automática de skill local ([CTM:SKILL])
  if (item.blockType === 'skill') {
    const startedAt = Date.now();
    try {
      let { res, data } = await CTM.readSkillRequest(config.port, config.token, item.command);
      if (res.status === 401) {
        const reconnected = await detectCli({ silent: true });
        if (reconnected) {
          ({ res, data } = await CTM.readSkillRequest(config.port, config.token, item.command));
        }
      }

      if (!res.ok || !data?.ok) {
        item.status = 'error';
        item.exitCode = 1;
        item.durationMs = Date.now() - startedAt;
        item.error = data?.error || `No se pudo leer la skill "${item.command}" (HTTP ${res.status})`;
        item.formattedForClaude = `No se pudo cargar la skill "${item.command}": ${item.error}`;
        broadcastState();
        return false;
      }

      item.exitCode = 0;
      item.durationMs = Date.now() - startedAt;
      item.stdout = data.content || '';
      item.stderr = '';
      item.formattedForClaude = data.formattedForClaude || data.content || '';
      item.status = 'done';
      broadcastState();
      return true;
    } catch {
      isConnected = false;
      cliStatusKind = 'err';
      cliStatusText = 'CLI off';
      item.status = 'error';
      item.error = 'Se perdió la conexión con el servidor local de la CLI al leer la skill.';
      broadcastState();
      return false;
    }
  }

  // Delegación estructurada a agente ACP local ([CTM:DELEGATE])
  if (item.blockType === 'delegate') {
    const delegateBody = {
      prompt: item.command,
      source: sourceName,
    };

    try {
      let { res, data } = await CTM.delegateRequest(config.port, config.token, delegateBody);
      if (res.status === 401) {
        const reconnected = await detectCli({ silent: true });
        if (reconnected) {
          ({ res, data } = await CTM.delegateRequest(config.port, config.token, delegateBody));
        }
      }

      if (!res.ok) {
        item.status = 'error';
        item.error = data.error || `Error HTTP ${res.status}`;
        broadcastState();
        return false;
      }

      item.exitCode = data.ok ? 0 : 1;
      item.durationMs = data.durationMs ?? 0;
      item.stdout = data.output || '';
      item.stderr = data.diagnostic || '';
      item.formattedForClaude = data.formattedForClaude || data.output || '';
      item.status = data.ok ? 'done' : 'error';
      if (!data.ok && data.diagnostic) item.error = data.diagnostic;

      broadcastState();
      return Boolean(data.ok);
    } catch {
      isConnected = false;
      cliStatusKind = 'err';
      cliStatusText = 'CLI off';
      item.status = 'error';
      item.error = 'Se perdió la conexión con el servidor local de la CLI durante la delegación ACP.';
      broadcastState();
      return false;
    }
  }

  const body = {
    command: item.command,
    source: sourceName,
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
      broadcastState();
      return false;
    }

    if (!res.ok) {
      item.status = 'error';
      item.error = data.error || `Error HTTP ${res.status}`;
      broadcastState();
      return false;
    }

    item.exitCode = data.exitCode;
    item.durationMs = data.durationMs;
    item.stdout = data.stdout || '';
    item.stderr = data.stderr || '';
    item.formattedForClaude = data.formattedForClaude || '';
    item.status = data.ok ? 'done' : 'error';
    if (!data.ok && data.timedOut) item.error = 'Tiempo límite agotado.';

    broadcastState();
    return Boolean(data.ok);
  } catch {
    isConnected = false;
    cliStatusKind = 'err';
    cliStatusText = 'CLI off';
    item.status = 'error';
    item.error = 'Se perdió la conexión con el servidor local de la CLI.';
    broadcastState();
    return false;
  }
}

function cancelRemainingInBatch(batch, startIndex, reason) {
  const items = getBatchItems(batch);
  for (let j = startIndex; j < items.length; j += 1) {
    const next = items[j];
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
      const batchId = batchQueue.shift();
      const batch = getBatch(batchId);
      if (!batch || batch.stopped) continue;

      activeBatchId = batch.id;
      batch.pausedForConfirm = false;
      broadcastState();

      const items = getBatchItems(batch);
      let paused = false;

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];

        if (batch.stopped || chainStoppedByUser) {
          cancelRemainingInBatch(batch, i, 'Detenido por el usuario.');
          break;
        }

        if (
          item.status === 'done' ||
          item.status === 'error' ||
          item.status === 'rejected' ||
          item.status === 'cancelled'
        ) {
          continue;
        }

        if (item.needsConfirm && !item.approvedByUser && !cliSessionAutoApprove) {
          item.status = 'confirm';
          batch.pausedForConfirm = true;
          chainPausedReason = 'confirm';
          paused = true;
          emitStatus('Requiere aprobación', 'warn');
          broadcastState({ scrollTop: true });
          break;
        }

        const ok = await executeSingleItem(item);

        if (!ok && i < items.length - 1) {
          cancelRemainingInBatch(
            batch,
            i + 1,
            `Omitido porque el paso ${i + 1}/${items.length} falló.`,
          );
          broadcastState();
          break;
        }
      }

      activeBatchId = null;

      if (paused) {
        broadcastState();
        continue;
      }

      if (batch.stopped) {
        broadcastState();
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

      broadcastState();
    }
  } finally {
    activeBatchId = null;
    isQueueRunning = false;
    broadcastState();
  }
}

function approveConfirmItem(item) {
  if (!item) return;
  item.approvedByUser = true;
  item.status = 'pending';
  chainPausedReason = null;
  chainStoppedByUser = false;

  let batch = getBatch(item.batchId);
  if (!batch) {
    batch = createBatch({
      tabId: item.tabId,
      convKey: item.convKey,
      turnKey: item.turnKey,
      triggeredAutomatically: false,
      countedInChain: false,
    });
    batch.itemIds.push(item.id);
    item.batchId = batch.id;
  }
  batch.stopped = false;
  broadcastState();
  enqueueBatch(batch.id);
}

async function rejectConfirmItem(item) {
  if (!item) return;
  item.status = 'rejected';
  chainPausedReason = null;

  let batch = getBatch(item.batchId);
  if (!batch) {
    batch = createBatch({
      tabId: item.tabId,
      convKey: item.convKey,
      turnKey: item.turnKey,
      triggeredAutomatically: false,
      countedInChain: true,
    });
    batch.itemIds.push(item.id);
    item.batchId = batch.id;
  }

  const idx = batch.itemIds.indexOf(item.id);
  if (idx >= 0 && idx < batch.itemIds.length - 1) {
    cancelRemainingInBatch(batch, idx + 1, 'Omitido porque el usuario rechazó el paso anterior.');
  }

  broadcastState();

  if (config?.autoSend) {
    await sendBatchResultToClaude(batch, true);
  } else {
    emitStatus('Comando rechazado', 'warn');
  }
}

function runManualItem(item) {
  if (!item) return;
  item.approvedByUser = true;
  item.status = 'pending';
  item.sentState = 'idle';

  const singleBatch = createBatch({
    tabId: item.tabId,
    convKey: item.convKey,
    turnKey: item.turnKey,
    triggeredAutomatically: false,
    countedInChain: true,
  });
  singleBatch.itemIds.push(item.id);
  item.batchId = singleBatch.id;
  broadcastState();
  enqueueBatch(singleBatch.id);
}

async function sendManualItem(item) {
  if (!item) return;
  let targetBatch = getBatch(item.batchId);
  if (!targetBatch) {
    targetBatch = createBatch({
      tabId: item.tabId,
      convKey: item.convKey,
      turnKey: item.turnKey,
      triggeredAutomatically: false,
      countedInChain: true,
    });
    targetBatch.itemIds.push(item.id);
    item.batchId = targetBatch.id;
  }
  await sendBatchResultToClaude(targetBatch, true);
}

// ===========================================================================
// Sincronización de bloques [CTM:RUN] desde claude.ai
// ===========================================================================

function resetChainStateForNewHumanTurn() {
  clearChainResetTimer();
  chainSteps = 0;
  lastChainActivityAt = 0;
  chainStoppedByUser = false;
  chainPausedReason = null;
  waitingForClaudeReply = false;
  pausedBatchIds.length = 0;
  broadcastState();
}

function syncProtocolBlocks(tabId, data, { editorReady = null, url = '' } = {}) {
  if (!config || typeof tabId !== 'number') return;

  const st = getTabState(tabId);
  st.lastSeenAt = Date.now();
  if (typeof editorReady === 'boolean') st.editorReady = editorReady;
  if (url) st.url = url;
  if (activeClaudeTabId === null) activeClaudeTabId = tabId;

  if (Array.isArray(data.messages) || typeof data.convTitle === 'string') {
    const prevConv = tabConversations.get(tabId);
    tabConversations.set(tabId, {
      convTitle: typeof data.convTitle === 'string' && data.convTitle ? data.convTitle : 'Chat de Claude',
      currentModel:
        typeof data.currentModel === 'string' && data.currentModel
          ? data.currentModel
          : prevConv?.currentModel || null,
      currentEffort:
        typeof data.currentEffort === 'string' && data.currentEffort
          ? data.currentEffort
          : prevConv?.currentEffort || null,
      messages: Array.isArray(data.messages) ? data.messages : [],
    });
  }
  void ensureCliWebSocket();

  const convKey = data.convId || `tab:${tabId}`;
  const allBlocks = Array.isArray(data.blocks) ? data.blocks : [];
  const protocolBlocks = allBlocks.filter((b) => b.isProtocol);
  const humanCount = typeof data.humanMessageCount === 'number' ? data.humanMessageCount : 0;
  st.streaming = Boolean(data.streaming);

  // Continuidad al pasar de /new (sin convId) al chat recién creado con data-conv-id
  // Evita promover si el usuario navegó desde /new a una conversación antigua del historial
  const isFreshNewChatTransition =
    st.currentConvKey === `tab:${tabId}` &&
    Boolean(data.convId) &&
    (Boolean(data.streaming) || (humanCount === 1 && (data.totalMessages || 0) === 0));

  if (isFreshNewChatTransition) {
    const oldKey = st.currentConvKey;
    st.currentConvKey = data.convId;
    for (const item of feedItems) {
      if (item.tabId === tabId && item.convKey === oldKey) {
        item.convKey = data.convId;
      }
    }
    for (const batch of Object.values(batchesById)) {
      if (batch.tabId === tabId && batch.convKey === oldKey) {
        batch.convKey = data.convId;
      }
    }
  }

  const seedInitialConversationBlocks = (blocksToSeed) => {
    const chronological = [...blocksToSeed].reverse();
    const lastTurnBlocks = [];
    chronological.forEach((block) => {
      if (!block.isStreaming) {
        if (!st.seededBlockIds.includes(block.id)) {
          st.seededBlockIds.push(block.id);
        }
        if (block.isLastMessage) lastTurnBlocks.push(block);
      }
    });

    if (lastTurnBlocks.length > 0) {
      const seedBatch = createBatch({
        tabId,
        convKey,
        turnKey: lastTurnBlocks[0].turnKey,
        triggeredAutomatically: false,
        countedInChain: true,
      });
      const created = lastTurnBlocks.map((b, idx) => {
        const item = createOrUpdateItemFromBlock(b, 'pending', {
          tabId,
          convKey,
          batchId: seedBatch.id,
          stepIndex: idx + 1,
          stepTotal: lastTurnBlocks.length,
        });
        seedBatch.itemIds.push(item.id);
        return item;
      });
      insertItemsAtTop(created);
      broadcastState({ scrollTop: true });
      return;
    }

    broadcastState();
  };

  if (convKey !== st.currentConvKey) {
    st.currentConvKey = convKey;
    st.lastSeenHumanCount = humanCount;
    st.expectedAutoHumanCount = null;
    st.seededBlockIds = [];
    st.handledBlockIds = [];
    st.awaitingInitialHydration = Boolean(data.convId) && (data.totalMessages || 0) === 0;
    resetChainStateForNewHumanTurn();

    if (st.awaitingInitialHydration) {
      broadcastState();
      return;
    }

    seedInitialConversationBlocks(protocolBlocks);
    return;
  }

  if (st.awaitingInitialHydration) {
    if ((data.totalMessages || 0) === 0) {
      broadcastState({ persist: false });
      return;
    }
    st.awaitingInitialHydration = false;
    st.lastSeenHumanCount = humanCount;
    seedInitialConversationBlocks(protocolBlocks);
    return;
  }

  if (humanCount > st.lastSeenHumanCount) {
    if (st.expectedAutoHumanCount !== null && humanCount <= st.expectedAutoHumanCount) {
      st.expectedAutoHumanCount = null;
    } else {
      resetChainStateForNewHumanTurn();
    }
    st.lastSeenHumanCount = humanCount;
  }

  const seededSet = new Set(st.seededBlockIds);
  const handledSet = new Set(st.handledBlockIds);
  const chronological = [...protocolBlocks].reverse();
  const turnsMap = new Map();

  for (const block of chronological) {
    if (seededSet.has(block.id) || handledSet.has(block.id)) continue;
    const list = turnsMap.get(block.turnKey) || [];
    list.push(block);
    turnsMap.set(block.turnKey, list);
  }

  let changed = false;

  for (const [turnKey, blocks] of turnsMap.entries()) {
    const stillStreaming = blocks.some((b) => b.isStreaming);

    if (stillStreaming) {
      waitingForClaudeReply = false;
      if (chainSteps > 0) touchChainActivity();
      const streamingItems = blocks.map((b, idx) =>
        createOrUpdateItemFromBlock(b, 'streaming', {
          tabId,
          convKey,
          stepIndex: idx + 1,
          stepTotal: blocks.length,
        }),
      );
      insertItemsAtTop(streamingItems);
      broadcastState({ scrollTop: true });
      changed = true;
      continue;
    }

    waitingForClaudeReply = false;
    blocks.forEach((b) => {
      if (!handledSet.has(b.id)) {
        handledSet.add(b.id);
        st.handledBlockIds.push(b.id);
      }
    });

    const batch = createBatch({
      tabId,
      convKey,
      turnKey,
      triggeredAutomatically: config.autoCommand,
      countedInChain: false,
    });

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
        tabId,
        convKey,
        batchId: batch.id,
        stepIndex: idx + 1,
        stepTotal: blocks.length,
      });
      batch.itemIds.push(item.id);
      return item;
    });

    insertItemsAtTop(batchItems);
    broadcastState({ scrollTop: true });
    changed = true;

    if (canAutoRun) {
      enqueueBatch(batch.id);
    } else if (config.autoCommand && chainSteps >= maxSteps && !chainStoppedByUser) {
      chainPausedReason = 'limit';
      pausedBatchIds.push(batch.id);
      emitStatus(`Límite ${maxSteps} pasos alcanzado`, 'warn');
    } else if (config.autoCommand && chainStoppedByUser) {
      chainPausedReason = 'stopped';
      pausedBatchIds.push(batch.id);
    }

    broadcastState();
  }

  if (!changed) {
    broadcastState();
  }
}

async function scanClaudeTab(tabId, url = '') {
  await ensureInitialized();
  if (typeof tabId !== 'number') return false;
  protectClaudeTabFromDiscard(tabId);

  try {
    const ping = await CTM.sendMessageToClaudeTab(tabId, { type: 'CLAUDE_PING' });
    const editorReady = Boolean(ping && ping.ok && ping.found);
    const data = await CTM.sendMessageToClaudeTab(tabId, {
      type: 'CLAUDE_GET_COMMANDS',
      scope: 'all',
    });
    if (data && data.ok) {
      syncProtocolBlocks(tabId, data, {
        editorReady,
        url: ping?.url || url,
      });
      return true;
    }
  } catch {
    const st = tabStates[String(tabId)];
    if (st) {
      st.editorReady = false;
      broadcastState();
    }
  }
  return false;
}

async function bootstrapOpenClaudeTabs() {
  await ensureInitialized();
  if (!chrome.tabs || !chrome.tabs.query) return;
  try {
    const tabs = await chrome.tabs.query({ url: 'https://claude.ai/*' });
    for (const tab of tabs) {
      if (typeof tab.id !== 'number') continue;
      if (tab.active) activeClaudeTabId = tab.id;
      await scanClaudeTab(tab.id, tab.url || '');
    }
  } catch {
    // Ignorar errores de consulta
  }
}

// ===========================================================================
// Controles de cadena
// ===========================================================================

function handleResetChain() {
  clearChainResetTimer();
  chainSteps = 0;
  lastChainActivityAt = 0;
  waitingForClaudeReply = false;
  chainStoppedByUser = false;
  if (chainPausedReason === 'limit' || chainPausedReason === 'stopped') {
    chainPausedReason = null;
  }
  emitStatus(`Contador reseteado (0/${config?.maxChainSteps ?? CTM.DEFAULT_MAX_CHAIN_STEPS}) ✓`, 'ok');
  broadcastState();
}

function handleStopChain() {
  chainStoppedByUser = true;
  chainPausedReason = 'stopped';
  waitingForClaudeReply = false;

  const activeBatch = getBatch(activeBatchId);
  if (activeBatch) activeBatch.stopped = true;

  while (batchQueue.length > 0) {
    const queuedId = batchQueue.shift();
    const queued = getBatch(queuedId);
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

  emitStatus('Cadena detenida', 'warn');
  broadcastState();
}

function handleResumeChain() {
  chainStoppedByUser = false;
  chainPausedReason = null;
  chainSteps = 0;

  while (pausedBatchIds.length > 0) {
    const nextId = pausedBatchIds.shift();
    const next = getBatch(nextId);
    if (next && !next.stopped) enqueueBatch(next.id);
  }

  emitStatus('Cadena reanudada ✓', 'ok');
  broadcastState();
}

// ===========================================================================
// Listeners de Chrome (mensajes, puertos, pestañas, configuración y ciclo de vida)
// ===========================================================================

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'ctm-sidepanel') return;
  sidepanelPorts.add(port);

  port.onDisconnect.addListener(() => {
    sidepanelPorts.delete(port);
    ensureCliPollState();
  });

  void ensureInitialized().then(async () => {
    ensureCliPollState();
    try {
      port.postMessage({
        type: 'CTM_STATE_UPDATE',
        state: buildUiStateSnapshot(),
      });
    } catch {
      sidepanelPorts.delete(port);
      return;
    }

    await Promise.all([
      detectCli({ silent: true }),
      (async () => {
        const targetId = await resolveTargetClaudeTabId();
        if (targetId !== null) {
          await scanClaudeTab(targetId);
        } else {
          await bootstrapOpenClaudeTabs();
        }
      })(),
    ]);
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string') return;

  if (message.type === 'CTM_CLAUDE_SNAPSHOT') {
    const tabId = sender?.tab?.id;
    if (typeof tabId !== 'number') return;
    void ensureInitialized().then(() => {
      if (sender.tab?.active) {
        activeClaudeTabId = tabId;
      }
      if (message.data && message.data.ok) {
        syncProtocolBlocks(tabId, message.data, {
          editorReady: Boolean(message.editorReady),
          url: message.url || sender.tab?.url || '',
        });
      }
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'CTM_ENSURE_CLI_LINK') {
    const tabId = sender?.tab?.id;
    if (typeof tabId !== 'number') return;
    void ensureInitialized().then(() => {
      const st = getTabState(tabId);
      st.lastSeenAt = Date.now();
      if (typeof message.editorReady === 'boolean') st.editorReady = message.editorReady;
      if (message.url) st.url = message.url;
      if (sender.tab?.active || activeClaudeTabId === null) {
        activeClaudeTabId = tabId;
      }
      void ensureCliWebSocket();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'CTM_DOCK_ACTION') {
    void ensureInitialized().then(async () => {
      await handleDockActionPayload(message.action, message.itemId || null);
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'CTM_BG_GET_STATE') {
    void ensureInitialized().then(() => {
      sendResponse({ ok: true, state: buildUiStateSnapshot() });
    });
    return true;
  }

  if (message.type === 'CTM_BG_DETECT_CLI') {
    void ensureInitialized().then(async () => {
      const ok = await detectCli({ silent: Boolean(message.silent) });
      if (!message.silent) {
        emitStatus(ok ? `CLI conectada :${config.port}` : 'CLI no detectada', ok ? 'ok' : 'err');
      }
      sendResponse({ ok, state: buildUiStateSnapshot() });
    });
    return true;
  }

  if (message.type === 'CTM_BG_SCAN_NOW') {
    void ensureInitialized().then(async () => {
      const targetId = await resolveTargetClaudeTabId();
      if (targetId !== null) {
        await scanClaudeTab(targetId);
      } else {
        await bootstrapOpenClaudeTabs();
      }
      sendResponse({ ok: true, state: buildUiStateSnapshot() });
    });
    return true;
  }

  if (message.type === 'CTM_BG_CLEAR_FEED') {
    void ensureInitialized().then(() => {
      feedItems = feedItems.filter(
        (item) => item.status === 'running' || item.status === 'streaming' || item.status === 'confirm',
      );
      broadcastState();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'CTM_BG_SEND_PROMPT') {
    void ensureInitialized().then(async () => {
      await detectCli({ silent: true });
      emitStatus('Enviando protocolo CTM...', 'warn');
      const res = await writeTextToClaude(CTM.buildCtmProtocolPrompt(lastHealth), {
        mode: 'replace',
        autoSend: true,
      });
      if (res && res.ok && res.sent) {
        resetChainStateForNewHumanTurn();
        emitStatus('Protocolo CTM enviado ✓', 'ok');
      } else {
        emitStatus(res?.error || res?.sendError || 'No se pudo enviar', 'err');
      }
      sendResponse({ ok: Boolean(res?.ok && res?.sent), res });
    });
    return true;
  }

  if (message.type === 'CTM_BG_CHAIN_ACTION') {
    void ensureInitialized().then(() => {
      if (message.action === 'reset') handleResetChain();
      else if (message.action === 'pause') handleStopChain();
      else if (message.action === 'resume') handleResumeChain();
      sendResponse({ ok: true });
    });
    return true;
  }

  if (message.type === 'CTM_BG_ITEM_ACTION') {
    void ensureInitialized().then(async () => {
      const item = feedItems.find((i) => i.id === message.itemId);
      if (!item) {
        sendResponse({ ok: false, error: 'Item no encontrado.' });
        return;
      }
      if (message.action === 'approve') {
        approveConfirmItem(item);
      } else if (message.action === 'reject') {
        await rejectConfirmItem(item);
      } else if (message.action === 'run') {
        runManualItem(item);
      } else if (message.action === 'send') {
        await sendManualItem(item);
      }
      sendResponse({ ok: true });
    });
    return true;
  }
});

CTM.onConfigChanged((next) => {
  void ensureInitialized().then(() => {
    const prevPort = config?.port;
    const prevToken = config?.token;
    const prevAutoApprove = config?.autoApprove;
    config = next;
    broadcastState({ persist: false });

    if (prevPort !== next.port || prevToken !== next.token) {
      closeCliWebSocket();
      void detectCli({ silent: true });
    } else if (prevAutoApprove !== next.autoApprove && isConnected && next.token) {
      void CTM.pushAutoApprove(next.port, next.token, next.autoApprove);
    }
  });
});

if (typeof chrome !== 'undefined' && chrome.tabs) {
  chrome.tabs.onActivated?.addListener(({ tabId }) => {
    void ensureInitialized().then(async () => {
      try {
        const tab = await chrome.tabs.get(tabId);
        if (tab && CTM.isClaudeUrl(tab.url)) {
          activeClaudeTabId = tabId;
          await scanClaudeTab(tabId, tab.url);
        } else {
          broadcastState({ persist: false });
        }
      } catch {
        // Ignorar
      }
    });
  });

  chrome.tabs.onUpdated?.addListener((tabId, changeInfo, tab) => {
    if (!tab) return;
    if (CTM.isClaudeUrl(tab.url)) {
      if (changeInfo.status === 'complete' || changeInfo.url) {
        void ensureInitialized().then(async () => {
          if (tab.active) activeClaudeTabId = tabId;
          await scanClaudeTab(tabId, tab.url);
        });
      }
    } else if (tabStates[String(tabId)] && changeInfo.url) {
      delete tabStates[String(tabId)];
      tabConversations.delete(tabId);
      lastDockBannerKeys.delete(tabId);
      if (activeClaudeTabId === tabId) activeClaudeTabId = null;
      broadcastState();
      if (Object.keys(tabStates).length === 0) closeCliWebSocket();
    }
  });

  chrome.tabs.onRemoved?.addListener((tabId) => {
    void ensureInitialized().then(() => {
      if (tabStates[String(tabId)]) {
        delete tabStates[String(tabId)];
        tabConversations.delete(tabId);
        lastDockBannerKeys.delete(tabId);
        if (activeClaudeTabId === tabId) activeClaudeTabId = null;
        broadcastState();
        if (Object.keys(tabStates).length === 0) closeCliWebSocket();
      }
    });
  });
}

if (chrome?.alarms?.onAlarm) {
  chrome.alarms.onAlarm.addListener((alarm) => {
    if (alarm.name !== KEEPALIVE_ALARM_NAME) return;
    void ensureInitialized().then(async () => {
      const targetId = await resolveTargetClaudeTabId();
      if (targetId === null) {
        ensureKeepaliveAlarm(false);
        closeCliWebSocket();
        return;
      }
      await scanClaudeTab(targetId);
      await ensureCliWebSocket();
    });
  });
}

chrome.runtime.onInstalled?.addListener(() => {
  void bootstrapOpenClaudeTabs();
});

chrome.runtime.onStartup?.addListener(() => {
  void bootstrapOpenClaudeTabs();
});

void ensureInitialized().then(async () => {
  await detectCli({ silent: true });
  await bootstrapOpenClaudeTabs();
  await ensureCliWebSocket();
});
