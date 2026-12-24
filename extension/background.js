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

const MAX_TRACKED_CONVS = 25;
const CONV_SWITCH_HYDRATION_GRACE_MS = 2200;

let activeClaudeTabId = null;
let tabStates = {}; // Record<string, TabState>
let knownBlocksByConv = {}; // Record<convKey, string[]> — memoria persistente por chat para no re-ejecutar bloques al volver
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
const SAVED_ACCOUNTS_STORAGE_KEY = 'ctm_saved_accounts_v1';
const IGNORED_CLAUDE_COOKIES = new Set([
  '__cf_bm',
  'cf_clearance',
  '_cfuvid',
  'cf_chl_rc_m',
  'cf_chl_rc_ni',
]);
let extensionClientId = '';
let cliPinnedTabId = null;
let lastInspectedBrowserTabId = null;
let knownClaudeTabs = []; // Array<{ tabId, windowId, title, url, active }>
let cachedPublicSavedAccounts = []; // Metadata pública sin cookies (para CLI/TUI)
let autoRotateInFlight = false;
let lastAutoRotateAt = 0;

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
let latestUsageCalibration = null;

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
      convSwitchedAt: st.convSwitchedAt || 0,
      lastSeenAt: st.lastSeenAt || Date.now(),
    };
  }

  const trimmedKnownConvs = {};
  const convKeys = Object.keys(knownBlocksByConv).slice(-MAX_TRACKED_CONVS);
  for (const ck of convKeys) {
    trimmedKnownConvs[ck] = trimArrayTail(knownBlocksByConv[ck], MAX_TRACKED_BLOCK_IDS);
  }

  return {
    activeClaudeTabId,
    tabStates: serializedTabs,
    knownBlocksByConv: trimmedKnownConvs,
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
    knownBlocksByConv =
      saved.knownBlocksByConv && typeof saved.knownBlocksByConv === 'object'
        ? saved.knownBlocksByConv
        : {};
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
      convSwitchedAt: 0,
      lastSeenAt: Date.now(),
    };
  }
  return tabStates[key];
}

function rememberBlockForConv(convKey, blockId) {
  if (!convKey || !blockId) return;
  if (!Array.isArray(knownBlocksByConv[convKey])) {
    const keys = Object.keys(knownBlocksByConv);
    if (keys.length >= MAX_TRACKED_CONVS) {
      delete knownBlocksByConv[keys[0]];
    }
    knownBlocksByConv[convKey] = [];
  }
  const list = knownBlocksByConv[convKey];
  if (!list.includes(blockId)) {
    list.push(blockId);
    if (list.length > MAX_TRACKED_BLOCK_IDS) {
      knownBlocksByConv[convKey] = list.slice(-MAX_TRACKED_BLOCK_IDS);
    }
  }
}

function isBlockKnownForConv(convKey, blockId) {
  if (!convKey || !blockId) return false;
  const list = knownBlocksByConv[convKey];
  return Array.isArray(list) && list.includes(blockId);
}

function isBatchStillOnActiveConversation(batch) {
  if (!batch) return false;
  const st = typeof batch.tabId === 'number' ? tabStates[String(batch.tabId)] : null;
  if (!st) return false;
  if (batch.convKey && st.currentConvKey && batch.convKey !== st.currentConvKey) {
    return false;
  }
  return true;
}

async function verifyTabMatchesConvKey(tabId, expectedConvKey) {
  if (typeof tabId !== 'number') return false;
  const st = tabStates[String(tabId)];
  if (!st) return false;
  if (expectedConvKey && st.currentConvKey && st.currentConvKey !== expectedConvKey) {
    return false;
  }
  try {
    const tab = await chrome.tabs.get(tabId);
    if (!tab || !CTM.isClaudeUrl(tab.url)) return false;
    if (expectedConvKey && !String(expectedConvKey).startsWith('tab:')) {
      const m = String(tab.url || '').match(/\/chat\/([^/?#]+)/i);
      const urlConvId = m ? m[1] : null;
      if (urlConvId && urlConvId !== expectedConvKey) {
        return false;
      }
      if (!urlConvId && /\/new(?:[/?#]|$)/i.test(String(tab.url || ''))) {
        return false;
      }
    }
  } catch {
    return false;
  }
  return true;
}

function abortBatchesForTab(tabId, oldConvKey, reason = 'Cambiaste de conversación.') {
  if (typeof tabId !== 'number') return;

  // 1) Detener el lote activo si pertenece a esta pestaña/conversación anterior
  const active = getBatch(activeBatchId);
  if (active && active.tabId === tabId && (!oldConvKey || active.convKey === oldConvKey)) {
    active.stopped = true;
    cancelRemainingInBatch(active, 0, reason);
  }

  // 2) Purgar lotes en cola de esta pestaña/conversación anterior
  for (let i = batchQueue.length - 1; i >= 0; i -= 1) {
    const b = getBatch(batchQueue[i]);
    if (b && b.tabId === tabId && (!oldConvKey || b.convKey === oldConvKey)) {
      b.stopped = true;
      cancelRemainingInBatch(b, 0, reason);
      batchQueue.splice(i, 1);
    }
  }

  // 3) Purgar lotes pausados de esta pestaña/conversación anterior
  for (let i = pausedBatchIds.length - 1; i >= 0; i -= 1) {
    const b = getBatch(pausedBatchIds[i]);
    if (b && b.tabId === tabId && (!oldConvKey || b.convKey === oldConvKey)) {
      b.stopped = true;
      cancelRemainingInBatch(b, 0, reason);
      pausedBatchIds.splice(i, 1);
    }
  }

  // 4) Cancelar items pendientes/confirmación/streaming que pertenecían al chat anterior
  for (const item of feedItems) {
    if (item.tabId === tabId && (!oldConvKey || item.convKey === oldConvKey)) {
      if (item.status === 'confirm' || item.status === 'pending' || item.status === 'streaming') {
        item.status = 'cancelled';
        item.cancelReason = reason;
      }
    }
  }

  if (chainPausedReason === 'confirm' || chainPausedReason === 'limit') {
    const anyActiveConfirm = feedItems.some((item) => {
      if (item.status !== 'confirm') return false;
      const st = tabStates[String(item.tabId)];
      return Boolean(st && item.convKey === st.currentConvKey);
    });
    if (!anyActiveConfirm && chainPausedReason === 'confirm') {
      chainPausedReason = null;
    }
  }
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
    sending: false,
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

async function computeSessionFingerprint(value) {
  const str = String(value || '');
  if (!str) return '';
  try {
    if (typeof crypto !== 'undefined' && crypto.subtle) {
      const buf = new TextEncoder().encode(str);
      const digest = await crypto.subtle.digest('SHA-256', buf);
      const hex = Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, '0'))
        .join('');
      return hex.slice(0, 16);
    }
  } catch {
    // Fallback determinístico si subtle no está disponible
  }
  let hash = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    hash ^= str.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return `fnv_${(hash >>> 0).toString(16)}`;
}

async function getClaudeAuthCookies() {
  if (!chrome?.cookies?.getAll) {
    throw new Error('Permiso "cookies" no disponible en la extensión. Recárgala en chrome://extensions.');
  }
  const [byDomain, byUrl] = await Promise.all([
    chrome.cookies.getAll({ domain: 'claude.ai' }),
    chrome.cookies.getAll({ url: 'https://claude.ai/' }),
  ]);
  const map = new Map();
  for (const c of [...byDomain, ...byUrl]) {
    if (!c || !c.name) continue;
    if (IGNORED_CLAUDE_COOKIES.has(c.name)) continue;
    const key = `${c.storeId || '0'}|${c.domain}|${c.path}|${c.name}`;
    if (!map.has(key)) {
      map.set(key, {
        name: c.name,
        value: c.value,
        domain: c.domain,
        hostOnly: Boolean(c.hostOnly),
        path: c.path || '/',
        secure: Boolean(c.secure),
        httpOnly: Boolean(c.httpOnly),
        sameSite: c.sameSite || 'unspecified',
        session: Boolean(c.session),
        expirationDate: typeof c.expirationDate === 'number' ? c.expirationDate : null,
        storeId: c.storeId || undefined,
        ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
      });
    }
  }
  return Array.from(map.values());
}

async function getCurrentSessionKeyFingerprint() {
  try {
    const cookies = await getClaudeAuthCookies();
    const sk = cookies.find((c) => c.name === 'sessionKey');
    if (!sk || !sk.value) return '';
    return await computeSessionFingerprint(sk.value);
  } catch {
    return '';
  }
}

async function loadSavedAccountsRaw() {
  try {
    if (chrome?.storage?.local) {
      const data = await chrome.storage.local.get(SAVED_ACCOUNTS_STORAGE_KEY);
      const list = data?.[SAVED_ACCOUNTS_STORAGE_KEY];
      return Array.isArray(list) ? list : [];
    }
  } catch {
    // Ignorar
  }
  return [];
}

async function saveSavedAccountsRaw(list) {
  if (chrome?.storage?.local) {
    await chrome.storage.local.set({ [SAVED_ACCOUNTS_STORAGE_KEY]: list });
  }
}

function parseResetTimeToEpochMs(resetTimeStr) {
  const now = Date.now();
  const fallback = now + 30 * 60_000;
  const raw = String(resetTimeStr || '').trim();
  if (!raw) return fallback;

  const m = raw.match(/^(\d{1,2}):(\d{2})(?:\s*(am|pm|a\.?\s*m\.?|p\.?\s*m\.?))?$/i);
  if (!m) return fallback;

  let hours = Number.parseInt(m[1], 10);
  const mins = Number.parseInt(m[2], 10);
  const meridiem = (m[3] || '').toLowerCase().replace(/[\s.]/g, '');
  if (!Number.isFinite(hours) || !Number.isFinite(mins) || mins > 59) return fallback;

  if (meridiem === 'pm' && hours < 12) hours += 12;
  if (meridiem === 'am' && hours === 12) hours = 0;
  if (hours > 23) return fallback;

  const target = new Date(now);
  target.setHours(hours, mins, 0, 0);
  if (target.getTime() <= now + 60_000) {
    target.setDate(target.getDate() + 1);
  }
  const diff = target.getTime() - now;
  if (diff < 60_000 || diff > 18 * 60 * 60_000) return fallback;
  return target.getTime();
}

async function markAccountRateLimited(idOrFingerprint, rateLimit) {
  if (!idOrFingerprint) return null;
  const accounts = await loadSavedAccountsRaw();
  const acc = accounts.find(
    (a) => a.id === idOrFingerprint || a.fingerprint === idOrFingerprint,
  );
  if (!acc) return null;
  acc.rateLimitedUntilMs = parseResetTimeToEpochMs(rateLimit?.resetTime);
  acc.rateLimitReset = rateLimit?.resetTime || '';
  await saveSavedAccountsRaw(accounts);
  await refreshPublicSavedAccounts();
  return acc;
}

async function clearAccountRateLimit(accountId) {
  const accounts = await loadSavedAccountsRaw();
  const acc = accounts.find((a) => a.id === accountId);
  if (!acc) return;
  if (acc.rateLimitedUntilMs || acc.rateLimitReset) {
    delete acc.rateLimitedUntilMs;
    delete acc.rateLimitReset;
    await saveSavedAccountsRaw(accounts);
    await refreshPublicSavedAccounts();
  }
}

function cleanMessageForExtensionHandoff(msg) {
  const raw = String(msg?.text || '').trim();
  if (!raw) return null;

  if (msg.role === 'human') {
    const marker =
      'Primera instrucción del usuario (actúa directamente siguiendo el protocolo anterior, sin repetir las reglas):';
    const markerIdx = raw.indexOf(marker);
    if (markerIdx >= 0) {
      const cleanUser = raw.slice(markerIdx + marker.length).trim();
      return cleanUser ? { label: 'Usuario', body: cleanUser } : null;
    }
    if (
      raw.startsWith('Estás conectado a mi máquina mediante el puente local ClaudToMachine.') &&
      raw.includes('Confirma brevemente en una frase que entendiste el protocolo')
    ) {
      return null;
    }
    const skillMatch = raw.match(/^Skill cargada:\s*([^\n(]+)/i);
    if (skillMatch) {
      return {
        label: 'Sistema (Skill)',
        body: `_Skill cargada en la sesión anterior: \`${skillMatch[1].trim()}\`_`,
      };
    }
    if (
      /^Inspecci[oó]n de pesta[ñn]a\b/i.test(raw) ||
      /^Pesta[ñn]as abiertas en Chrome\b/i.test(raw) ||
      /^Puntito rojo mostrado\b/i.test(raw)
    ) {
      return { label: 'Navegador', body: `_${raw.split('\n')[0]}_` };
    }
    if (
      /^Comando ejecutado\b/i.test(raw) ||
      /^Resultados del lote\b/i.test(raw) ||
      /^Resultado del agente delegado\b/i.test(raw) ||
      /^Comando agot[oó] el tiempo l[ií]mite/i.test(raw)
    ) {
      const compact =
        raw.length > 1400 ? `${raw.slice(0, 1400).trimEnd()}\n... [salida resumida]` : raw;
      return { label: 'Resultado local', body: compact };
    }
    return { label: 'Usuario', body: raw.slice(0, 4000) };
  }

  let cleaned = raw
    .replace(/\[CTM:RUN[^\]]*\][\s\S]*?\[\/CTM:RUN\]/gi, '_(ejecutó comando en terminal)_')
    .replace(/\[CTM:DELEGATE[^\]]*\][\s\S]*?\[\/CTM:DELEGATE\]/gi, '_(delegó tarea al agente ACP)_')
    .replace(/\[CTM:SKILL[^\]]*\][\s\S]*?\[\/CTM:SKILL\]/gi, '_(cargó skill local)_')
    .replace(/\[CTM:TAB[^\]]*\][\s\S]*?\[\/CTM:TAB\]/gi, '_(inspeccionó pestaña del navegador)_')
    .replace(/\[CTM:POINT[^\]]*\][\s\S]*?\[\/CTM:POINT\]/gi, '_(señaló elemento en pantalla)_')
    .replace(/\n{3,}/g, '\n\n')
    .trim();

  if (!cleaned) return null;
  if (cleaned.length > 4500) {
    cleaned = `${cleaned.slice(0, 4500).trimEnd()}\n... [respuesta resumida]`;
  }
  return { label: 'Claude', body: cleaned };
}

function buildExtensionHandoffMarkdown({ convTitle, fromLabel, currentModel, messages }) {
  const MAX_MD_CHARS = 22_000;
  const entries = [];
  for (const msg of Array.isArray(messages) ? messages : []) {
    const cleaned = cleanMessageForExtensionHandoff(msg);
    if (cleaned) entries.push(cleaned);
  }
  if (entries.length === 0) return { markdown: '', includedTurns: 0 };

  const chosen = [];
  let usedChars = 0;
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const item = entries[i];
    const cost = item.body.length + 40;
    if (chosen.length > 0 && usedChars + cost > MAX_MD_CHARS) break;
    chosen.unshift(item);
    usedChars += cost;
  }

  const omitted = entries.length - chosen.length;
  const nowStr = new Date().toLocaleString('es-ES', { hour12: false });
  const lines = [
    '# Contexto trasladado automáticamente (límite de cuota alcanzado)',
    '',
    `- **Conversación origen:** ${convTitle || 'Chat de Claude'}`,
    `- **Cuenta origen:** ${fromLabel || 'Cuenta anterior'}${currentModel ? ` (${currentModel})` : ''}`,
    `- **Fecha de traslado:** ${nowStr}`,
    `- **Turnos incluidos:** ${chosen.length}${omitted > 0 ? ` (${omitted} turnos antiguos omitidos por tamaño)` : ''}`,
    '',
    '---',
    '',
    '## Resumen cronológico de la conversación',
    '',
  ];

  chosen.forEach((item, idx) => {
    lines.push(`### ${idx + 1}. ${item.label}`, '', item.body, '');
  });

  lines.push(
    '---',
    '',
    '## Continuidad',
    'La cuenta anterior alcanzó su límite de cuota y el puente cambió automáticamente a esta cuenta. Retoma la tarea exactamente donde quedó, respetando todo lo ya avanzado sin repetir trabajo hecho. Confirma brevemente en una frase que recibiste el contexto y continúa.',
  );

  return {
    markdown: lines.join('\n'),
    includedTurns: chosen.length,
  };
}

const RATE_LIMIT_SUMMARY_PROVIDERS = [
  {
    name: 'OVHcloud · DeepSeek-V4.1-Flash',
    url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
    model: 'DeepSeek-V4.1-Flash-1017',
  },
  {
    name: 'OVHcloud · Llama-3.3-70B',
    url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
    model: 'Meta-Llama-3_3-70B-Instruct',
  },
  {
    name: 'Kilo · Solar-Mini-Free',
    url: 'https://api.kilo.ai/api/gateway/chat/completions',
    model: 'upstage/solar-mini-4-5-free',
  },
  {
    name: 'OVHcloud · Mistral-Small-24B',
    url: 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions',
    model: 'Mistral-Small-3.2-24B-Instruct-2506',
  },
];

async function summarizeHandoffForRateLimit({
  convTitle,
  fromLabel,
  currentModel,
  rawMarkdown,
  includedTurns,
  lastUserMessage,
}) {
  // Solo comprimir con IA cuando el historial es suficientemente largo para ahorrar tokens de verdad
  if (!rawMarkdown || rawMarkdown.length < 1100 || includedTurns < 2) {
    return { ok: false, reason: 'short_history' };
  }

  const inputTranscript = rawMarkdown.slice(0, 20_000);
  const systemPrompt =
    'Eres un compresor técnico de contexto para traspasar una sesión entre dos cuentas de Claude. ' +
    'Tu objetivo es reducir al máximo los tokens manteniendo el 100% de la información accionable. ' +
    'Responde SOLO con el resumen en Markdown limpio en español (sin saludos ni bloques ```markdown envolventes). ' +
    'Estructura obligatoria y concisa:\n' +
    '## Objetivo\n' +
    '## Hecho hasta ahora (archivos, rutas exactas, comandos, decisiones)\n' +
    '## Pendiente inmediato y contexto clave\n' +
    'Reglas: preserva rutas de archivos, nombres de funciones, errores exactos y valores críticos; elimina charla redundante; máximo 450 palabras.';

  const userPrompt = `Comprime esta conversación para continuar en otra cuenta de Claude con el mínimo de tokens:\n\n${inputTranscript}`;

  for (const provider of RATE_LIMIT_SUMMARY_PROVIDERS) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 12_000);
    try {
      const res = await fetch(provider.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          model: provider.model,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
          ],
          max_tokens: 900,
          temperature: 0.2,
        }),
        signal: controller.signal,
      });

      if (!res.ok) continue;
      const data = await res.json().catch(() => null);
      let content = String(data?.choices?.[0]?.message?.content || '').trim();
      if (!content || content.length < 60) continue;

      // Limpiar si el modelo envolvió todo en ```markdown ... ```
      content = content
        .replace(/^```(?:markdown|md)?\s*\r?\n/i, '')
        .replace(/\r?\n```\s*$/, '')
        .trim();

      // Verificar que realmente ahorró espacio respecto al original
      if (content.length >= rawMarkdown.length * 0.92) continue;

      const savedPct = Math.max(
        1,
        Math.round((1 - content.length / Math.max(1, rawMarkdown.length)) * 100),
      );
      const nowStr = new Date().toLocaleString('es-ES', { hour12: false });
      const lines = [
        '# Contexto comprimido automáticamente (límite de cuota alcanzado)',
        '',
        `- **Conversación origen:** ${convTitle || 'Chat de Claude'}`,
        `- **Cuenta origen:** ${fromLabel || 'Cuenta anterior'}${currentModel ? ` (${currentModel})` : ''}`,
        `- **Compresión IA:** ${rawMarkdown.length.toLocaleString('es-ES')} → ${content.length.toLocaleString('es-ES')} chars (~${savedPct}% menos tokens · ${provider.name})`,
        `- **Fecha de traslado:** ${nowStr}`,
        '',
        '---',
        '',
        content,
      ];

      if (lastUserMessage && !content.includes(lastUserMessage.slice(0, 60))) {
        lines.push(
          '',
          '### Última instrucción literal del usuario',
          lastUserMessage.slice(0, 800),
        );
      }

      lines.push(
        '',
        '---',
        '',
        '## Continuidad',
        'La cuenta anterior alcanzó su límite de cuota y el puente cambió automáticamente a esta cuenta con el historial resumido para ahorrar tokens. Continúa directamente desde el punto pendiente sin repetir trabajo ya hecho. Confirma brevemente en una frase que recibiste el contexto y sigue adelante.',
      );

      return {
        ok: true,
        provider: provider.name,
        model: provider.model,
        savedPct,
        markdown: lines.join('\n'),
      };
    } catch {
      // Probar siguiente proveedor anónimo
    } finally {
      clearTimeout(timer);
    }
  }

  return { ok: false, reason: 'all_providers_failed' };
}

function notifyCliAutoRotateEvent(payload) {
  if (cliWs && cliWs.readyState === WebSocket.OPEN) {
    try {
      cliWs.send(JSON.stringify({ type: 'remote_auto_rotate_event', ...payload }));
    } catch {
      // Ignorar
    }
  }
}

async function refreshPublicSavedAccounts() {
  const [accounts, activeFp] = await Promise.all([
    loadSavedAccountsRaw(),
    getCurrentSessionKeyFingerprint(),
  ]);
  const now = Date.now();
  let mutated = false;
  for (const acc of accounts) {
    if (typeof acc.rateLimitedUntilMs === 'number' && acc.rateLimitedUntilMs <= now) {
      delete acc.rateLimitedUntilMs;
      delete acc.rateLimitReset;
      mutated = true;
    }
  }
  if (mutated) {
    await saveSavedAccountsRaw(accounts);
  }
  cachedPublicSavedAccounts = accounts.map((acc) => {
    const isLimited = typeof acc.rateLimitedUntilMs === 'number' && acc.rateLimitedUntilMs > now;
    return {
      id: acc.id,
      label: acc.label || 'Cuenta Claude',
      plan: acc.plan || '',
      cookieCount: Array.isArray(acc.cookies) ? acc.cookies.length : 0,
      isActive: Boolean(activeFp && acc.fingerprint && acc.fingerprint === activeFp),
      rateLimited: isLimited,
      rateLimitReset: isLimited ? acc.rateLimitReset || null : null,
      rateLimitedUntil: isLimited ? new Date(acc.rateLimitedUntilMs).toISOString() : null,
      savedAt: acc.savedAt || '',
    };
  });
  return cachedPublicSavedAccounts;
}

async function registerCurrentClaudeAccount({ customLabel = '' } = {}) {
  const cookies = await getClaudeAuthCookies();
  const sessionCookie = cookies.find((c) => c.name === 'sessionKey' && c.value);
  if (!sessionCookie) {
    return {
      ok: false,
      error: 'No se encontró una sesión activa (sessionKey) en claude.ai. Inicia sesión primero.',
    };
  }

  const fingerprint = await computeSessionFingerprint(sessionCookie.value);
  let detectedName = '';
  let detectedPlan = '';

  const claudeTabId = await resolveTargetClaudeTabId();
  if (claudeTabId !== null) {
    try {
      const info = await CTM.sendMessageToClaudeTab(claudeTabId, {
        type: 'CLAUDE_GET_ACCOUNT_INFO',
      });
      if (info && info.ok) {
        detectedName = typeof info.name === 'string' ? info.name.trim() : '';
        detectedPlan = typeof info.plan === 'string' ? info.plan.trim() : '';
      }
    } catch {
      // Continuar con nombre por defecto
    }
  }

  const accounts = await loadSavedAccountsRaw();
  const existingIdx = accounts.findIndex((a) => a.fingerprint === fingerprint);
  const label =
    customLabel.trim() ||
    detectedName ||
    (existingIdx >= 0 ? accounts[existingIdx].label : '') ||
    `Cuenta #${accounts.length + 1}`;
  const plan = detectedPlan || (existingIdx >= 0 ? accounts[existingIdx].plan : '') || '';
  const nowIso = new Date().toISOString();

  let savedEntry;
  if (existingIdx >= 0) {
    savedEntry = {
      ...accounts[existingIdx],
      label,
      plan,
      cookies,
      savedAt: nowIso,
    };
    accounts[existingIdx] = savedEntry;
  } else {
    savedEntry = {
      id: `acc_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      label,
      plan,
      fingerprint,
      cookies,
      savedAt: nowIso,
    };
    accounts.push(savedEntry);
  }

  await saveSavedAccountsRaw(accounts);
  const publicList = await refreshPublicSavedAccounts();
  pushRemoteClaudeStateToCli(true);

  return {
    ok: true,
    updated: existingIdx >= 0,
    account: publicList.find((a) => a.id === savedEntry.id) || null,
    accounts: publicList,
  };
}

async function deleteSavedClaudeAccount(accountId) {
  const accounts = await loadSavedAccountsRaw();
  const idx = accounts.findIndex((a) => a.id === accountId);
  if (idx < 0) {
    return { ok: false, error: 'Sesión guardada no encontrada.' };
  }
  const [removed] = accounts.splice(idx, 1);
  await saveSavedAccountsRaw(accounts);
  const publicList = await refreshPublicSavedAccounts();
  pushRemoteClaudeStateToCli(true);
  return {
    ok: true,
    removedLabel: removed?.label || '',
    accounts: publicList,
  };
}

async function clearClaudeOriginStorage(tabId) {
  // 1) Borrar localStorage, IndexedDB, Cache Storage y Service Workers EXCLUSIVAMENTE de https://claude.ai
  //    Evita que queden auth:last-signout ("forced"), orgUuid/accountUuid o caché de React Query de otra cuenta.
  if (typeof chrome !== 'undefined' && chrome.browsingData && chrome.browsingData.remove) {
    try {
      await chrome.browsingData.remove(
        { origins: ['https://claude.ai'] },
        {
          localStorage: true,
          indexedDB: true,
          cacheStorage: true,
          serviceWorkers: true,
        },
      );
      return;
    } catch {
      // Fallback al script en pestaña si browsingData no está disponible
    }
  }

  if (typeof tabId !== 'number' || !chrome?.scripting?.executeScript) return;
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: async () => {
        try {
          localStorage.clear();
        } catch {
          // Ignorar
        }
        try {
          sessionStorage.clear();
        } catch {
          // Ignorar
        }
        try {
          if (indexedDB && typeof indexedDB.databases === 'function') {
            const dbs = await indexedDB.databases();
            for (const db of dbs) {
              if (db && db.name) indexedDB.deleteDatabase(db.name);
            }
          }
        } catch {
          // Ignorar
        }
      },
    });
  } catch {
    // La pestaña puede no estar en claude.ai todavía
  }
}

async function parkAllClaudeTabsOnBlank(primaryTabId) {
  const parkedExtraTabIds = [];
  const allTabs =
    chrome?.tabs?.query ? await chrome.tabs.query({ url: 'https://claude.ai/*' }).catch(() => []) : [];
  const idsToPark = new Set();
  if (typeof primaryTabId === 'number') idsToPark.add(primaryTabId);
  for (const t of allTabs) {
    if (typeof t?.id === 'number') {
      idsToPark.add(t.id);
      if (t.id !== primaryTabId) parkedExtraTabIds.push(t.id);
    }
  }
  for (const tid of idsToPark) {
    const oldSt = tabStates[String(tid)];
    if (oldSt) {
      abortBatchesForTab(tid, oldSt.currentConvKey, 'Cambiando sesión de Claude.');
      oldSt.currentConvKey = null;
      oldSt.convSwitchedAt = Date.now();
    }
    tabConversations.delete(tid);
    try {
      await chrome.tabs.update(tid, { url: 'about:blank' });
    } catch {
      // Ignorar
    }
  }
  if (idsToPark.size > 0) {
    // Dar tiempo a descargar el JS de todas las pestañas de Claude para evitar peticiones mezcladas o auth:last-signout
    await new Promise((r) => setTimeout(r, 220));
  }
  return parkedExtraTabIds;
}

async function clearLocalClaudeCookiesOnly() {
  const currentCookies = await getClaudeAuthCookies();
  for (const c of currentCookies) {
    const cleanHost = String(c.domain || 'claude.ai').replace(/^\./, '');
    const proto =
      c.secure || c.name.startsWith('__Secure-') || c.name.startsWith('__Host-') ? 'https' : 'http';
    const removeUrl = `${proto}://${cleanHost}${c.path || '/'}`;
    try {
      const removed = await chrome.cookies.remove({
        url: removeUrl,
        name: c.name,
        ...(c.storeId ? { storeId: c.storeId } : {}),
        ...(c.partitionKey ? { partitionKey: c.partitionKey } : {}),
      });
      if (!removed && (c.storeId || c.partitionKey)) {
        await chrome.cookies.remove({ url: removeUrl, name: c.name });
      }
    } catch {
      try {
        await chrome.cookies.remove({ url: removeUrl, name: c.name });
      } catch {
        // Continuar
      }
    }
  }
}

// Limpia cookies y storage local SIN llamar al logout de Anthropic (no revoca las cuentas ya registradas)
async function prepareCleanLoginForAnotherAccount({ targetTabId = null } = {}) {
  const resolvedTabId = await resolveTargetClaudeTabId(targetTabId);
  let tabId = resolvedTabId;
  // 1) Detener el JS de TODAS las pestañas de Claude aparcándolas en about:blank
  await parkAllClaudeTabsOnBlank(tabId);
  // 2) Limpiar storage (localStorage, IndexedDB, Cache, SW) y cookies locales de claude.ai
  await clearClaudeOriginStorage(tabId);
  await clearLocalClaudeCookiesOnly();

  // 3) Abrir login limpio sin desencadenar /api/auth/logout
  if (tabId !== null) {
    try {
      await chrome.tabs.update(tabId, { url: 'https://claude.ai/login' });
    } catch {
      // Ignorar
    }
  } else if (chrome?.tabs?.create) {
    const created = await chrome.tabs.create({ url: 'https://claude.ai/login', active: true });
    tabId = typeof created?.id === 'number' ? created.id : null;
  }
  const publicList = await refreshPublicSavedAccounts();
  pushRemoteClaudeStateToCli(true);
  return { ok: true, tabId, accounts: publicList };
}

async function waitForClaudeTabReadyOrLimited(tabId, timeoutMs = 16_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab && typeof tab.url === 'string' && /\/(?:login|logout)(?:[/?#]|$)/i.test(tab.url)) {
        return { ready: false, rateLimit: null, redirectedToLogin: true };
      }
    } catch {
      // Ignorar
    }
    try {
      const ping = await CTM.sendMessageToClaudeTab(tabId, { type: 'CLAUDE_PING' });
      if (ping && ping.ok) {
        if (typeof ping.url === 'string' && /\/(?:login|logout)(?:[/?#]|$)/i.test(ping.url)) {
          return { ready: false, rateLimit: null, redirectedToLogin: true };
        }
        if (ping.rateLimit && ping.rateLimit.reached) {
          return { ready: false, rateLimit: ping.rateLimit, redirectedToLogin: false };
        }
        if (ping.found) {
          // Espera corta para confirmar que no apareció banner tardío de cuota ni redirección a /login
          await new Promise((r) => setTimeout(r, 450));
          const confirmPing = await CTM.sendMessageToClaudeTab(tabId, { type: 'CLAUDE_PING' }).catch(
            () => null,
          );
          if (
            confirmPing &&
            typeof confirmPing.url === 'string' &&
            /\/(?:login|logout)(?:[/?#]|$)/i.test(confirmPing.url)
          ) {
            return { ready: false, rateLimit: null, redirectedToLogin: true };
          }
          if (confirmPing && confirmPing.ok && confirmPing.rateLimit && confirmPing.rateLimit.reached) {
            return { ready: false, rateLimit: confirmPing.rateLimit, redirectedToLogin: false };
          }
          return { ready: true, rateLimit: null, redirectedToLogin: false };
        }
      }
    } catch {
      // La pestaña todavía está recargando
    }
    await new Promise((r) => setTimeout(r, 450));
  }
  return { ready: false, rateLimit: null, redirectedToLogin: false };
}

async function switchSavedClaudeAccount(
  accountId,
  {
    targetTabId = null,
    transferMarkdown = '',
    autoSend = true,
    prependProtocol = true,
    checkLimitAfterReload = false,
  } = {},
) {
  const accounts = await loadSavedAccountsRaw();
  const targetAcc = accounts.find((a) => a.id === accountId);
  if (!targetAcc || !Array.isArray(targetAcc.cookies) || targetAcc.cookies.length === 0) {
    return { ok: false, error: 'La sesión guardada no existe o no tiene cookies válidas.' };
  }

  // 0) Aparcar TODAS las pestañas de Claude en about:blank ANTES de tocar cookies/storage
  const resolvedTabId = await resolveTargetClaudeTabId(targetTabId);
  let activeTab = resolvedTabId;
  await parkAllClaudeTabsOnBlank(activeTab);

  // 1) Limpiar storage de origen (localStorage, IndexedDB, Cache Storage, SW) y cookies de sesión
  await clearClaudeOriginStorage(activeTab);
  await clearLocalClaudeCookiesOnly();

  // 2) Restaurar todas las cookies guardadas de la cuenta elegida (incluyendo __Host-*, routingHint, sessionKey, sessionKeyLC, ion-vk, lastActiveOrg)
  let restoredCount = 0;
  let sessionKeyRestored = false;
  for (const c of targetAcc.cookies) {
    const cleanHost = String(c.domain || 'claude.ai').replace(/^\./, '');
    const mustBeSecure =
      Boolean(c.secure) ||
      c.sameSite === 'no_restriction' ||
      c.name.startsWith('__Secure-') ||
      c.name.startsWith('__Host-');
    const proto = mustBeSecure ? 'https' : 'http';
    const cookieUrl = `${proto}://${cleanHost}${c.path || '/'}`;
    const details = {
      url: cookieUrl,
      name: c.name,
      value: c.value,
      path: c.path || '/',
      secure: mustBeSecure,
      httpOnly: Boolean(c.httpOnly),
    };
    if (!c.hostOnly && !c.name.startsWith('__Host-') && c.domain) {
      details.domain = c.domain;
    }
    if (
      c.sameSite === 'no_restriction' ||
      c.sameSite === 'lax' ||
      c.sameSite === 'strict' ||
      c.sameSite === 'unspecified'
    ) {
      details.sameSite = c.sameSite;
    }
    if (!c.session && typeof c.expirationDate === 'number' && c.expirationDate > Date.now() / 1000) {
      details.expirationDate = c.expirationDate;
    }
    if (c.storeId) {
      details.storeId = c.storeId;
    }
    if (c.partitionKey) {
      details.partitionKey = c.partitionKey;
    }
    try {
      const setRes = await chrome.cookies.set(details);
      if (setRes) {
        restoredCount += 1;
        if (c.name === 'sessionKey') sessionKeyRestored = true;
      }
    } catch {
      try {
        const retryDetails = { ...details };
        delete retryDetails.storeId;
        delete retryDetails.partitionKey;
        const setRes2 = await chrome.cookies.set(retryDetails);
        if (setRes2) {
          restoredCount += 1;
          if (c.name === 'sessionKey') sessionKeyRestored = true;
        }
      } catch {
        // Ignorar cookie auxiliar incompatible
      }
    }
  }

  if (restoredCount === 0 || !sessionKeyRestored) {
    return {
      ok: false,
      error:
        'Chrome no pudo restaurar la cookie sessionKey de esta cuenta. Vuelve a iniciar sesión y regístrala de nuevo.',
    };
  }

  const publicList = await refreshPublicSavedAccounts();

  // 3) Cargar https://claude.ai/new limpio con las cookies ya establecidas
  if (activeTab !== null) {
    try {
      await chrome.tabs.update(activeTab, { url: 'https://claude.ai/new' });
    } catch {
      try {
        await chrome.tabs.reload(activeTab);
      } catch {
        // Ignorar
      }
    }
  } else if (chrome?.tabs?.create) {
    const created = await chrome.tabs.create({ url: 'https://claude.ai/new', active: true });
    activeTab = typeof created?.id === 'number' ? created.id : null;
  }

  // 4) Si se solicitó traslado automático (.md) o verificación post-recarga, esperar a que cargue claude.ai/new
  let transferred = false;
  let transferError = '';
  let targetRateLimited = false;
  let targetRateLimit = null;
  let sessionExpired = false;

  if ((transferMarkdown || checkLimitAfterReload) && activeTab !== null) {
    await new Promise((r) => setTimeout(r, 900));
    const check = await waitForClaudeTabReadyOrLimited(activeTab, 16_000);
    if (check.redirectedToLogin) {
      sessionExpired = true;
      transferError =
        `La sesión de "${targetAcc.label}" expiró o fue revocada (si pulsaste "Cerrar sesión" en Claude, la cookie se invalida en el servidor). Usa "¿Registrar una nueva sesión?" en el popup en vez de Cerrar sesión, inicia sesión y vuelve a registrarla.`;
    } else if (check.rateLimit && check.rateLimit.reached) {
      targetRateLimited = true;
      targetRateLimit = check.rateLimit;
      await markAccountRateLimited(targetAcc.id, check.rateLimit);
      transferError = `La cuenta "${targetAcc.label}" también está en límite de cuota${check.rateLimit.resetTime ? ` (vuelve ${check.rateLimit.resetTime})` : ''}.`;
    } else if (check.ready) {
      await clearAccountRateLimit(targetAcc.id);
      if (transferMarkdown) {
        let finalText = transferMarkdown;
        if (prependProtocol) {
          await detectCli({ silent: true });
          finalText = CTM.buildCtmProtocolPrompt(lastHealth, transferMarkdown);
        }
        const writeRes = await writeTextToClaude(finalText, {
          tabId: activeTab,
          mode: 'replace',
          autoSend,
        });
        if (writeRes && writeRes.ok) {
          transferred = Boolean(autoSend ? writeRes.sent : true);
          if (autoSend && !writeRes.sent) {
            transferError = writeRes.sendError || 'Se pegó pero no se pudo pulsar Enviar.';
          } else {
            resetChainStateForNewHumanTurn();
          }
        } else {
          transferError = writeRes?.error || 'No se pudo inyectar el Markdown tras cambiar de cuenta.';
        }
      }
    } else {
      transferError =
        'La cuenta cambió, pero claude.ai tardó demasiado en cargar el editor (verifica si la sesión sigue vigente).';
    }
  }

  const finalPublicList = await refreshPublicSavedAccounts();
  pushRemoteClaudeStateToCli(true);

  return {
    ok: !targetRateLimited && !sessionExpired,
    account: finalPublicList.find((a) => a.id === targetAcc.id) || null,
    accounts: finalPublicList,
    restoredCount,
    tabId: activeTab,
    transferred,
    transferError,
    targetRateLimited,
    targetRateLimit,
    sessionExpired,
    error: targetRateLimited || sessionExpired ? transferError : '',
  };
}

async function handleAutoRotateOnRateLimit(tabId, data) {
  if (autoRotateInFlight) return;
  if (Date.now() - lastAutoRotateAt < 12_000) return;

  const activeFp = await getCurrentSessionKeyFingerprint();
  const accounts = await loadSavedAccountsRaw();
  if (accounts.length === 0) return;

  const currentAcc = accounts.find((a) => activeFp && a.fingerprint === activeFp) || null;
  if (currentAcc) {
    await markAccountRateLimited(currentAcc.id, data?.rateLimit);
  }

  if (config?.autoRotateAccount === false) {
    return;
  }

  const now = Date.now();
  const updatedAccounts = await loadSavedAccountsRaw();
  const candidates = updatedAccounts.filter((acc) => {
    if (currentAcc && acc.id === currentAcc.id) return false;
    if (activeFp && acc.fingerprint === activeFp) return false;
    if (typeof acc.rateLimitedUntilMs === 'number' && acc.rateLimitedUntilMs > now) return false;
    return Array.isArray(acc.cookies) && acc.cookies.length > 0;
  });

  const fromLabel = currentAcc?.label || 'Cuenta actual';
  const resetTime = data?.rateLimit?.resetTime || null;

  if (candidates.length === 0) {
    if (updatedAccounts.length > 1) {
      emitStatus('Todas las cuentas guardadas están en límite de cuota', 'err');
      notifyCliAutoRotateEvent({
        status: 'all_exhausted',
        fromLabel,
        resetTime,
        accounts: cachedPublicSavedAccounts,
      });
    }
    return;
  }

  autoRotateInFlight = true;
  try {
    const conv = tabConversations.get(tabId);
    const messages =
      Array.isArray(data?.messages) && data.messages.length > 0
        ? data.messages
        : Array.isArray(conv?.messages)
          ? conv.messages
          : [];
    const convTitle = data?.convTitle || conv?.convTitle || 'Chat de Claude';
    const currentModel = data?.currentModel || conv?.currentModel || null;

    const compiled = buildExtensionHandoffMarkdown({
      convTitle,
      fromLabel,
      currentModel,
      messages,
    });

    // Compresión exclusiva del flujo automático por límite de cuota (IA anónima sin cuenta)
    let finalHandoffMarkdown = compiled.markdown;
    let summaryProvider = '';
    let summarySavedPct = 0;

    if (compiled.markdown) {
      const lastHumanMsg = [...messages]
        .reverse()
        .find((m) => m.role === 'human' && cleanMessageForExtensionHandoff(m)?.label === 'Usuario');
      const lastUserLiteral = lastHumanMsg
        ? cleanMessageForExtensionHandoff(lastHumanMsg)?.body || ''
        : '';

      emitStatus('Cuota agotada → comprimiendo historial con IA gratuita...', 'warn');
      notifyCliAutoRotateEvent({
        status: 'starting',
        fromLabel,
        toLabel: candidates[0]?.label || '',
        resetTime,
        messageCount: compiled.includedTurns,
        summarizing: true,
      });

      const summarized = await summarizeHandoffForRateLimit({
        convTitle,
        fromLabel,
        currentModel,
        rawMarkdown: compiled.markdown,
        includedTurns: compiled.includedTurns,
        lastUserMessage: lastUserLiteral,
      });

      if (summarized.ok && summarized.markdown) {
        finalHandoffMarkdown = summarized.markdown;
        summaryProvider = summarized.provider;
        summarySavedPct = summarized.savedPct;
      }
    }

    for (const candidate of candidates) {
      emitStatus(
        summaryProvider
          ? `Cambiando a "${candidate.label}" (contexto -${summarySavedPct}% tokens)...`
          : `Cuota agotada → cambiando automáticamente a "${candidate.label}"...`,
        'warn',
      );
      notifyCliAutoRotateEvent({
        status: 'starting',
        fromLabel,
        toLabel: candidate.label,
        resetTime,
        messageCount: compiled.includedTurns,
        summaryProvider,
        summarySavedPct,
      });

      const res = await switchSavedClaudeAccount(candidate.id, {
        targetTabId: tabId,
        transferMarkdown: finalHandoffMarkdown,
        autoSend: true,
        prependProtocol: true,
        checkLimitAfterReload: true,
      });

      if (res.targetRateLimited || res.sessionExpired) {
        // Esta cuenta también estaba agotada o revocada; intentar con la siguiente
        continue;
      }

      if (res.ok) {
        lastAutoRotateAt = Date.now();
        const compNote = summaryProvider
          ? ` · -${summarySavedPct}% tokens (${summaryProvider})`
          : '';
        emitStatus(
          res.transferred
            ? `Cambio automático → "${candidate.label}" (chat trasladado${compNote} ✓)`
            : `Cambio automático → "${candidate.label}" ✓`,
          'ok',
        );
        notifyCliAutoRotateEvent({
          status: 'completed',
          fromLabel,
          toLabel: candidate.label,
          transferred: Boolean(res.transferred),
          messageCount: compiled.includedTurns,
          summaryProvider,
          summarySavedPct,
          transferError: res.transferError || '',
          accounts: res.accounts || cachedPublicSavedAccounts,
        });
        return;
      }
    }

    lastAutoRotateAt = Date.now();
    emitStatus('Todas las cuentas guardadas están en límite de cuota', 'err');
    notifyCliAutoRotateEvent({
      status: 'all_exhausted',
      fromLabel,
      resetTime,
      accounts: cachedPublicSavedAccounts,
    });
  } finally {
    autoRotateInFlight = false;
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
      rateLimit: conv?.rateLimit || null,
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
  const confirmItem =
    feedItems.find(
      (item) =>
        item.status === 'confirm' &&
        (!st || (item.tabId === st.tabId && item.convKey === st.currentConvKey)),
    ) || null;
  const tabs = buildClaudeTabsSummary();

  return {
    clientId: extensionClientId || 'ext_default',
    browserLabel: detectBrowserLabel(),
    activeTabId: st?.tabId ?? tabs[0]?.tabId ?? null,
    tabs,
    savedAccounts: cachedPublicSavedAccounts,
    autoRotateAccount: config?.autoRotateAccount !== false,
    connected: Boolean(st || tabs.length > 0),
    claudeReady: Boolean(st && st.editorReady),
    convId: st && st.currentConvKey && !String(st.currentConvKey).startsWith('tab:') ? st.currentConvKey : null,
    convTitle: conv?.convTitle || 'Chat de Claude',
    currentModel: conv?.currentModel || null,
    currentEffort: conv?.currentEffort || null,
    usageStats: conv?.usageStats || null,
    rateLimit: conv?.rateLimit || null,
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
  const primary = getPrimaryClaudeTabState();
  const matchesCurrentConv = (item) => {
    if (!item || item.status !== 'confirm') return false;
    const st = typeof item.tabId === 'number' ? tabStates[String(item.tabId)] : primary;
    if (!st) return false;
    return !item.convKey || !st.currentConvKey || item.convKey === st.currentConvKey;
  };

  const confirmItem =
    (itemId ? feedItems.find((i) => i.id === itemId && matchesCurrentConv(i)) : null) ||
    feedItems.find((i) => matchesCurrentConv(i));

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
    await refreshPublicSavedAccounts();
    const targetId = await resolveTargetClaudeTabId();
    if (targetId !== null) {
      await scanClaudeTab(targetId);
    } else {
      await bootstrapOpenClaudeTabs();
    }
    pushRemoteClaudeStateToCli(true);
    return;
  }

  if (msg.type === 'remote_usage_calibration') {
    if (msg.calibration && typeof msg.calibration === 'object') {
      latestUsageCalibration = msg.calibration;
      const targetId = await resolveTargetClaudeTabId(
        typeof msg.targetTabId === 'number' ? msg.targetTabId : null,
      );
      if (targetId !== null) {
        void CTM.sendMessageToClaudeTab(targetId, {
          type: 'CLAUDE_SET_CALIBRATION',
          calibration: latestUsageCalibration,
        }).catch(() => {});
      }
    }
    return;
  }

  if (msg.type === 'remote_set_auto_rotate') {
    const nextVal = Boolean(msg.enabled);
    config = await CTM.saveConfig({ autoRotateAccount: nextVal });
    pushRemoteClaudeStateToCli(true);
    return;
  }

  if (msg.type === 'remote_switch_account') {
    const id = typeof msg.id === 'string' ? msg.id : '';
    const accountId = typeof msg.accountId === 'string' ? msg.accountId : '';
    const requestedTabId = typeof msg.targetTabId === 'number' ? msg.targetTabId : null;
    const transferMarkdown = typeof msg.transferMarkdown === 'string' ? msg.transferMarkdown : '';
    const autoSend = msg.autoSend !== false;
    const prependProtocol = msg.prependProtocol !== false;

    let res;
    try {
      res = await switchSavedClaudeAccount(accountId, {
        targetTabId: requestedTabId,
        transferMarkdown,
        autoSend,
        prependProtocol,
      });
    } catch (err) {
      res = {
        ok: false,
        error: err instanceof Error ? err.message : 'Error cambiando de cuenta en Chrome.',
      };
    }

    if (cliWs && cliWs.readyState === WebSocket.OPEN) {
      cliWs.send(
        JSON.stringify({
          type: 'remote_account_switch_ack',
          id,
          ok: Boolean(res?.ok),
          account: res?.account || null,
          accounts: Array.isArray(res?.accounts) ? res.accounts : cachedPublicSavedAccounts,
          transferred: Boolean(res?.transferred),
          transferError: res?.transferError || '',
          error: res?.error || '',
        }),
      );
    }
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
      // Aprobar SOLO items en confirmación que sigan perteneciendo al chat activo de su pestaña
      const pendingConfirms = feedItems.filter((item) => {
        if (item.status !== 'confirm') return false;
        const st = tabStates[String(item.tabId)];
        return Boolean(st && item.convKey === st.currentConvKey);
      });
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
  await refreshPublicSavedAccounts();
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
  const confirmItem = feedItems.find((item) => {
    if (item.status !== 'confirm') return false;
    const st = tabStates[String(item.tabId)];
    return Boolean(st && item.convKey === st.currentConvKey);
  });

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
        : block.blockType === 'tab'
          ? 'tab'
          : block.blockType === 'point'
            ? 'point'
            : 'run';
  const sensitivity =
    blockType === 'skill' || blockType === 'point'
      ? { needsConfirm: false, reason: '' }
      : blockType === 'tab'
        ? {
            needsConfirm: Boolean(block.requiresConfirmByTag),
            reason: block.requiresConfirmByTag ? 'Marcado [CTM:TAB confirm] por Claude' : '',
          }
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

async function sendBatchResultToClaude(batch, autoSend = true, { forceManual = false } = {}) {
  if (!batch) return false;
  // Idempotencia: evita dobles envíos o re-inyecciones al pulsar botones repetidamente
  if (batch.sending) return false;
  if (!forceManual && (batch.sentCombined || batch.stopped)) return false;

  // Protección anti-contaminación entre chats: verifica que la pestaña siga en la misma conversación
  const sameConv = await verifyTabMatchesConvKey(batch.tabId, batch.convKey);
  if (!sameConv) {
    batch.stopped = true;
    emitStatus('Envío cancelado: cambiaste de conversación en Claude', 'warn');
    broadcastState();
    return false;
  }

  const items = getBatchItems(batch);
  const message = buildBatchMessageForClaude(batch);
  if (!message) return false;

  batch.sending = true;
  batch.combinedMessage = message;
  items.forEach((item) => {
    if (item.status === 'done' || item.status === 'error' || item.status === 'rejected') {
      item.sentState = 'sending';
    }
  });
  broadcastState();

  try {
    const res = await writeTextToClaude(message, {
      tabId: batch.tabId,
      mode: 'replace',
      autoSend,
    });

    if (res && res.ok) {
      const nextState = autoSend && res.sent ? 'sent' : 'pasted';
      batch.sentCombined = true;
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
  } finally {
    batch.sending = false;
  }
}

// ===========================================================================
// Inspección de otras pestañas ([CTM:TAB]) y puntero guía rojo ([CTM:POINT])
// ===========================================================================

function parseStructuredTagParams(rawText) {
  const text = String(rawText || '').trim();
  const out = {};
  if (!text) return out;

  // 1) Soporte JSON directo si Claude lo emite así
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text);
      if (parsed && typeof parsed === 'object') {
        for (const [k, v] of Object.entries(parsed)) {
          out[String(k).toLowerCase()] = v == null ? '' : String(v).trim();
        }
        return out;
      }
    } catch {
      // Continuar con parser de líneas
    }
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  for (const line of lines) {
    if (/^list$/i.test(line)) {
      out.action = 'list';
      continue;
    }
    if (/^read$/i.test(line)) {
      out.action = 'read';
      continue;
    }
    const kv = line.match(/^([a-zA-Z_-]+)\s*[:=]\s*(.*)$/);
    if (kv) {
      const key = kv[1].toLowerCase();
      const val = kv[2].trim().replace(/^["'`]|["'`]$/g, '');
      out[key] = val;
      continue;
    }
    // Soporte línea compacta tipo: read tabId=12 selector=main
    if (/^(list|read)\s+/i.test(line)) {
      out.action = line.split(/\s+/)[0].toLowerCase();
      const pairRe = /([a-zA-Z_-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g;
      let m;
      while ((m = pairRe.exec(line)) !== null) {
        out[m[1].toLowerCase()] = (m[2] ?? m[3] ?? m[4] ?? '').trim();
      }
    }
  }
  return out;
}

function isInspectableWebUrl(url) {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

async function resolveExternalBrowserTab({ tabId = null, match = '', preferLastInspected = false } = {}) {
  if (!chrome?.tabs?.query) return { ok: false, error: 'API chrome.tabs no disponible.' };
  const allTabs = await chrome.tabs.query({});
  const webTabs = allTabs.filter((t) => typeof t.id === 'number' && isInspectableWebUrl(t.url));

  if (webTabs.length === 0) {
    return { ok: false, error: 'No hay pestañas web (http/https) abiertas en Chrome.' };
  }

  // 1) Por tabId explícito
  if (typeof tabId === 'number' && Number.isFinite(tabId)) {
    const exact = webTabs.find((t) => t.id === tabId);
    if (exact) return { ok: true, tab: exact, allTabs: webTabs };
    return { ok: false, error: `No se encontró una pestaña web abierta con tabId=${tabId}.` };
  }

  // 2) Por coincidencia en título o URL
  const q = String(match || '').trim().toLowerCase();
  if (q) {
    const nonClaudeMatch = webTabs.find(
      (t) =>
        !CTM.isClaudeUrl(t.url) &&
        ((t.title || '').toLowerCase().includes(q) || (t.url || '').toLowerCase().includes(q)),
    );
    if (nonClaudeMatch) return { ok: true, tab: nonClaudeMatch, allTabs: webTabs };
    const anyMatch = webTabs.find(
      (t) => (t.title || '').toLowerCase().includes(q) || (t.url || '').toLowerCase().includes(q),
    );
    if (anyMatch) return { ok: true, tab: anyMatch, allTabs: webTabs };
    return { ok: false, error: `Ninguna pestaña abierta coincide con "${match}".` };
  }

  const nonClaudeTabs = webTabs.filter((t) => !CTM.isClaudeUrl(t.url));
  if (nonClaudeTabs.length === 0) {
    return {
      ok: false,
      error: 'Solo hay pestañas de claude.ai abiertas. Abre otra página web en Chrome para inspeccionarla.',
    };
  }

  // 3) Última pestaña inspeccionada si sigue abierta
  if (preferLastInspected && typeof lastInspectedBrowserTabId === 'number') {
    const prev = nonClaudeTabs.find((t) => t.id === lastInspectedBrowserTabId);
    if (prev) return { ok: true, tab: prev, allTabs: webTabs };
  }

  // 4) Pestaña activa distinta de Claude (o la más recientemente visitada)
  const activeNonClaude = nonClaudeTabs
    .filter((t) => t.active)
    .sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  if (activeNonClaude[0]) {
    return { ok: true, tab: activeNonClaude[0], allTabs: webTabs };
  }

  const recent = [...nonClaudeTabs].sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0));
  return { ok: true, tab: recent[0], allTabs: webTabs };
}

// Función autocontenida inyectada en la pestaña destino para leer HTML limpio + elementos interactivos
function pageExtractTabHtmlSnapshot(options) {
  const opts = options || {};
  const selector = typeof opts.selector === 'string' ? opts.selector.trim() : '';
  const maxHtmlChars = typeof opts.maxHtmlChars === 'number' ? opts.maxHtmlChars : 14000;
  const maxElements = typeof opts.maxElements === 'number' ? opts.maxElements : 60;

  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;

  function cssEscapeSafe(val) {
    if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(val);
    return String(val).replace(/([^\w-])/g, '\\$1');
  }

  function buildUniqueSelector(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) {
      const idSel = `#${cssEscapeSafe(el.id)}`;
      try {
        if (document.querySelectorAll(idSel).length === 1) return idSel;
      } catch {
        // Ignorar
      }
    }
    const testId = el.getAttribute('data-testid') || el.getAttribute('data-test-id');
    if (testId) {
      const sel = `[data-testid="${testId.replace(/"/g, '\\"')}"]`;
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch {
        // Ignorar
      }
    }
    const aria = el.getAttribute('aria-label');
    if (aria && aria.length <= 60) {
      const tag = el.tagName.toLowerCase();
      const sel = `${tag}[aria-label="${aria.replace(/"/g, '\\"')}"]`;
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch {
        // Ignorar
      }
    }
    const nameAttr = el.getAttribute('name');
    if (nameAttr && nameAttr.length <= 50) {
      const tag = el.tagName.toLowerCase();
      const sel = `${tag}[name="${nameAttr.replace(/"/g, '\\"')}"]`;
      try {
        if (document.querySelectorAll(sel).length === 1) return sel;
      } catch {
        // Ignorar
      }
    }

    const parts = [];
    let curr = el;
    let depth = 0;
    while (curr && curr.nodeType === 1 && depth < 5) {
      const tag = curr.tagName.toLowerCase();
      if (tag === 'html' || tag === 'body') break;
      if (curr.id) {
        parts.unshift(`#${cssEscapeSafe(curr.id)}`);
        break;
      }
      let nth = 1;
      let sib = curr.previousElementSibling;
      while (sib) {
        if (sib.tagName === curr.tagName) nth += 1;
        sib = sib.previousElementSibling;
      }
      parts.unshift(`${tag}:nth-of-type(${nth})`);
      const candidate = parts.join(' > ');
      try {
        if (document.querySelectorAll(candidate).length === 1) return candidate;
      } catch {
        // Ignorar
      }
      curr = curr.parentElement;
      depth += 1;
    }
    return parts.join(' > ') || el.tagName.toLowerCase();
  }

  let rootEl = null;
  if (selector) {
    try {
      rootEl = document.querySelector(selector);
    } catch {
      return { ok: false, error: `Selector CSS inválido: ${selector}` };
    }
    if (!rootEl) {
      return { ok: false, error: `No se encontró ningún elemento con selector "${selector}".` };
    }
  } else {
    rootEl = document.body || document.documentElement;
  }

  // 1) Índice de elementos interactivos visibles con selector y coordenadas
  const interactiveSelector =
    'button, a[href], input, textarea, select, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="menuitemradio"], [contenteditable="true"], summary';
  const rawInteractives = Array.from(rootEl.querySelectorAll(interactiveSelector));
  const elements = [];

  for (const el of rawInteractives) {
    if (elements.length >= maxElements) break;
    if (el.closest('#ctm-red-pointer-host')) continue;
    const rect = el.getBoundingClientRect();
    if (rect.width < 4 || rect.height < 4) continue;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') continue;

    const label = (
      el.getAttribute('aria-label') ||
      el.getAttribute('title') ||
      el.getAttribute('placeholder') ||
      el.innerText ||
      el.textContent ||
      el.getAttribute('value') ||
      ''
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);

    const cx = Math.round(rect.left + rect.width / 2);
    const cy = Math.round(rect.top + rect.height / 2);
    const inViewport = rect.bottom >= 0 && rect.top <= vh && rect.right >= 0 && rect.left <= vw;

    elements.push({
      tag: el.tagName.toLowerCase(),
      type: el.getAttribute('type') || el.getAttribute('role') || '',
      label,
      selector: buildUniqueSelector(el),
      x: cx,
      y: cy,
      w: Math.round(rect.width),
      h: Math.round(rect.height),
      inViewport,
    });
  }

  // 2) Clonar y limpiar HTML para eliminar scripts/styles/svg pesados y atributos ruidosos
  const clone = rootEl.cloneNode(true);
  if (clone.nodeType === 1) {
    clone
      .querySelectorAll('script, style, noscript, template, link[rel="stylesheet"], #ctm-red-pointer-host')
      .forEach((n) => n.remove());
    clone.querySelectorAll('svg').forEach((svg) => {
      svg.innerHTML = '';
    });
    const walker = document.createTreeWalker(clone, NodeFilter.SHOW_COMMENT);
    const comments = [];
    while (walker.nextNode()) comments.push(walker.currentNode);
    comments.forEach((c) => c.parentNode?.removeChild(c));

    const keepAttrs = new Set([
      'id',
      'class',
      'role',
      'type',
      'name',
      'href',
      'aria-label',
      'aria-expanded',
      'aria-selected',
      'aria-checked',
      'placeholder',
      'title',
      'data-testid',
      'data-test-id',
      'disabled',
      'value',
    ]);
    clone.querySelectorAll('*').forEach((node) => {
      for (const attr of Array.from(node.attributes)) {
        const name = attr.name.toLowerCase();
        if (!keepAttrs.has(name)) {
          node.removeAttribute(attr.name);
        } else if (name === 'href' && /^data:/i.test(attr.value)) {
          node.setAttribute('href', '[data-url]');
        } else if (name === 'class' && attr.value.length > 80) {
          node.setAttribute('class', attr.value.split(/\s+/).slice(0, 4).join(' '));
        }
      }
    });
  }

  const rawHtml = (clone.outerHTML || '').replace(/\s{2,}/g, ' ').replace(/>\s+</g, '>\n<').trim();
  const truncated = rawHtml.length > maxHtmlChars;
  const html = truncated ? `${rawHtml.slice(0, maxHtmlChars)}\n<!-- ... HTML truncado ... -->` : rawHtml;

  return {
    ok: true,
    title: document.title || '',
    url: window.location.href,
    viewport: { width: vw, height: vh, scrollX: Math.round(window.scrollX), scrollY: Math.round(window.scrollY) },
    elements,
    html,
    truncated,
  };
}

// Función autocontenida inyectada en la pestaña destino para dibujar el puntito rojo pulsante
async function pageDrawRedPointerOverlay(options) {
  const opts = options || {};
  const selector = typeof opts.selector === 'string' ? opts.selector.trim() : '';
  const textQuery = typeof opts.text === 'string' ? opts.text.trim() : '';
  const label = typeof opts.label === 'string' ? opts.label.trim() : '';
  const durationSec = Math.max(3, Math.min(60, Number(opts.durationSec) || 12));

  const HOST_ID = 'ctm-red-pointer-host';
  const prev = document.getElementById(HOST_ID);
  if (prev) prev.remove();
  if (typeof window.__ctmPointerCleanup === 'function') {
    try {
      window.__ctmPointerCleanup();
    } catch {
      // Ignorar
    }
  }

  function parseCoord(raw, maxDim) {
    if (raw === undefined || raw === null || raw === '') return null;
    const str = String(raw).trim();
    if (str.endsWith('%')) {
      const pct = Number.parseFloat(str.slice(0, -1));
      if (Number.isFinite(pct)) return Math.round((pct / 100) * maxDim);
      return null;
    }
    const num = Number.parseFloat(str);
    if (Number.isFinite(num)) return Math.round(num);
    return null;
  }

  function isVisibleEl(el) {
    if (!el || el.nodeType !== 1) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width < 2 || rect.height < 2) return false;
    const st = window.getComputedStyle(el);
    return st.display !== 'none' && st.visibility !== 'hidden' && st.opacity !== '0';
  }

  let targetEl = null;

  // 1) Buscar por selector CSS
  if (selector) {
    try {
      const found = document.querySelector(selector);
      if (found && isVisibleEl(found)) targetEl = found;
    } catch {
      // Selector inválido -> probar fallback
    }
  }

  // 2) Fallback por texto visible aproximado
  if (!targetEl && textQuery) {
    const norm = (s) =>
      String(s || '')
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/g, '')
        .toLowerCase()
        .replace(/\s+/g, ' ')
        .trim();
    const q = norm(textQuery);
    const candidates = Array.from(
      document.querySelectorAll(
        'button, a, [role="button"], [role="link"], [role="tab"], [role="menuitem"], label, input, summary, h1, h2, h3, h4, span, div',
      ),
    ).filter(isVisibleEl);

    const getLabelText = (el) =>
      norm(
        el.getAttribute('aria-label') ||
          el.getAttribute('title') ||
          el.getAttribute('placeholder') ||
          el.innerText ||
          el.textContent ||
          '',
      );

    targetEl =
      candidates.find((el) => getLabelText(el) === q) ||
      candidates.find((el) => {
        const t = getLabelText(el);
        return t.length > 0 && t.length <= 120 && t.includes(q);
      }) ||
      null;
  }

  if (targetEl) {
    try {
      targetEl.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      await new Promise((r) => setTimeout(r, 240));
    } catch {
      // Ignorar
    }
  }

  const vw = window.innerWidth || document.documentElement.clientWidth || 1280;
  const vh = window.innerHeight || document.documentElement.clientHeight || 720;

  let cx = null;
  let cy = null;
  let boxRect = null;
  let mode = 'coords';

  if (targetEl && isVisibleEl(targetEl)) {
    const r = targetEl.getBoundingClientRect();
    boxRect = { left: r.left, top: r.top, width: r.width, height: r.height };
    cx = Math.round(r.left + r.width / 2);
    cy = Math.round(r.top + r.height / 2);
    mode = 'element';
  } else {
    cx = parseCoord(opts.x, vw);
    cy = parseCoord(opts.y, vh);
    if (cx === null || cy === null) {
      return {
        ok: false,
        error:
          'No se encontró el elemento indicado y tampoco se proporcionaron coordenadas x/y válidas.',
      };
    }
    cx = Math.max(12, Math.min(vw - 12, cx));
    cy = Math.max(12, Math.min(vh - 12, cy));
  }

  const host = document.createElement('div');
  host.id = HOST_ID;
  host.style.cssText =
    'position:fixed;inset:0;pointer-events:none;z-index:2147483647;overflow:visible;';
  const shadow = host.attachShadow({ mode: 'open' });

  shadow.innerHTML = `
    <style>
      @keyframes ctmPulseRing {
        0% { transform: translate(-50%, -50%) scale(0.6); opacity: 0.95; }
        70% { transform: translate(-50%, -50%) scale(2.8); opacity: 0; }
        100% { transform: translate(-50%, -50%) scale(2.8); opacity: 0; }
      }
      @keyframes ctmDotBeat {
        0%, 100% { transform: translate(-50%, -50%) scale(1); }
        50% { transform: translate(-50%, -50%) scale(1.18); }
      }
      .ctm-root {
        position: fixed;
        inset: 0;
        pointer-events: none;
        transition: opacity 0.35s ease;
      }
      .ctm-box {
        position: fixed;
        border: 2px solid #ef4444;
        border-radius: 8px;
        box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.22), 0 0 18px rgba(239, 68, 68, 0.45);
        background: rgba(239, 68, 68, 0.08);
        pointer-events: none;
        display: none;
      }
      .ctm-ring, .ctm-ring2 {
        position: fixed;
        width: 24px;
        height: 24px;
        border-radius: 9999px;
        border: 3px solid #ef4444;
        box-sizing: border-box;
        pointer-events: none;
        animation: ctmPulseRing 1.5s cubic-bezier(0.2, 0.7, 0.3, 1) infinite;
      }
      .ctm-ring2 {
        animation-delay: 0.75s;
      }
      .ctm-dot {
        position: fixed;
        width: 16px;
        height: 16px;
        border-radius: 9999px;
        background: #ef4444;
        border: 2.5px solid #ffffff;
        box-shadow: 0 0 14px rgba(239, 68, 68, 0.95), 0 2px 6px rgba(0, 0, 0, 0.45);
        box-sizing: border-box;
        pointer-events: none;
        animation: ctmDotBeat 1.2s ease-in-out infinite;
      }
      .ctm-label {
        position: fixed;
        max-width: 280px;
        padding: 6px 11px;
        border-radius: 9999px;
        background: rgba(17, 24, 39, 0.94);
        color: #f9fafb;
        border: 1.5px solid #ef4444;
        box-shadow: 0 6px 20px rgba(0, 0, 0, 0.42);
        font: 600 12.5px/1.35 system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
        letter-spacing: 0.01em;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
        pointer-events: none;
      }
      .ctm-label-dot {
        display: inline-block;
        width: 7px;
        height: 7px;
        border-radius: 9999px;
        background: #ef4444;
        margin-right: 6px;
        vertical-align: middle;
      }
    </style>
    <div class="ctm-root">
      <div class="ctm-box"></div>
      <div class="ctm-ring"></div>
      <div class="ctm-ring2"></div>
      <div class="ctm-dot"></div>
      <div class="ctm-label" style="display:none;"><span class="ctm-label-dot"></span><span class="ctm-label-txt"></span></div>
    </div>
  `;

  const rootDiv = shadow.querySelector('.ctm-root');
  const boxEl = shadow.querySelector('.ctm-box');
  const ringEl = shadow.querySelector('.ctm-ring');
  const ring2El = shadow.querySelector('.ctm-ring2');
  const dotEl = shadow.querySelector('.ctm-dot');
  const labelEl = shadow.querySelector('.ctm-label');
  const labelTxt = shadow.querySelector('.ctm-label-txt');

  if (label) {
    labelTxt.textContent = label;
    labelEl.style.display = 'block';
  }

  function placeAt(px, py, rect) {
    dotEl.style.left = `${px}px`;
    dotEl.style.top = `${py}px`;
    ringEl.style.left = `${px}px`;
    ringEl.style.top = `${py}px`;
    ring2El.style.left = `${px}px`;
    ring2El.style.top = `${py}px`;

    if (rect) {
      boxEl.style.display = 'block';
      boxEl.style.left = `${Math.round(rect.left - 3)}px`;
      boxEl.style.top = `${Math.round(rect.top - 3)}px`;
      boxEl.style.width = `${Math.round(rect.width + 6)}px`;
      boxEl.style.height = `${Math.round(rect.height + 6)}px`;
    } else {
      boxEl.style.display = 'none';
    }

    if (label) {
      const curW = window.innerWidth || vw;
      const curH = window.innerHeight || vh;
      const placeLeft = px > curW - 260;
      const placeAbove = py > curH - 80;
      labelEl.style.left = `${Math.max(10, Math.min(curW - 220, placeLeft ? px - 220 : px + 18))}px`;
      labelEl.style.top = `${Math.max(10, Math.min(curH - 42, placeAbove ? py - 42 : py - 14))}px`;
    }
  }

  placeAt(cx, cy, boxRect);
  (document.body || document.documentElement).appendChild(host);

  const syncPosition = () => {
    if (!targetEl || !targetEl.isConnected) return;
    const r = targetEl.getBoundingClientRect();
    placeAt(Math.round(r.left + r.width / 2), Math.round(r.top + r.height / 2), r);
  };

  let cleaned = false;
  let fadeTimer = null;
  let removeTimer = null;

  const cleanup = () => {
    if (cleaned) return;
    cleaned = true;
    window.removeEventListener('scroll', syncPosition, true);
    window.removeEventListener('resize', syncPosition);
    document.removeEventListener('click', onUserClick, true);
    if (fadeTimer) clearTimeout(fadeTimer);
    if (removeTimer) clearTimeout(removeTimer);
    if (host.isConnected) host.remove();
    if (window.__ctmPointerCleanup === cleanup) {
      window.__ctmPointerCleanup = null;
    }
  };

  const onUserClick = (ev) => {
    if (!targetEl) return;
    if (ev.target === targetEl || targetEl.contains(ev.target)) {
      dotEl.style.background = '#22c55e';
      rootDiv.style.opacity = '0';
      setTimeout(cleanup, 280);
    }
  };

  window.addEventListener('scroll', syncPosition, true);
  window.addEventListener('resize', syncPosition);
  document.addEventListener('click', onUserClick, true);
  window.__ctmPointerCleanup = cleanup;

  fadeTimer = setTimeout(() => {
    rootDiv.style.opacity = '0';
  }, Math.max(1000, durationSec * 1000 - 350));
  removeTimer = setTimeout(cleanup, durationSec * 1000);

  const elText = targetEl
    ? (targetEl.getAttribute('aria-label') || targetEl.innerText || targetEl.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 60)
    : '';

  return {
    ok: true,
    mode,
    x: cx,
    y: cy,
    elementText: elText,
    durationSec,
  };
}

async function executeTabInspectItem(item) {
  const startedAt = Date.now();
  const params = parseStructuredTagParams(item.command);
  const action = (params.action || 'read').toLowerCase();

  try {
    if (action === 'list') {
      const allTabs = await chrome.tabs.query({});
      const webTabs = allTabs.filter((t) => typeof t.id === 'number' && isInspectableWebUrl(t.url));
      const lines = [
        `Pestañas abiertas en Chrome (${webTabs.length}):`,
        ...webTabs.map((t) => {
          const flags = [];
          if (t.active) flags.push('activa');
          if (CTM.isClaudeUrl(t.url)) flags.push('Claude');
          if (t.id === lastInspectedBrowserTabId) flags.push('última inspeccionada');
          const suffix = flags.length > 0 ? ` [${flags.join(', ')}]` : '';
          return `- tabId=${t.id} | ${t.title || '(sin título)'} | ${t.url}${suffix}`;
        }),
      ];
      const formatted = lines.join('\n');
      item.exitCode = 0;
      item.durationMs = Date.now() - startedAt;
      item.stdout = formatted;
      item.formattedForClaude = formatted;
      item.status = 'done';
      broadcastState();
      return true;
    }

    const parsedTabId = params.tabid ? Number.parseInt(params.tabid, 10) : null;
    const resolved = await resolveExternalBrowserTab({
      tabId: Number.isInteger(parsedTabId) ? parsedTabId : null,
      match: params.match || params.url || params.title || '',
      preferLastInspected: false,
    });

    if (!resolved.ok || !resolved.tab) {
      item.exitCode = 1;
      item.durationMs = Date.now() - startedAt;
      item.error = resolved.error || 'No se encontró ninguna pestaña para inspeccionar.';
      item.formattedForClaude = `No se pudo inspeccionar la pestaña: ${item.error}`;
      item.status = 'error';
      broadcastState();
      return false;
    }

    const tab = resolved.tab;
    lastInspectedBrowserTabId = tab.id;

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: pageExtractTabHtmlSnapshot,
      args: [{ selector: params.selector || '', maxHtmlChars: 14000, maxElements: 60 }],
    });

    const snap = results?.[0]?.result;
    if (!snap || !snap.ok) {
      item.exitCode = 1;
      item.durationMs = Date.now() - startedAt;
      item.error = snap?.error || 'No se pudo leer el DOM de la pestaña.';
      item.formattedForClaude = `No se pudo inspeccionar la pestaña [${tab.id}]: ${item.error}`;
      item.status = 'error';
      broadcastState();
      return false;
    }

    const elemLines =
      Array.isArray(snap.elements) && snap.elements.length > 0
        ? [
            `Elementos interactivos (${snap.elements.length}):`,
            ...snap.elements.map(
              (el, idx) =>
                `${idx + 1}. <${el.tag}${el.type ? ` type="${el.type}"` : ''}> "${el.label}" · selector: \`${el.selector}\` · pos: (${el.x}, ${el.y}) [${el.w}x${el.h}]${el.inViewport ? '' : ' (fuera de viewport)'}`,
            ),
          ]
        : ['Elementos interactivos: (ninguno visible)'];

    const formatted = [
      `Inspección de pestaña [tabId=${tab.id}]`,
      `Título: ${snap.title || tab.title || '(sin título)'}`,
      `URL: ${snap.url || tab.url}`,
      `Viewport: ${snap.viewport.width}x${snap.viewport.height} (scroll ${snap.viewport.scrollX}, ${snap.viewport.scrollY})`,
      '',
      ...elemLines,
      '',
      'HTML limpio:',
      '```html',
      snap.html,
      '```',
    ].join('\n');

    item.exitCode = 0;
    item.durationMs = Date.now() - startedAt;
    item.stdout = formatted;
    item.formattedForClaude = formatted;
    item.status = 'done';
    broadcastState();
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    item.exitCode = 1;
    item.durationMs = Date.now() - startedAt;
    item.error = msg;
    item.formattedForClaude = `No se pudo inspeccionar la pestaña: ${msg}`;
    item.status = 'error';
    broadcastState();
    return false;
  }
}

async function executePointOverlayItem(item) {
  const startedAt = Date.now();
  const params = parseStructuredTagParams(item.command);
  const parsedTabId = params.tabid ? Number.parseInt(params.tabid, 10) : null;
  const durationSec = params.duration ? Number.parseFloat(params.duration) : 12;

  try {
    const resolved = await resolveExternalBrowserTab({
      tabId: Number.isInteger(parsedTabId) ? parsedTabId : null,
      match: params.match || params.url || params.title || '',
      preferLastInspected: true,
    });

    if (!resolved.ok || !resolved.tab) {
      item.exitCode = 1;
      item.durationMs = Date.now() - startedAt;
      item.error = resolved.error || 'No se encontró una pestaña abierta para dibujar el punto rojo.';
      item.formattedForClaude = `No se pudo señalar el elemento: ${item.error}`;
      item.status = 'error';
      broadcastState();
      return false;
    }

    const tab = resolved.tab;
    lastInspectedBrowserTabId = tab.id;

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: pageDrawRedPointerOverlay,
      args: [
        {
          selector: params.selector || '',
          text: params.text || '',
          x: params.x ?? '',
          y: params.y ?? '',
          label: params.label || params.message || params.motivo || '',
          durationSec: Number.isFinite(durationSec) ? durationSec : 12,
        },
      ],
    });

    const res = results?.[0]?.result;
    if (!res || !res.ok) {
      item.exitCode = 1;
      item.durationMs = Date.now() - startedAt;
      item.error = res?.error || 'No se pudo dibujar el puntito rojo en la pestaña.';
      item.formattedForClaude = `No se pudo señalar en la pestaña [${tab.id}]: ${item.error}`;
      item.status = 'error';
      broadcastState();
      return false;
    }

    const targetDesc =
      res.mode === 'element'
        ? `elemento${res.elementText ? ` "${res.elementText}"` : ''} en (${res.x}, ${res.y})`
        : `coordenadas (${res.x}, ${res.y})`;
    const formatted = `Puntito rojo mostrado en pestaña [tabId=${tab.id}] "${tab.title || tab.url}" sobre ${targetDesc} durante ${res.durationSec}s.`;

    item.exitCode = 0;
    item.durationMs = Date.now() - startedAt;
    item.stdout = formatted;
    item.formattedForClaude = formatted;
    item.status = 'done';
    broadcastState();
    return true;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    item.exitCode = 1;
    item.durationMs = Date.now() - startedAt;
    item.error = msg;
    item.formattedForClaude = `No se pudo señalar en la pestaña: ${msg}`;
    item.status = 'error';
    broadcastState();
    return false;
  }
}

async function executeSingleItem(item) {
  item.status = 'running';
  item.error = '';
  item.sentState = 'idle';
  broadcastState({ scrollTop: true });

  // Inspección de otra pestaña ([CTM:TAB]) y puntero visual ([CTM:POINT]) corren directo en Chrome
  if (item.blockType === 'tab') {
    return await executeTabInspectItem(item);
  }
  if (item.blockType === 'point') {
    return await executePointOverlayItem(item);
  }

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
      if (!batch || batch.stopped || batch.sentCombined) continue;
      if (!isBatchStillOnActiveConversation(batch)) {
        batch.stopped = true;
        cancelRemainingInBatch(batch, 0, 'Omitido porque cambiaste de conversación.');
        continue;
      }

      activeBatchId = batch.id;
      batch.pausedForConfirm = false;
      broadcastState();

      const items = getBatchItems(batch);
      let paused = false;

      for (let i = 0; i < items.length; i += 1) {
        const item = items[i];

        if (batch.stopped || chainStoppedByUser || !isBatchStillOnActiveConversation(batch)) {
          batch.stopped = true;
          cancelRemainingInBatch(batch, i, 'Detenido por el usuario o cambio de chat.');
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

      if (config?.autoSend && !batch.sentCombined && !batch.stopped && isBatchStillOnActiveConversation(batch)) {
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
  if (!item || item.status !== 'confirm') return;
  const st = typeof item.tabId === 'number' ? tabStates[String(item.tabId)] : null;
  if (st && item.convKey && st.currentConvKey && item.convKey !== st.currentConvKey) {
    item.status = 'cancelled';
    item.cancelReason = 'Omitido porque cambiaste de conversación.';
    broadcastState();
    return;
  }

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
  if (batch.sentCombined) return;
  batch.stopped = false;
  broadcastState();
  enqueueBatch(batch.id);
}

async function rejectConfirmItem(item) {
  if (!item || item.status !== 'confirm') return;
  const st = typeof item.tabId === 'number' ? tabStates[String(item.tabId)] : null;
  if (st && item.convKey && st.currentConvKey && item.convKey !== st.currentConvKey) {
    item.status = 'cancelled';
    item.cancelReason = 'Omitido porque cambiaste de conversación.';
    broadcastState();
    return;
  }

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

  if (config?.autoSend && !batch.sentCombined) {
    await sendBatchResultToClaude(batch, true);
  } else {
    emitStatus('Comando rechazado', 'warn');
  }
}

function runManualItem(item) {
  if (!item) return;
  if (item.status === 'running') return;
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
  await sendBatchResultToClaude(targetBatch, true, { forceManual: true });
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
      usageStats:
        data.usageStats && typeof data.usageStats === 'object'
          ? data.usageStats
          : prevConv?.usageStats || null,
      rateLimit:
        data.rateLimit && typeof data.rateLimit === 'object'
          ? data.rateLimit
          : prevConv?.rateLimit || null,
      messages: Array.isArray(data.messages) ? data.messages : [],
    });
  }
  void ensureCliWebSocket();

  // Si Claude alcanzó el límite de cuota en esta pestaña, no seguir enviando respuestas al input bloqueado
  // y disparar cambio automático de cuenta + traslado .md si hay otra cuenta registrada disponible
  if (data.rateLimit && data.rateLimit.reached) {
    abortBatchesForTab(
      tabId,
      st.currentConvKey || data.convId || `tab:${tabId}`,
      `Cuota de Claude agotada${data.rateLimit.resetTime ? ` (vuelve ${data.rateLimit.resetTime})` : ''}.`,
    );
    emitStatus(
      `Cuota de Claude agotada${data.rateLimit.resetTime ? ` · vuelve ${data.rateLimit.resetTime}` : ''}`,
      'err',
    );
    broadcastState();
    void handleAutoRotateOnRateLimit(tabId, data);
    return;
  }

  // Si la SPA de Claude está en plena transición entre dos chats (URL != data-conv-id), esperar a que estabilice
  if (data.transitioning) {
    broadcastState({ persist: false });
    return;
  }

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
    if (Array.isArray(knownBlocksByConv[oldKey])) {
      for (const bid of knownBlocksByConv[oldKey]) {
        rememberBlockForConv(data.convId, bid);
      }
      delete knownBlocksByConv[oldKey];
    }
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
    chronological.forEach((block) => {
      if (!block.isStreaming) {
        if (!st.seededBlockIds.includes(block.id)) {
          st.seededBlockIds.push(block.id);
        }
        rememberBlockForConv(convKey, block.id);
      }
    });
    broadcastState();
  };

  if (convKey !== st.currentConvKey) {
    const previousConvKey = st.currentConvKey;
    st.currentConvKey = convKey;
    st.lastSeenHumanCount = humanCount;
    st.expectedAutoHumanCount = null;
    st.convSwitchedAt = Date.now();
    // Restaurar memoria de bloques ya conocidos si volvemos a un chat visitado antes
    const remembered = Array.isArray(knownBlocksByConv[convKey]) ? [...knownBlocksByConv[convKey]] : [];
    st.seededBlockIds = remembered;
    st.handledBlockIds = [...remembered];
    st.awaitingInitialHydration = Boolean(data.convId) && (data.totalMessages || 0) === 0;

    // Cancelar cualquier lote activo/encolado/pendiente de confirmación de la conversación anterior
    if (previousConvKey) {
      abortBatchesForTab(tabId, previousConvKey, 'Cambiaste de conversación.');
    }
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
    st.convSwitchedAt = Date.now();
    st.lastSeenHumanCount = humanCount;
    seedInitialConversationBlocks(protocolBlocks);
    return;
  }

  if (humanCount > st.lastSeenHumanCount) {
    st.convSwitchedAt = 0;
    if (st.expectedAutoHumanCount !== null && humanCount <= st.expectedAutoHumanCount) {
      st.expectedAutoHumanCount = null;
    } else {
      resetChainStateForNewHumanTurn();
    }
    st.lastSeenHumanCount = humanCount;
  }

  const seededSet = new Set(st.seededBlockIds);
  const handledSet = new Set(st.handledBlockIds);
  const inSwitchGraceWindow =
    typeof st.convSwitchedAt === 'number' &&
    st.convSwitchedAt > 0 &&
    Date.now() - st.convSwitchedAt < CONV_SWITCH_HYDRATION_GRACE_MS;
  const lastRoleIsHuman = data.lastMessageRole === 'human';
  const chronological = [...protocolBlocks].reverse();
  const turnsMap = new Map();

  for (const block of chronological) {
    if (seededSet.has(block.id) || handledSet.has(block.id) || isBlockKnownForConv(convKey, block.id)) {
      continue;
    }

    // REGLA ANTI-REINYECCIÓN:
    // 1) Nunca auto-ejecutar bloques de mensajes antiguos (por scroll, virtualización o clicks en botones de la UI).
    // 2) Nunca auto-ejecutar si el último mensaje del chat ya es del usuario (ese turno de Claude ya quedó atrás).
    // 3) Durante la ventana de hidratación tras cambiar de chat, sembrar bloques ya terminados sin ejecutarlos.
    if (!block.isLastMessage || lastRoleIsHuman || (inSwitchGraceWindow && !block.isStreaming)) {
      if (!block.isStreaming) {
        seededSet.add(block.id);
        st.seededBlockIds.push(block.id);
        rememberBlockForConv(convKey, block.id);
      }
      continue;
    }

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
        rememberBlockForConv(convKey, b.id);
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
    if (next && !next.stopped && !next.sentCombined && isBatchStillOnActiveConversation(next)) {
      enqueueBatch(next.id);
    }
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

  if (message.type === 'CTM_BG_ACCOUNTS_LIST') {
    void ensureInitialized().then(async () => {
      try {
        const accounts = await refreshPublicSavedAccounts();
        sendResponse({ ok: true, accounts });
      } catch (err) {
        sendResponse({
          ok: false,
          accounts: [],
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    return true;
  }

  if (message.type === 'CTM_BG_ACCOUNTS_REGISTER') {
    void ensureInitialized().then(async () => {
      try {
        const res = await registerCurrentClaudeAccount({
          customLabel: typeof message.label === 'string' ? message.label : '',
        });
        sendResponse(res);
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    return true;
  }

  if (message.type === 'CTM_BG_ACCOUNTS_SWITCH') {
    void ensureInitialized().then(async () => {
      try {
        const res = await switchSavedClaudeAccount(String(message.accountId || ''), {
          targetTabId: typeof message.tabId === 'number' ? message.tabId : null,
          checkLimitAfterReload: true,
        });
        sendResponse(res);
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    return true;
  }

  if (message.type === 'CTM_BG_ACCOUNTS_CLEAN_LOGIN') {
    void ensureInitialized().then(async () => {
      try {
        const res = await prepareCleanLoginForAnotherAccount({
          targetTabId: typeof message.tabId === 'number' ? message.tabId : null,
        });
        sendResponse(res);
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    });
    return true;
  }

  if (message.type === 'CTM_BG_ACCOUNTS_DELETE') {
    void ensureInitialized().then(async () => {
      try {
        const res = await deleteSavedClaudeAccount(String(message.accountId || ''));
        sendResponse(res);
      } catch (err) {
        sendResponse({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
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
      if (changeInfo.url) {
        const st = tabStates[String(tabId)];
        const m = String(changeInfo.url).match(/\/chat\/([^/?#]+)/i);
        const nextUrlConvId = m ? m[1] : `tab:${tabId}`;
        if (st && st.currentConvKey && st.currentConvKey !== nextUrlConvId && st.currentConvKey !== `tab:${tabId}`) {
          abortBatchesForTab(tabId, st.currentConvKey, 'Cambiaste de conversación.');
          st.convSwitchedAt = Date.now();
          broadcastState();
        }
      }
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
