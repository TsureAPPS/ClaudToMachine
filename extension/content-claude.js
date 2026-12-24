(() => {
  'use strict';

  if (typeof window.__CTM_CLAUDE_CLEANUP__ === 'function') {
    window.__CTM_CLAUDE_CLEANUP__();
  }

  const EDITOR_SELECTORS = [
    'div[data-testid="chat-input"][contenteditable="true"]',
    'div.ProseMirror[data-cds="Editor"][contenteditable="true"]',
    'div.tiptap.ProseMirror[contenteditable="true"]',
    '[data-cds="ChatComposerEditor"] [role="textbox"][contenteditable="true"]',
    'div[role="textbox"][contenteditable="true"]',
  ];

  const SEND_BUTTON_SELECTORS = [
    'button[data-testid="chat-input-send"]',
    '[data-cds-part="send-slot"] button[type="submit"]',
    '[data-cds-part="send-slot"] button',
    'button[aria-label="Enviar mensaje"]',
    'button[aria-label="Send message"]',
  ];

  function waitFrame(ms = 24) {
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') {
      return new Promise((resolve) => setTimeout(resolve, ms));
    }
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(fallback);
        resolve();
      };
      // Fallback por si la ventana se minimiza o pierde foco justo durante rAF
      const fallback = setTimeout(finish, Math.max(ms, 60));
      requestAnimationFrame(() => setTimeout(finish, 16));
    });
  }

  function findClaudeEditor() {
    for (const selector of EDITOR_SELECTORS) {
      const candidates = document.querySelectorAll(selector);
      for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          return el;
        }
      }
      if (candidates.length > 0) {
        return candidates[0];
      }
    }
    return null;
  }

  function findSendButton() {
    for (const selector of SEND_BUTTON_SELECTORS) {
      const candidates = document.querySelectorAll(selector);
      for (const el of candidates) {
        const rect = el.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          return el;
        }
      }
      if (candidates.length > 0) {
        return candidates[0];
      }
    }
    return null;
  }

  function isButtonDisabled(btn) {
    if (!btn) return true;
    return Boolean(btn.disabled || btn.getAttribute('aria-disabled') === 'true');
  }

  async function clickSendButton(maxWaitMs = 2500) {
    const deadline = Date.now() + maxWaitMs;
    let btn = findSendButton();

    while (Date.now() < deadline) {
      btn = findSendButton();
      if (btn && !isButtonDisabled(btn)) {
        break;
      }
      await waitFrame(40);
    }

    if (!btn) {
      return {
        ok: false,
        error: 'No se encontró el botón de enviar (chat-input-send) en Claude.',
      };
    }

    if (isButtonDisabled(btn)) {
      return {
        ok: false,
        error: 'El botón de enviar en Claude está deshabilitado (verifica que haya texto en el input).',
      };
    }

    try {
      btn.focus({ preventScroll: true });
    } catch {
      btn.focus();
    }
    btn.click();
    await waitFrame(40);

    return {
      ok: true,
      sent: true,
      buttonTestId: btn.getAttribute('data-testid') || null,
    };
  }

  function getEditorText(editor) {
    if (editor.getAttribute('data-doc-empty') === 'true') {
      const raw = (editor.innerText || editor.textContent || '').replace(/[\u200B\r\n]/g, '').trim();
      if (!raw) return '';
    }
    return (editor.innerText || editor.textContent || '').replace(/\u200B/g, '').trim();
  }

  function selectAllInside(editor) {
    editor.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function moveCaretToEnd(editor) {
    editor.focus();
    const sel = window.getSelection();
    if (!sel) return;
    const range = document.createRange();
    range.selectNodeContents(editor);
    range.collapse(false);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  async function clearEditor(editor) {
    selectAllInside(editor);
    await waitFrame(24);
    try {
      document.execCommand('selectAll', false);
      document.execCommand('delete', false);
    } catch {
      // Fallback si execCommand no está disponible
    }
    await waitFrame(24);

    // En pestañas minimizadas/sin foco Chrome puede ignorar execCommand('delete'): limpiar vía DOM + InputEvent
    if (getEditorText(editor).length > 0) {
      editor.innerHTML = '<p><br></p>';
      editor.dispatchEvent(
        new InputEvent('input', {
          bubbles: true,
          cancelable: false,
          inputType: 'deleteContentBackward',
        }),
      );
      await waitFrame(24);
    }
  }

  async function tryPasteInsert(editor, text) {
    const before = getEditorText(editor);

    let dt = null;
    try {
      dt = new DataTransfer();
      dt.setData('text/plain', text);
    } catch {
      return { handled: false, inserted: false };
    }

    const pasteEvent = new ClipboardEvent('paste', {
      clipboardData: dt,
      bubbles: true,
      cancelable: true,
    });

    editor.dispatchEvent(pasteEvent);
    await waitFrame();

    const after = getEditorText(editor);
    const sample = text.trim().slice(0, 24);
    const inserted = sample ? after.includes(sample) : after !== before;

    // Si ProseMirror hizo preventDefault(), ya procesó el evento: no disparar fallbacks encima
    return {
      handled: pasteEvent.defaultPrevented || inserted,
      inserted,
    };
  }

  async function tryExecCommandInsert(editor, text) {
    let ok = false;
    try {
      ok = document.execCommand('insertText', false, text);
    } catch {
      ok = false;
    }

    await waitFrame();

    const after = getEditorText(editor);
    const sample = text.trim().slice(0, 24);
    return ok || (sample.length > 0 && after.includes(sample));
  }

  async function tryDomParagraphInsert(editor, text, replace) {
    editor.focus();
    const lines = text.split('\n');

    if (replace) {
      editor.innerHTML = '';
    }

    const frag = document.createDocumentFragment();
    lines.forEach((line) => {
      const p = document.createElement('p');
      if (line.length === 0) {
        p.appendChild(document.createElement('br'));
      } else {
        p.textContent = line;
      }
      frag.appendChild(p);
    });

    editor.appendChild(frag);
    moveCaretToEnd(editor);

    editor.dispatchEvent(
      new InputEvent('input', {
        bubbles: true,
        cancelable: false,
        inputType: 'insertFromPaste',
        data: text,
      }),
    );

    await waitFrame();
    const after = getEditorText(editor);
    const sample = text.trim().slice(0, 24);
    return sample.length === 0 || after.includes(sample);
  }

  async function insertIntoClaude(rawText, mode = 'append', autoSend = false) {
    const editor = findClaudeEditor();
    if (!editor) {
      return {
        ok: false,
        error: 'No se encontró el cuadro de texto de Claude (chat-input) en esta página.',
      };
    }

    editor.focus();
    await waitFrame();

    const existing = getEditorText(editor);
    const replace = mode === 'replace';

    if (replace && existing.length > 0) {
      await clearEditor(editor);
    } else if (existing.length === 0) {
      // Asegura selección limpia dentro del párrafo vacío inicial de ProseMirror
      selectAllInside(editor);
      await waitFrame();
    } else {
      // Modo añadir: posicionar cursor al final y esperar a que ProseMirror sincronice la selección
      moveCaretToEnd(editor);
      await waitFrame();
    }

    const currentAfterPrep = getEditorText(editor);
    const textToInsert = !replace && currentAfterPrep.length > 0 ? `\n${rawText}` : rawText;

    let method = null;
    const pasteResult = await tryPasteInsert(editor, textToInsert);
    if (pasteResult.inserted) {
      method = 'paste';
    } else if (pasteResult.handled) {
      await waitFrame();
      const delayed = getEditorText(editor);
      const sample = rawText.trim().slice(0, 24);
      if (!sample || delayed.includes(sample)) {
        method = 'paste';
      }
    }

    if (!method && (await tryExecCommandInsert(editor, textToInsert))) {
      method = 'execCommand';
    }

    if (!method && (await tryDomParagraphInsert(editor, textToInsert, replace))) {
      method = 'dom';
    }

    if (!method) {
      return {
        ok: false,
        error: 'El editor de Claude no aceptó la inserción automática.',
      };
    }

    const result = {
      ok: true,
      method,
      length: rawText.length,
      editorText: getEditorText(editor),
      sent: false,
    };

    if (autoSend) {
      const sendRes = await clickSendButton();
      if (!sendRes.ok) {
        return {
          ...result,
          sent: false,
          sendError: sendRes.error,
        };
      }
      result.sent = true;
    }

    return result;
  }

  const SHELL_UNIX_LANGS = new Set(['bash', 'sh', 'zsh', 'shell', 'fish', 'console', 'terminal', 'ksh']);
  const SHELL_WIN_LANGS = new Set(['powershell', 'ps1', 'pwsh', 'cmd', 'bat', 'batch', 'dos']);

  function sanitizeCommandText(raw) {
    const original = typeof raw === 'string' ? raw : '';
    const hadNbsp = /\u00A0/.test(original);
    const hadZeroWidth = /[\u200B-\u200D\uFEFF]/.test(original);
    const cleaned = original
      .replace(/\r\n/g, '\n')
      .replace(/\r/g, '\n')
      .replace(/\u00A0/g, ' ')
      .replace(/[\u200B-\u200D\uFEFF]/g, '')
      .replace(/^\n+|\n+$/g, '');

    return {
      cleaned,
      hadNbsp,
      hadZeroWidth,
      sanitized: hadNbsp || hadZeroWidth,
    };
  }

  function detectBlockLanguage(groupEl, codeEl) {
    const chromeEl = groupEl.querySelector('[data-chrome]');
    if (chromeEl && chromeEl.textContent) {
      const lang = chromeEl.textContent.trim().toLowerCase();
      if (lang) return lang;
    }

    if (codeEl && codeEl.className) {
      const match = String(codeEl.className).match(/language-([a-z0-9_+-]+)/i);
      if (match && match[1]) return match[1].toLowerCase();
    }

    const aria = groupEl.getAttribute('aria-label') || '';
    const ariaMatch = aria.match(/c[oó]digo\s+([a-z0-9_+-]+)/i) || aria.match(/code\s+([a-z0-9_+-]+)/i);
    if (ariaMatch && ariaMatch[1]) return ariaMatch[1].toLowerCase();

    return 'text';
  }

  function classifyOsFamily(language) {
    if (SHELL_UNIX_LANGS.has(language)) return 'unix';
    if (SHELL_WIN_LANGS.has(language)) return 'windows';
    return 'other';
  }

  function detectProtocolMetadata(groupEl, cleanedCommand) {
    const wrapper = groupEl.closest('[data-not-prose]') || groupEl;
    let isProtocol = false;
    let requiresConfirmByTag = false;
    let reason = '';
    let finalCommand = cleanedCommand;

    const parseTagAttrs = (tagText) => {
      if (/\b(confirm|write|modify|sudo|danger)\b/i.test(tagText)) {
        requiresConfirmByTag = true;
      }
    };

    // 1. Buscar etiqueta [CTM:RUN] o [CTM:RUN confirm] en los párrafos inmediatamente anteriores
    let prev = wrapper.previousElementSibling;
    let steps = 0;
    while (prev && steps < 3) {
      const txt = (prev.textContent || '').trim();
      if (/\[\/CTM:RUN\]/i.test(txt)) {
        break;
      }
      const tagMatch = txt.match(/\[CTM:RUN([^\]]*)\]/i);
      if (tagMatch) {
        isProtocol = true;
        parseTagAttrs(tagMatch[1] || '');
        const withoutTag = txt.replace(/\[CTM:RUN[^\]]*\]/gi, '').trim();
        const motivoMatch = withoutTag.match(/motivo\s*:\s*(.+)/i);
        reason = (motivoMatch ? motivoMatch[1] : withoutTag).trim();
        break;
      }
      if (!reason && /^motivo\s*:/i.test(txt)) {
        reason = txt.replace(/^motivo\s*:\s*/i, '').trim();
      }
      prev = prev.previousElementSibling;
      steps += 1;
    }

    // 2. Fallback: si Claude puso "# [CTM:RUN] ..." en la primera línea del bloque de código
    const lines = finalCommand.split('\n');
    if (lines.length > 0) {
      const inlineMatch = lines[0].match(/^\s*#\s*\[CTM:RUN([^\]]*)\]\s*(.*)$/i);
      if (inlineMatch) {
        isProtocol = true;
        parseTagAttrs(inlineMatch[1] || '');
        const inlineReason = (inlineMatch[2] || '').trim();
        if (inlineReason && !reason) reason = inlineReason;
        finalCommand = lines.slice(1).join('\n').trim();
      }
    }

    return {
      isProtocol,
      requiresConfirmByTag,
      reason,
      command: finalCommand,
    };
  }

  function extractCleanNodeText(node) {
    if (!node) return '';
    if (node.nodeType === Node.TEXT_NODE) {
      return node.nodeValue || '';
    }
    if (node.nodeType !== Node.ELEMENT_NODE) {
      return '';
    }

    const tag = node.tagName;
    if (
      tag === 'BUTTON' ||
      tag === 'SVG' ||
      tag === 'SCRIPT' ||
      tag === 'STYLE' ||
      tag === 'NOSCRIPT' ||
      tag === 'TEMPLATE' ||
      node.getAttribute('aria-hidden') === 'true' ||
      node.getAttribute('role') === 'toolbar'
    ) {
      return '';
    }

    if (tag === 'BR') return '\n';

    if (node.getAttribute('role') === 'group') {
      const codeEl = node.querySelector('pre.code-block__code code') || node.querySelector('pre code');
      if (codeEl) {
        const lang = detectBlockLanguage(node, codeEl);
        const { cleaned } = sanitizeCommandText(codeEl.textContent || '');
        if (!cleaned) return '';
        return `\n\`\`\`${lang === 'text' ? '' : lang}\n${cleaned}\n\`\`\`\n`;
      }
    }

    if (tag === 'PRE') {
      const codeEl = node.querySelector('code') || node;
      const { cleaned } = sanitizeCommandText(codeEl.textContent || '');
      if (!cleaned) return '';
      return `\n\`\`\`\n${cleaned}\n\`\`\`\n`;
    }

    if (tag === 'CODE' && !node.closest('pre')) {
      const inline = sanitizeCommandText(node.textContent || '').cleaned;
      return inline ? `\`${inline}\`` : '';
    }

    let inner = '';
    for (const child of node.childNodes) {
      inner += extractCleanNodeText(child);
    }

    if (tag === 'LI') {
      const trimmed = inner.trim();
      return trimmed ? `\n• ${trimmed}` : '';
    }

    if (
      tag === 'P' ||
      tag === 'DIV' ||
      tag === 'SECTION' ||
      tag === 'ARTICLE' ||
      tag === 'BLOCKQUOTE' ||
      tag === 'UL' ||
      tag === 'OL' ||
      tag === 'TR' ||
      /^H[1-6]$/.test(tag)
    ) {
      const trimmed = inner.trim();
      return trimmed ? `\n${trimmed}\n` : '';
    }

    return inner;
  }

  function formatCleanText(raw) {
    return sanitizeCommandText(raw)
      .cleaned
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function getAssistantProseRoots(msgEl) {
    if (!msgEl) return [];
    const allProse = Array.from(msgEl.querySelectorAll('.standard-markdown, [data-cds="Prose"]'));
    if (allProse.length === 0) return [msgEl];

    const rootSet = new Set(allProse);
    const topLevel = allProse.filter((node) => {
      let p = node.parentElement;
      while (p && p !== msgEl) {
        if (rootSet.has(p)) return false;
        p = p.parentElement;
      }
      if (
        node.closest(
          '[data-testid*="thinking"], [data-testid*="thought"], [data-testid*="search-results"]',
        )
      ) {
        return false;
      }
      return true;
    });

    return topLevel.length > 0 ? topLevel : [msgEl];
  }

  function extractAssistantMessageText(msgEl) {
    const roots = getAssistantProseRoots(msgEl);
    const parts = roots.map((r) => formatCleanText(extractCleanNodeText(r))).filter(Boolean);
    return parts.join('\n\n').slice(0, 24_000);
  }

  function estimateTextTokenStats(text) {
    const str = typeof text === 'string' ? text : '';
    const chars = str.length;
    if (chars === 0) return { tokens: 0, chars: 0, words: 0, divisor: 4 };
    const words = str.trim() ? str.trim().split(/\s+/).length : 0;
    const denseMatches = str.match(/[áéíóúüñÁÉÍÓÚÜÑ¿¡{}<>[\]`=;/\\]/g);
    const denseRatio = denseMatches ? denseMatches.length / chars : 0;
    // Margen prudente para español, código o HTML (~3.2 chars/token) vs texto plano (~3.8)
    const divisor = denseRatio >= 0.025 ? 3.2 : 3.8;
    return {
      tokens: Math.ceil(chars / divisor),
      chars,
      words,
      divisor,
    };
  }

  function computeConversationUsageStats(allMessages) {
    const BASE_SYSTEM_TOKENS = 1200;
    let runningContextTokens = allMessages.length > 0 ? BASE_SYSTEM_TOKENS : 0;
    let cumulativeTokens = 0;
    let totalChars = 0;
    let totalWords = 0;
    let humanTurns = 0;
    let assistantTurns = 0;
    let divisorSum = 0;
    let divisorCount = 0;

    for (const msg of allMessages) {
      const st = estimateTextTokenStats(msg.text || '');
      totalChars += st.chars;
      totalWords += st.words;
      if (st.chars > 0) {
        divisorSum += st.divisor;
        divisorCount += 1;
      }

      if (msg.role === 'human') {
        humanTurns += 1;
        runningContextTokens += st.tokens;
      } else {
        assistantTurns += 1;
        // En cada respuesta Claude re-lee toda la conversación previa + genera su salida
        cumulativeTokens += runningContextTokens + st.tokens;
        runningContextTokens += st.tokens;
      }
    }

    // Si el último mensaje es humano y aún no respondió Claude, el acumulado al menos incluye el contexto actual
    if (assistantTurns === 0 && humanTurns > 0) {
      cumulativeTokens = runningContextTokens;
    }

    return {
      totalMessages: allMessages.length,
      humanTurns,
      assistantTurns,
      totalChars,
      totalWords,
      contextTokens: runningContextTokens,
      cumulativeTokens,
      avgDivisor: divisorCount > 0 ? Number((divisorSum / divisorCount).toFixed(1)) : 3.5,
    };
  }

  function extractClaudeMessages(maxMessages = 20) {
    const rawNodes = Array.from(
      document.querySelectorAll(
        'article[data-perf-row="human"], [data-testid="user-message"], div[data-testid="assistant-message"]',
      ),
    );

    const nodeSet = new Set(rawNodes);
    const topNodes = rawNodes.filter((el) => {
      let p = el.parentElement;
      while (p) {
        if (nodeSet.has(p)) return false;
        p = p.parentElement;
      }
      return true;
    });

    const messages = [];
    topNodes.forEach((el, idx) => {
      const isAssistant = el.matches('div[data-testid="assistant-message"]');
      if (isAssistant) {
        const turnKey = el.getAttribute('data-turn-key') || `assistant_${idx}`;
        const isStreaming =
          el.getAttribute('data-is-streaming') === 'true' ||
          el.closest('article')?.getAttribute('data-perf-row-streaming') === 'true';
        const text = extractAssistantMessageText(el);
        if (!text && !isStreaming) return;
        messages.push({
          id: `a:${turnKey}`,
          role: 'assistant',
          text,
          streaming: isStreaming,
          turnKey,
        });
      } else {
        const userBody = el.matches('[data-testid="user-message"]')
          ? el
          : el.querySelector('[data-testid="user-message"]') || el;
        const text = formatCleanText(extractCleanNodeText(userBody)).slice(0, 6_000);
        if (!text) return;
        const turnWrapper = el.closest('[data-testid="transcript-row"]');
        const rowIdx = turnWrapper?.getAttribute('data-index') ?? String(idx);
        messages.push({
          id: `h:${rowIdx}`,
          role: 'human',
          text,
          streaming: false,
        });
      }
    });

    return {
      recent: messages.slice(-maxMessages),
      usageStats: computeConversationUsageStats(messages),
    };
  }

  function getClaudeConversationTitle() {
    const raw = (document.title || '').replace(/\s*[-–|]\s*Claude\s*$/i, '').trim();
    return raw || 'Chat de Claude';
  }

  function detectClaudeRateLimitFromDom() {
    const blockedEl = document.querySelector('[data-composer-send-blocked]');
    const rateLink = document.querySelector('[data-cds="Banner"] a[href*="from=ratelimit"]');
    const bannerEl =
      blockedEl?.closest('[data-cds="Banner"]') ||
      rateLink?.closest('[data-cds="Banner"]') ||
      blockedEl ||
      null;

    const dialogs = Array.from(
      document.querySelectorAll('[role="dialog"][data-cds="Dialog"], [role="dialog"][data-open]'),
    );
    const limitDialog =
      dialogs.find((dlg) => {
        const txt = (dlg.textContent || '').replace(/\s+/g, ' ').trim();
        return /(?:vuelven a las|se ha quedado sin mensajes|sigue chateando con claude pro|free messages?.*reset|usage limit|message limit)/i.test(
          txt,
        );
      }) || null;

    if (!bannerEl && !limitDialog) {
      return { reached: false, message: '', resetTime: null, hasDialog: false };
    }

    const extractResetTime = (text) => {
      const m = String(text || '').match(
        /(?:hasta las|vuelven a las|until|resets?(?:\s+at)?|available\s+at)\s+([0-9]{1,2}:[0-9]{2}(?:\s*(?:AM|PM|a\.?\s*m\.?|p\.?\s*m\.?))?)/i,
      );
      return m ? m[1].trim() : null;
    };

    const rawBannerText = bannerEl
      ? (bannerEl.textContent || '')
          .replace(/\(se abre en una nueva pesta[ñn]a\)/gi, '')
          .replace(/Mejorar plan/gi, '')
          .replace(/Upgrade(?: plan)?/gi, '')
          .replace(/\s+/g, ' ')
          .trim()
      : '';

    const rawDialogPara = limitDialog
      ? (limitDialog.querySelector('p')?.textContent || limitDialog.textContent || '')
          .replace(/\s+/g, ' ')
          .trim()
      : '';

    const message = (rawBannerText || rawDialogPara || 'Límite de mensajes de Claude alcanzado.').slice(
      0,
      200,
    );
    const resetTime = extractResetTime(rawBannerText) || extractResetTime(rawDialogPara);

    return {
      reached: true,
      message,
      resetTime,
      hasDialog: Boolean(limitDialog),
    };
  }

  function extractClaudeCodeBlocks(scope = 'latest') {
    const chatColumn = document.querySelector('main[data-testid="chat-column"]');
    const domConvId = chatColumn?.getAttribute('data-conv-id') || null;
    const urlConvMatch = window.location.pathname.match(/^\/chat\/([^/?#]+)/i);
    const urlConvId = urlConvMatch ? urlConvMatch[1] : null;
    const convId = domConvId || urlConvId;
    const transitioning = Boolean(domConvId && urlConvId && domConvId !== urlConvId);
    const convTitle = getClaudeConversationTitle();
    const assistantNodes = Array.from(document.querySelectorAll('div[data-testid="assistant-message"]'));
    const humanMessageCount = document.querySelectorAll('article[data-perf-row="human"]').length;
    const extractedMsgs = extractClaudeMessages(20);
    const messages = extractedMsgs.recent;
    const usageStats = extractedMsgs.usageStats;
    const lastMessageRole = messages.length > 0 ? messages[messages.length - 1].role : null;

    if (assistantNodes.length === 0) {
      const currentModelInfo = readCurrentModelFromDom();
      const rateLimit = detectClaudeRateLimitFromDom();
      return {
        ok: true,
        convId,
        domConvId,
        urlConvId,
        transitioning,
        convTitle,
        currentModel: currentModelInfo.label || null,
        currentEffort: currentModelInfo.effort || null,
        lastMessageRole,
        usageStats,
        rateLimit,
        totalMessages: 0,
        humanMessageCount,
        streaming: false,
        blocks: [],
        messages,
      };
    }

    const targetMessages =
      scope === 'all' ? assistantNodes : [assistantNodes[assistantNodes.length - 1]];

    const blocks = [];
    let anyStreaming = false;

    targetMessages.forEach((msgEl, msgIdx) => {
      const turnKey = msgEl.getAttribute('data-turn-key') || `msg_${msgIdx}`;
      const isStreaming =
        msgEl.getAttribute('data-is-streaming') === 'true' ||
        msgEl.closest('article')?.getAttribute('data-perf-row-streaming') === 'true';
      if (isStreaming) anyStreaming = true;

      const turnWrapper = msgEl.closest('[data-testid="transcript-row"]');
      const turnIndex = turnWrapper?.getAttribute('data-index') ?? String(msgIdx);
      const isLastMessage =
        turnWrapper?.getAttribute('data-last-message') === 'true' ||
        msgEl === assistantNodes[assistantNodes.length - 1];

      const proseRoots = getAssistantProseRoots(msgEl);
      const groupNodes = proseRoots.flatMap((root) =>
        Array.from(root.querySelectorAll('[data-not-prose] [role="group"]')),
      );
      const seenCodes = new Set();

      const addBlock = (groupEl, codeEl, idx) => {
        if (!codeEl || seenCodes.has(codeEl)) return;
        seenCodes.add(codeEl);

        const rawText = codeEl.textContent || '';
        const { cleaned, hadNbsp, hadZeroWidth, sanitized } = sanitizeCommandText(rawText);
        if (!cleaned.trim()) return;

        const protocol = detectProtocolMetadata(groupEl || codeEl, cleaned);
        if (!protocol.command.trim()) return;

        const language = detectBlockLanguage(groupEl || codeEl, codeEl);
        const osFamily = classifyOsFamily(language);
        const lineCount = protocol.command.split('\n').length;

        blocks.push({
          id: `${turnKey}:${idx}`,
          blockType: 'run',
          turnKey,
          turnIndex,
          isLastMessage,
          isStreaming,
          isProtocol: protocol.isProtocol,
          requiresConfirmByTag: protocol.requiresConfirmByTag,
          reason: protocol.reason,
          language,
          osFamily,
          isShell: osFamily === 'unix' || osFamily === 'windows',
          highlight: codeEl.getAttribute('data-highlight') || null,
          command: protocol.command,
          lineCount,
          sanitized,
          hadNbsp,
          hadZeroWidth,
        });
      };

      groupNodes.forEach((groupEl, idx) => {
        const codeEl = groupEl.querySelector('pre.code-block__code code') || groupEl.querySelector('pre code');
        addBlock(groupEl, codeEl, idx);
      });

      // Fallback si algún bloque <pre><code> no tuviera [data-not-prose] [role="group"]
      const fallbackCodes = proseRoots.flatMap((root) => Array.from(root.querySelectorAll('pre code')));
      fallbackCodes.forEach((codeEl, idx) => {
        addBlock(codeEl.closest('[role="group"]') || codeEl.parentElement, codeEl, groupNodes.length + idx);
      });

      // Bloques de delegación estructurada a agente ACP: [CTM:DELEGATE] ... [/CTM:DELEGATE]
      const fullProseText = extractAssistantMessageText(msgEl);
      const delegateRegex = /\[CTM:DELEGATE([^\]]*)\]([\s\S]*?)(?:\[\/CTM:DELEGATE\]|$)/gi;
      let delMatch;
      let delIdx = 0;
      while ((delMatch = delegateRegex.exec(fullProseText)) !== null) {
        const attrs = delMatch[1] || '';
        const rawInner = (delMatch[2] || '').trim();
        const hasClosing = /\[\/CTM:DELEGATE\]$/i.test(delMatch[0]);
        if (!rawInner && !isStreaming) continue;

        let reason = '';
        let promptText = rawInner;
        const lines = rawInner.split('\n');
        if (lines.length > 0 && /^motivo\s*:/i.test(lines[0].trim())) {
          reason = lines[0].trim().replace(/^motivo\s*:\s*/i, '').trim();
          promptText = lines.slice(1).join('\n').trim();
        }
        if (!promptText && !isStreaming) continue;

        blocks.push({
          id: `${turnKey}:delegate:${delIdx}`,
          blockType: 'delegate',
          turnKey,
          turnIndex,
          isLastMessage,
          isStreaming: isStreaming || !hasClosing,
          isProtocol: true,
          requiresConfirmByTag: /\b(confirm|danger)\b/i.test(attrs),
          reason: reason || 'Delegación a agente ACP local',
          language: 'acp',
          osFamily: 'other',
          isShell: false,
          highlight: null,
          command: promptText || '...',
          lineCount: (promptText || '').split('\n').length,
          sanitized: false,
          hadNbsp: false,
          hadZeroWidth: false,
        });
        delIdx += 1;
      }

      // Bloques de lectura de skills locales: [CTM:SKILL] nombre [/CTM:SKILL]
      const skillRegex = /\[CTM:SKILL([^\]]*)\]([\s\S]*?)(?:\[\/CTM:SKILL\]|$)/gi;
      let skillMatch;
      let skillIdx = 0;
      while ((skillMatch = skillRegex.exec(fullProseText)) !== null) {
        const rawInner = (skillMatch[2] || '').trim();
        const hasClosing = /\[\/CTM:SKILL\]$/i.test(skillMatch[0]);
        if (!rawInner && !isStreaming) continue;

        const skillName = rawInner
          .split('\n')
          .map((l) => l.trim())
          .filter(Boolean)[0]
          ?.replace(/^skill\s*:\s*/i, '')
          .replace(/^[-*]\s*/, '')
          .replace(/^`|`$/g, '')
          .trim() || '';
        if (!skillName && !isStreaming) continue;

        blocks.push({
          id: `${turnKey}:skill:${skillIdx}`,
          blockType: 'skill',
          turnKey,
          turnIndex,
          isLastMessage,
          isStreaming: isStreaming || !hasClosing,
          isProtocol: true,
          requiresConfirmByTag: false,
          reason: skillName ? `Cargar skill: ${skillName}` : 'Cargando skill local',
          language: 'skill',
          osFamily: 'other',
          isShell: false,
          highlight: null,
          command: skillName || '...',
          lineCount: 1,
          sanitized: false,
          hadNbsp: false,
          hadZeroWidth: false,
        });
        skillIdx += 1;
      }

      // Bloques de inspección de otras pestañas del navegador: [CTM:TAB] ... [/CTM:TAB]
      const tabRegex = /\[CTM:TAB([^\]]*)\]([\s\S]*?)(?:\[\/CTM:TAB\]|$)/gi;
      let tabMatch;
      let tabIdx = 0;
      while ((tabMatch = tabRegex.exec(fullProseText)) !== null) {
        const attrs = tabMatch[1] || '';
        const rawInner = (tabMatch[2] || '').trim();
        const hasClosing = /\[\/CTM:TAB\]$/i.test(tabMatch[0]);
        if (!rawInner && !isStreaming) continue;

        blocks.push({
          id: `${turnKey}:tab:${tabIdx}`,
          blockType: 'tab',
          turnKey,
          turnIndex,
          isLastMessage,
          isStreaming: isStreaming || !hasClosing,
          isProtocol: true,
          requiresConfirmByTag: /\b(confirm|danger)\b/i.test(attrs),
          reason: /^list\b/i.test(rawInner)
            ? 'Listar pestañas abiertas en Chrome'
            : 'Leer HTML de pestaña del navegador',
          language: 'tab',
          osFamily: 'other',
          isShell: false,
          highlight: null,
          command: rawInner || 'read',
          lineCount: (rawInner || 'read').split('\n').length,
          sanitized: false,
          hadNbsp: false,
          hadZeroWidth: false,
        });
        tabIdx += 1;
      }

      // Bloques de puntero visual rojo en otra pestaña: [CTM:POINT] ... [/CTM:POINT]
      const pointRegex = /\[CTM:POINT([^\]]*)\]([\s\S]*?)(?:\[\/CTM:POINT\]|$)/gi;
      let pointMatch;
      let pointIdx = 0;
      while ((pointMatch = pointRegex.exec(fullProseText)) !== null) {
        const rawInner = (pointMatch[2] || '').trim();
        const hasClosing = /\[\/CTM:POINT\]$/i.test(pointMatch[0]);
        if (!rawInner && !isStreaming) continue;

        const labelMatch = rawInner.match(/^\s*label\s*:\s*(.+)$/im);
        blocks.push({
          id: `${turnKey}:point:${pointIdx}`,
          blockType: 'point',
          turnKey,
          turnIndex,
          isLastMessage,
          isStreaming: isStreaming || !hasClosing,
          isProtocol: true,
          requiresConfirmByTag: false,
          reason: labelMatch?.[1]?.trim()
            ? `Señalar: ${labelMatch[1].trim()}`
            : 'Señalar punto rojo en pestaña',
          language: 'point',
          osFamily: 'other',
          isShell: false,
          highlight: null,
          command: rawInner || '...',
          lineCount: (rawInner || '').split('\n').length,
          sanitized: false,
          hadNbsp: false,
          hadZeroWidth: false,
        });
        pointIdx += 1;
      }
    });

    // En modo "all", mostramos los más recientes primero
    if (scope === 'all') {
      blocks.reverse();
    }

    const currentModelInfo = readCurrentModelFromDom();
    const rateLimit = detectClaudeRateLimitFromDom();

    return {
      ok: true,
      convId,
      domConvId,
      urlConvId,
      transitioning,
      convTitle,
      currentModel: currentModelInfo.label || null,
      currentEffort: currentModelInfo.effort || null,
      lastMessageRole,
      usageStats,
      rateLimit,
      totalMessages: assistantNodes.length,
      humanMessageCount,
      streaming: anyStreaming,
      blocks,
      messages,
    };
  }

  // =========================================================================
  // Selector de modelo y esfuerzo de Claude Web (/model)
  // =========================================================================

  let modelMenuBusy = false;

  function sleepMs(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  function findModelSelectorButton() {
    return (
      document.querySelector('button[data-testid="model-selector-dropdown"]') ||
      document.querySelector('button[data-cds="ModelSelector"]') ||
      document.querySelector('button[data-chorus-callout="model-selector"]') ||
      null
    );
  }

  function readCurrentModelFromDom() {
    const btn = findModelSelectorButton();
    if (!btn) {
      return { found: false, label: '', name: '', effort: '' };
    }
    const nameEl = btn.querySelector('span.truncate');
    const effortEl = btn.querySelector('span.text-secondary');
    const name = (nameEl?.textContent || '').replace(/\s+/g, ' ').trim();
    const effort = (effortEl?.textContent || '').replace(/\s+/g, ' ').trim();

    const aria = (btn.getAttribute('aria-label') || '')
      .replace(/^(?:Modelo|Model)\s*:\s*/i, '')
      .replace(/\s+/g, ' ')
      .trim();
    const rawText = (btn.textContent || '').replace(/\s+/g, ' ').trim();
    const label = aria || [name, effort].filter(Boolean).join(' ') || rawText;

    return {
      found: true,
      label,
      name: name || label,
      effort,
    };
  }

  function dispatchBaseUiPointerClick(el) {
    if (!el) return;
    try {
      el.scrollIntoView({ block: 'nearest' });
    } catch {
      // Ignorar
    }
    const rect =
      typeof el.getBoundingClientRect === 'function'
        ? el.getBoundingClientRect()
        : { left: 0, top: 0, width: 10, height: 10 };
    const clientX = Math.round(rect.left + rect.width / 2);
    const clientY = Math.round(rect.top + rect.height / 2);
    const ptrOpts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerType: 'mouse',
      isPrimary: true,
      button: 0,
      buttons: 1,
      clientX,
      clientY,
    };
    const mouseOpts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      button: 0,
      buttons: 1,
      clientX,
      clientY,
    };
    try {
      el.dispatchEvent(new PointerEvent('pointerover', ptrOpts));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...ptrOpts, bubbles: false }));
      el.dispatchEvent(new PointerEvent('pointermove', ptrOpts));
      el.dispatchEvent(new PointerEvent('pointerdown', ptrOpts));
    } catch {
      // Fallback MouseEvent
    }
    try {
      el.dispatchEvent(new MouseEvent('mouseover', mouseOpts));
      el.dispatchEvent(new MouseEvent('mousedown', mouseOpts));
    } catch {
      // Ignorar
    }
    try {
      el.dispatchEvent(new PointerEvent('pointerup', { ...ptrOpts, buttons: 0 }));
      el.dispatchEvent(new MouseEvent('mouseup', { ...mouseOpts, buttons: 0 }));
    } catch {
      // Ignorar
    }
    try {
      el.click();
    } catch {
      // Ignorar
    }
  }

  function dispatchBaseUiHover(el) {
    if (!el) return;
    const rect =
      typeof el.getBoundingClientRect === 'function'
        ? el.getBoundingClientRect()
        : { left: 0, top: 0, width: 10, height: 10 };
    const clientX = Math.round(rect.left + rect.width / 2);
    const clientY = Math.round(rect.top + rect.height / 2);
    const ptrOpts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      pointerType: 'mouse',
      isPrimary: true,
      clientX,
      clientY,
    };
    const mouseOpts = {
      bubbles: true,
      cancelable: true,
      composed: true,
      clientX,
      clientY,
    };
    try {
      el.dispatchEvent(new PointerEvent('pointerover', ptrOpts));
      el.dispatchEvent(new PointerEvent('pointerenter', { ...ptrOpts, bubbles: false }));
      el.dispatchEvent(new MouseEvent('mouseover', mouseOpts));
      el.dispatchEvent(new MouseEvent('mouseenter', { ...mouseOpts, bubbles: false }));
      el.dispatchEvent(new PointerEvent('pointermove', ptrOpts));
      el.dispatchEvent(new MouseEvent('mousemove', mouseOpts));
    } catch {
      // Ignorar
    }
  }

  function getOpenMenuScrollers() {
    return Array.from(document.querySelectorAll('[data-cds-sheet-scroll], .cds-menu-scroller')).filter(
      (el) => el && el.isConnected,
    );
  }

  async function waitForCondition(predicate, timeoutMs = 1200, stepMs = 45) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const val = predicate();
      if (val) return val;
      await sleepMs(stepMs);
    }
    return predicate();
  }

  async function openModelMainMenu(btn) {
    const existing = getOpenMenuScrollers().find((el) =>
      el.querySelector('[role="menuitemradio"][data-model-id], [role="menuitem"][aria-haspopup="menu"]'),
    );
    if (existing && btn.getAttribute('aria-expanded') === 'true') {
      return existing;
    }

    dispatchBaseUiPointerClick(btn);
    return await waitForCondition(() => {
      const scrollers = getOpenMenuScrollers();
      return (
        scrollers.find((el) =>
          el.querySelector('[role="menuitemradio"][data-model-id], [role="menuitem"][aria-haspopup="menu"]'),
        ) || null
      );
    }, 1500);
  }

  async function closeModelMenus(btn) {
    for (let i = 0; i < 3; i += 1) {
      if (btn && btn.getAttribute('aria-expanded') !== 'true' && getOpenMenuScrollers().length === 0) {
        return;
      }
      const target = document.activeElement || document.body || document;
      try {
        target.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            code: 'Escape',
            keyCode: 27,
            bubbles: true,
            cancelable: true,
          }),
        );
        target.dispatchEvent(
          new KeyboardEvent('keyup', {
            key: 'Escape',
            code: 'Escape',
            keyCode: 27,
            bubbles: true,
            cancelable: true,
          }),
        );
      } catch {
        // Ignorar
      }
      await sleepMs(75);
    }
    if (btn && btn.getAttribute('aria-expanded') === 'true') {
      dispatchBaseUiPointerClick(btn);
      await sleepMs(80);
    }
  }

  function findSubmenuTriggerInMenu(mainMenu, pattern) {
    if (!mainMenu) return null;
    const triggers = Array.from(
      mainMenu.querySelectorAll('[role="menuitem"][aria-haspopup="menu"]'),
    );
    return (
      triggers.find((el) => {
        const firstSpan = (el.firstElementChild?.textContent || '').replace(/\s+/g, ' ').trim();
        const fullText = (el.textContent || '').replace(/\s+/g, ' ').trim();
        return pattern.test(firstSpan) || pattern.test(fullText);
      }) || null
    );
  }

  async function openSubmenuFromTrigger(mainMenu, triggerEl, contentSelector) {
    if (!triggerEl) return null;
    const beforeSet = new Set(getOpenMenuScrollers());

    const findSub = () => {
      const scrollers = getOpenMenuScrollers();
      return (
        scrollers.find(
          (el) => el !== mainMenu && !beforeSet.has(el) && el.querySelector(contentSelector),
        ) ||
        scrollers.find((el) => el !== mainMenu && el.querySelector(contentSelector)) ||
        null
      );
    };

    // 1) Hover (Base UI submenu delay suele ser ~100ms)
    dispatchBaseUiHover(triggerEl);
    let subMenu = await waitForCondition(findSub, 350);

    // 2) Click directo en el trigger del submenú
    if (!subMenu) {
      dispatchBaseUiPointerClick(triggerEl);
      subMenu = await waitForCondition(findSub, 550);
    }

    // 3) Fallback por teclado (Base UI abre submenús con focus + ArrowRight/Enter)
    if (!subMenu) {
      try {
        triggerEl.focus();
        triggerEl.dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'ArrowRight',
            code: 'ArrowRight',
            keyCode: 39,
            bubbles: true,
            cancelable: true,
          }),
        );
      } catch {
        // Ignorar
      }
      subMenu = await waitForCondition(findSub, 550);
    }

    return subMenu;
  }

  function extractModelsFromMenu(menuEl, inSubmenu) {
    if (!menuEl) return { models: [], lockedCount: 0 };
    const radioEls = Array.from(menuEl.querySelectorAll('[role="menuitemradio"][data-model-id]'));
    const models = radioEls.map((el) => {
      const id = (el.getAttribute('data-model-id') || '').trim();
      const nameEl =
        el.querySelector('.cds-menu-label-wraps span.truncate') ||
        el.querySelector('span.truncate');
      const descEl = el.querySelector('span.text-footnote.text-secondary');
      const name = (nameEl?.textContent || id).replace(/\s+/g, ' ').trim();
      const description = (descEl?.textContent || '').replace(/\s+/g, ' ').trim();
      const selected = el.getAttribute('aria-checked') === 'true';
      return {
        id,
        name,
        description,
        selected,
        inSubmenu: Boolean(inSubmenu),
      };
    });

    const lockedCount = menuEl.querySelectorAll(
      '[role="menuitem"][data-model-id][data-cds-needs-page]',
    ).length;

    return { models, lockedCount };
  }

  function extractEffortsFromMenu(menuEl) {
    if (!menuEl) return [];
    const radioEls = Array.from(menuEl.querySelectorAll('[role="menuitemradio"][data-effort-id]'));
    return radioEls.map((el) => {
      const id = (el.getAttribute('data-effort-id') || '').trim();
      const nameEl =
        el.querySelector('.cds-menu-label-wraps span.truncate') ||
        el.querySelector('span.truncate');
      const badgeEl = el.querySelector('[data-cds="Badge"]');
      const name = (nameEl?.textContent || id).replace(/\s+/g, ' ').trim();
      const badge = (badgeEl?.textContent || '').replace(/\s+/g, ' ').trim();
      const selected = el.getAttribute('aria-checked') === 'true';
      return { id, name, badge, selected };
    });
  }

  function normalizeLookup(val) {
    return String(val || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9.]+/g, ' ')
      .trim();
  }

  async function listClaudeModelsAndEfforts(scope = 'all') {
    if (modelMenuBusy) {
      return { ok: false, error: 'Ya hay una operación de modelo en curso.' };
    }
    const btn = findModelSelectorButton();
    if (!btn) {
      return { ok: false, error: 'No se encontró el selector de modelo en claude.ai.' };
    }

    const wantModels = scope !== 'efforts';
    const wantEfforts = scope !== 'models';

    modelMenuBusy = true;
    try {
      const beforeInfo = readCurrentModelFromDom();
      const mainMenu = await openModelMainMenu(btn);
      if (!mainMenu) {
        return {
          ok: false,
          currentModel: beforeInfo.label || null,
          currentEffort: beforeInfo.effort || null,
          error: 'No se abrió el menú de modelos al pulsar el selector.',
        };
      }

      const mainParsed = extractModelsFromMenu(mainMenu, false);
      const modelsById = new Map();
      if (wantModels) {
        for (const m of mainParsed.models) {
          if (m.id) modelsById.set(m.id, m);
        }
      }
      let lockedCount = wantModels ? mainParsed.lockedCount : 0;
      let efforts = [];

      // 1) Leer submenú "Esfuerzo" / "Effort" si se solicitó
      if (wantEfforts) {
        const effortTrigger = findSubmenuTriggerInMenu(mainMenu, /(esfuerzo|effort)/i);
        if (effortTrigger) {
          const effortMenu = await openSubmenuFromTrigger(
            mainMenu,
            effortTrigger,
            '[role="menuitemradio"][data-effort-id]',
          );
          if (effortMenu) {
            efforts = extractEffortsFromMenu(effortMenu);
          } else {
            const directEfforts = extractEffortsFromMenu(document);
            if (directEfforts.length > 0) efforts = directEfforts;
          }
        }
      }

      // 2) Leer submenú "Más modelos" / "More models" si se solicitó
      if (wantModels) {
        const moreTrigger = findSubmenuTriggerInMenu(mainMenu, /(m[aá]s\s+modelos|more\s+models)/i);
        if (moreTrigger) {
          const moreMenu = await openSubmenuFromTrigger(
            mainMenu,
            moreTrigger,
            '[data-model-id]',
          );
          if (moreMenu) {
            const moreParsed = extractModelsFromMenu(moreMenu, true);
            lockedCount += moreParsed.lockedCount;
            for (const m of moreParsed.models) {
              if (m.id && !modelsById.has(m.id)) {
                modelsById.set(m.id, m);
              }
            }
          }
        }
      }

      await closeModelMenus(btn);
      const afterInfo = readCurrentModelFromDom();
      const selectedEffortObj = efforts.find((e) => e.selected);

      return {
        ok: true,
        scope,
        currentModel: afterInfo.label || beforeInfo.label || null,
        currentModelName: afterInfo.name || beforeInfo.name || null,
        currentEffort: selectedEffortObj?.name || afterInfo.effort || beforeInfo.effort || null,
        models: Array.from(modelsById.values()),
        efforts,
        lockedCount,
      };
    } catch (err) {
      try {
        await closeModelMenus(btn);
      } catch {
        // Ignorar
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      modelMenuBusy = false;
    }
  }

  function findMatchingModelElement(menuEl, { modelId, modelName }) {
    if (!menuEl) return null;
    const radios = Array.from(menuEl.querySelectorAll('[role="menuitemradio"][data-model-id]'));
    if (modelId) {
      const targetId = String(modelId).trim().toLowerCase();
      const exactId = radios.find(
        (el) => (el.getAttribute('data-model-id') || '').trim().toLowerCase() === targetId,
      );
      if (exactId) return exactId;
    }
    const query = normalizeLookup(modelName || modelId);
    if (!query) return null;

    // 1) Coincidencia exacta por nombre o id normalizado
    let match = radios.find((el) => {
      const idNorm = normalizeLookup(el.getAttribute('data-model-id'));
      const nameEl =
        el.querySelector('.cds-menu-label-wraps span.truncate') ||
        el.querySelector('span.truncate');
      const nameNorm = normalizeLookup(nameEl?.textContent || '');
      return nameNorm === query || idNorm === query;
    });
    if (match) return match;

    // 2) Coincidencia parcial por nombre o id
    match = radios.find((el) => {
      const idNorm = normalizeLookup(el.getAttribute('data-model-id'));
      const nameEl =
        el.querySelector('.cds-menu-label-wraps span.truncate') ||
        el.querySelector('span.truncate');
      const nameNorm = normalizeLookup(nameEl?.textContent || '');
      return nameNorm.includes(query) || idNorm.includes(query);
    });
    return match || null;
  }

  function findMatchingEffortElement(menuEl, effortQuery) {
    if (!menuEl) return null;
    const radios = Array.from(menuEl.querySelectorAll('[role="menuitemradio"][data-effort-id]'));
    const q = normalizeLookup(effortQuery);
    if (!q) return null;

    const aliases = {
      bajo: 'low',
      low: 'low',
      medio: 'medium',
      medium: 'medium',
      normal: 'medium',
      alto: 'high',
      high: 'high',
      extra: 'xhigh',
      xhigh: 'xhigh',
      max: 'max',
      maximo: 'max',
    };
    const canonicalId = aliases[q] || q;

    return (
      radios.find((el) => (el.getAttribute('data-effort-id') || '').toLowerCase() === canonicalId) ||
      radios.find((el) => {
        const nameEl =
          el.querySelector('.cds-menu-label-wraps span.truncate') ||
          el.querySelector('span.truncate');
        return normalizeLookup(nameEl?.textContent || '').includes(q);
      }) ||
      null
    );
  }

  async function selectClaudeModelOrEffort({ modelId = '', modelName = '', effort = '' } = {}) {
    if (modelMenuBusy) {
      return { ok: false, error: 'Ya hay una operación de modelo en curso.' };
    }
    const btn = findModelSelectorButton();
    if (!btn) {
      return { ok: false, error: 'No se encontró el selector de modelo en claude.ai.' };
    }

    modelMenuBusy = true;
    try {
      let selectedName = '';
      let selectedEffort = '';

      if (modelId || modelName) {
        const mainMenu = await openModelMainMenu(btn);
        if (!mainMenu) {
          return { ok: false, error: 'No se pudo abrir el menú de modelos en claude.ai.' };
        }

        let targetEl = findMatchingModelElement(mainMenu, { modelId, modelName });
        if (!targetEl) {
          const moreTrigger = findSubmenuTriggerInMenu(
            mainMenu,
            /(m[aá]s\s+modelos|more\s+models)/i,
          );
          if (moreTrigger) {
            const moreMenu = await openSubmenuFromTrigger(mainMenu, moreTrigger, '[data-model-id]');
            if (moreMenu) {
              targetEl = findMatchingModelElement(moreMenu, { modelId, modelName });
              if (!targetEl) {
                // Comprobar si existe pero bloqueado por plan
                const q = normalizeLookup(modelName || modelId);
                const lockedEl = Array.from(
                  moreMenu.querySelectorAll('[role="menuitem"][data-model-id][data-cds-needs-page]'),
                ).find((el) => {
                  const idN = normalizeLookup(el.getAttribute('data-model-id'));
                  const nameN = normalizeLookup(el.querySelector('span.truncate')?.textContent || '');
                  return idN === q || nameN === q || nameN.includes(q);
                });
                if (lockedEl) {
                  const lockedName =
                    lockedEl.querySelector('span.truncate')?.textContent?.trim() || modelName || modelId;
                  await closeModelMenus(btn);
                  return {
                    ok: false,
                    error: `El modelo "${lockedName}" requiere mejorar tu plan de Claude.`,
                  };
                }
              }
            }
          }
        }

        if (!targetEl) {
          await closeModelMenus(btn);
          return {
            ok: false,
            error: `No se encontró un modelo disponible que coincida con "${modelName || modelId}".`,
          };
        }

        selectedName =
          targetEl.querySelector('.cds-menu-label-wraps span.truncate, span.truncate')?.textContent?.trim() ||
          targetEl.getAttribute('data-model-id') ||
          '';
        dispatchBaseUiPointerClick(targetEl);
        await sleepMs(220);
        await closeModelMenus(btn);
      }

      if (effort) {
        const mainMenu = await openModelMainMenu(btn);
        if (!mainMenu) {
          return { ok: false, error: 'No se pudo abrir el menú para cambiar el esfuerzo.' };
        }
        const effortTrigger = findSubmenuTriggerInMenu(mainMenu, /(esfuerzo|effort)/i);
        if (!effortTrigger) {
          await closeModelMenus(btn);
          return {
            ok: false,
            error: 'El modelo actual no expone selector de esfuerzo en claude.ai.',
          };
        }
        const effortMenu =
          (await openSubmenuFromTrigger(
            mainMenu,
            effortTrigger,
            '[role="menuitemradio"][data-effort-id]',
          )) || document;
        const effortEl = findMatchingEffortElement(effortMenu, effort);
        if (!effortEl) {
          await closeModelMenus(btn);
          return {
            ok: false,
            error: `No se encontró el nivel de esfuerzo "${effort}" (disponibles: Bajo, Medio, Alto, Extra, Máx).`,
          };
        }
        selectedEffort =
          effortEl.querySelector('.cds-menu-label-wraps span.truncate, span.truncate')?.textContent?.trim() ||
          effortEl.getAttribute('data-effort-id') ||
          '';
        dispatchBaseUiPointerClick(effortEl);
        await sleepMs(220);
        await closeModelMenus(btn);
      }

      const afterInfo = readCurrentModelFromDom();
      pushSnapshotToBackground(true);
      return {
        ok: true,
        currentModel: afterInfo.label || null,
        currentModelName: afterInfo.name || null,
        currentEffort: afterInfo.effort || selectedEffort || null,
        selectedName: selectedName || afterInfo.name || '',
        selectedEffort: selectedEffort || afterInfo.effort || '',
      };
    } catch (err) {
      try {
        await closeModelMenus(btn);
      } catch {
        // Ignorar
      }
      return {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      modelMenuBusy = false;
    }
  }

  const DOCK_HOST_ID = 'ctm-claude-dock-host';
  const USAGE_BAR_HOST_ID = 'ctm-usage-bar-host';
  let currentDockPayload = null;
  let lastUsageBarRenderKey = '';
  let latestUsageCalibration = null;
  let lastExtractedUsageData = null;

  function formatCompactTokWeb(n) {
    if (!Number.isFinite(n) || n <= 0) return '0';
    if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
    if (n >= 10_000) return `${(n / 1_000).toFixed(1)}k`;
    if (n >= 1_000) return `${(n / 1_000).toFixed(2)}k`;
    return String(Math.round(n));
  }

  function renderNativeUsageBar(data) {
    const anchor = findComposerAnchor();
    if (!anchor || !anchor.before || !anchor.parent) return;

    const stats = data?.usageStats || {
      totalMessages: 0,
      humanTurns: 0,
      assistantTurns: 0,
      totalChars: 0,
      totalWords: 0,
      contextTokens: 0,
      cumulativeTokens: 0,
      avgDivisor: 3.5,
    };

    const rawModel = data?.currentModel || 'Claude';
    const rawEffort = data?.currentEffort || '';
    const effText = `${rawEffort} ${rawModel}`.toLowerCase();
    let effortLabel = rawEffort || 'Medio';
    let effortMult = 1.0;
    if (/\b(m[aá]x|m[aá]ximo)\b/.test(effText)) {
      effortLabel = 'Máx';
      effortMult = 4.0;
    } else if (/\b(extra|xhigh)\b/.test(effText)) {
      effortLabel = 'Extra';
      effortMult = 2.2;
    } else if (/\b(alto|high)\b/.test(effText)) {
      effortLabel = 'Alto';
      effortMult = 1.5;
    } else if (/\b(bajo|low)\b/.test(effText)) {
      effortLabel = 'Bajo';
      effortMult = 0.8;
    }

    const modelLower = rawModel.toLowerCase();
    const modelWeight = /haiku/.test(modelLower)
      ? 0.3
      : /opus|fable/.test(modelLower)
        ? 3.0
        : 1.0;

    lastExtractedUsageData = data;
    const contextLimit = 200_000;
    const contextPct = Math.min(100, (stats.contextTokens / contextLimit) * 100);
    const weightedTokens = Math.round(stats.cumulativeTokens * modelWeight * effortMult);
    const cal = latestUsageCalibration && typeof latestUsageCalibration === 'object' ? latestUsageCalibration : null;
    const quotaLimit =
      cal && typeof cal.estimatedWeightedLimit === 'number' && cal.estimatedWeightedLimit > 0
        ? cal.estimatedWeightedLimit
        : 120_000;
    const quotaPct = Math.min(100, (weightedTokens / quotaLimit) * 100);
    const calSamples = cal && typeof cal.sampleCount === 'number' ? cal.sampleCount : 0;
    const calClean = Boolean(cal && cal.currentConvCleanEligible);
    const calConfidence = cal && typeof cal.confidence === 'number' ? cal.confidence : 0;
    const rateLimit = data?.rateLimit && data.rateLimit.reached ? data.rateLimit : null;
    const isLight = detectClaudeTheme() === 'light';

    const renderKey = `${isLight ? 'L' : 'D'}|${stats.contextTokens}|${stats.cumulativeTokens}|${stats.totalMessages}|${rawModel}|${effortLabel}|${rateLimit ? rateLimit.resetTime || '1' : '0'}|${quotaLimit}|${calSamples}|${calClean ? 1 : 0}`;
    let host = document.getElementById(USAGE_BAR_HOST_ID);
    const alreadyMountedRight =
      host && host.parentElement === anchor.parent && anchor.before.nextSibling === host;
    if (alreadyMountedRight && renderKey === lastUsageBarRenderKey) {
      return;
    }
    lastUsageBarRenderKey = renderKey;

    if (!host) {
      host = document.createElement('div');
      host.id = USAGE_BAR_HOST_ID;
      host.style.cssText =
        'display:block;width:100%;max-width:var(--transcript-width,48rem);margin:4px auto 0 auto;padding:0 12px;box-sizing:border-box;position:relative;z-index:10;';
    }

    if (host.parentElement !== anchor.parent || anchor.before.nextSibling !== host) {
      anchor.parent.insertBefore(host, anchor.before.nextSibling);
    }

    const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    const barColor =
      rateLimit || quotaPct >= 82 || contextPct >= 65
        ? '#ef4444'
        : quotaPct >= 55 || contextPct >= 30 || effortMult >= 4
          ? '#eab308'
          : isLight
            ? '#0f766e'
            : '#34d399';
    const trackBg = isLight ? 'rgba(31, 30, 27, 0.1)' : 'rgba(255, 255, 255, 0.1)';
    const textMuted = isLight ? '#6b675e' : '#9c988e';
    const textStrong = isLight ? '#2c2a26' : '#dedbd2';
    const warnColor = isLight ? '#b45309' : '#facc15';
    const errColor = isLight ? '#b91c1c' : '#f87171';
    const pillBg = rateLimit
      ? isLight
        ? 'rgba(239, 68, 68, 0.12)'
        : 'rgba(239, 68, 68, 0.2)'
      : isLight
        ? 'rgba(31, 30, 27, 0.05)'
        : 'rgba(255, 255, 255, 0.06)';

    const tooltip = [
      rateLimit ? `⚠ CUOTA ALCANZADA: ${rateLimit.message}` : null,
      `Cuota estimada (${calSamples > 0 ? `calibrada con ${calSamples} sesión(es) limpia(s) · conf. ${calConfidence}%` : 'base sin muestras reales aún'}): ~${formatCompactTokWeb(weightedTokens)} / ~${formatCompactTokWeb(quotaLimit)} equiv. (${quotaPct.toFixed(1)}%)`,
      calClean
        ? '● Sesión nueva iniciada desde la terminal: si alcanza el límite, refinará el estimador automáticamente.'
        : null,
      `Estimado local sobre texto visible (${stats.humanTurns} tú / ${stats.assistantTurns} Claude)`,
      `Palabras: ${stats.totalWords.toLocaleString('es-ES')} · Caracteres: ${stats.totalChars.toLocaleString('es-ES')} (÷${stats.avgDivisor})`,
      `Contexto: ~${stats.contextTokens.toLocaleString('es-ES')} / 200,000 tokens (${contextPct.toFixed(1)}%)`,
      `Acumulado (re-lectura por turno): ~${stats.cumulativeTokens.toLocaleString('es-ES')} tokens · Peso equiv. (${rawModel}): ~${weightedTokens.toLocaleString('es-ES')}`,
    ]
      .filter(Boolean)
      .join('\n');

    shadow.innerHTML = `
      <style>
        :host {
          all: initial;
          display: block;
          font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
        }
        * { box-sizing: border-box; }
        .ctm-u-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
          font-size: 11px;
          line-height: 1.4;
          color: ${textMuted};
          user-select: none;
          padding: 2px 2px 4px 2px;
        }
        .ctm-u-left, .ctm-u-right {
          display: flex;
          align-items: center;
          gap: 8px;
          min-width: 0;
          flex-wrap: wrap;
        }
        .ctm-u-track {
          width: 72px;
          height: 4px;
          border-radius: 999px;
          background: ${trackBg};
          overflow: hidden;
          flex-shrink: 0;
        }
        .ctm-u-fill {
          height: 100%;
          width: ${rateLimit ? 100 : Math.max(stats.totalMessages > 0 ? 2 : 0, Math.min(100, Number(quotaPct.toFixed(1))))}%;
          background: ${barColor};
          border-radius: 999px;
          transition: width 0.25s ease, background-color 0.25s ease;
        }
        .ctm-u-strong {
          color: ${textStrong};
          font-weight: 500;
          font-variant-numeric: tabular-nums;
        }
        .ctm-u-pill {
          padding: 1px 6px;
          border-radius: 999px;
          background: ${pillBg};
          color: ${rateLimit ? errColor : effortMult >= 2.2 ? warnColor : textMuted};
          font-weight: ${rateLimit || effortMult >= 2.2 ? '600' : '500'};
          font-variant-numeric: tabular-nums;
        }
      </style>
      <div class="ctm-u-row" title="${tooltip.replace(/"/g, '&quot;')}">
        <div class="ctm-u-left">
          <div class="ctm-u-track"><div class="ctm-u-fill"></div></div>
          <span>Cuota <span class="ctm-u-strong">${quotaPct.toFixed(0)}%</span>${calSamples > 0 ? ` (cal.${calSamples}×)` : ' (est)'}</span>
          <span>·</span>
          <span>Ctx <span class="ctm-u-strong">~${formatCompactTokWeb(stats.contextTokens)}</span>/200k</span>
        </div>
        <div class="ctm-u-right">
          ${calClean && !rateLimit ? `<span class="ctm-u-pill" style="color:${isLight ? '#0f766e' : '#34d399'}">● cal</span>` : ''}
          <span>Acum <span class="ctm-u-strong">~${formatCompactTokWeb(stats.cumulativeTokens)}</span></span>
          <span>·</span>
          ${
            rateLimit
              ? `<span class="ctm-u-pill">⚠ Cuota agotada${rateLimit.resetTime ? ` · vuelve ${rateLimit.resetTime}` : ''}</span>`
              : `<span class="ctm-u-pill">${effortMult >= 4 ? '⚠ ' : ''}${effortLabel} ${effortMult}×</span>`
          }
        </div>
      </div>
    `;
  }

  function detectClaudeTheme() {
    const root = document.querySelector('.cds-root[data-mode]') || document.querySelector('[data-mode]');
    const mode = root?.getAttribute('data-mode');
    return mode === 'light' ? 'light' : 'dark';
  }

  function findComposerAnchor() {
    const form = document.querySelector('#dock form[data-composer-card-holder="true"]') ||
      document.querySelector('form[data-composer-card-holder="true"]');
    if (form && form.parentElement) {
      return { parent: form.parentElement, before: form };
    }

    const composer = document.querySelector('fieldset[data-cds="ChatComposer"]');
    if (composer && composer.parentElement) {
      return { parent: composer.parentElement, before: composer };
    }

    const editor = findClaudeEditor();
    const fallbackForm = editor?.closest('form');
    if (fallbackForm && fallbackForm.parentElement) {
      return { parent: fallbackForm.parentElement, before: fallbackForm };
    }

    return null;
  }

  function removeDockBanner() {
    currentDockPayload = null;
    const existing = document.getElementById(DOCK_HOST_ID);
    if (existing) existing.remove();
  }

  function renderDockBanner(payload) {
    currentDockPayload = payload;
    const anchor = findComposerAnchor();
    if (!anchor) return false;

    let host = document.getElementById(DOCK_HOST_ID);
    if (!host) {
      host = document.createElement('div');
      host.id = DOCK_HOST_ID;
      host.style.display = 'block';
      host.style.width = '100%';
      host.style.maxWidth = 'var(--transcript-width, 48rem)';
      host.style.margin = '0 auto 8px auto';
      host.style.padding = '0 4px';
      host.style.boxSizing = 'border-box';
      host.style.position = 'relative';
      host.style.zIndex = '20';
    }

    if (host.parentElement !== anchor.parent || host.nextElementSibling !== anchor.before) {
      anchor.parent.insertBefore(host, anchor.before);
    }

    const shadow = host.shadowRoot || host.attachShadow({ mode: 'open' });
    const isLight = detectClaudeTheme() === 'light';
    const kind = payload.kind === 'limit' ? 'limit' : 'confirm';

    const styles = `
      :host {
        all: initial;
        display: block;
        font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      }
      * { box-sizing: border-box; }
      .ctm-banner {
        border-radius: 16px;
        border: 1px solid ${isLight ? 'rgba(180, 120, 20, 0.35)' : 'rgba(227, 179, 65, 0.32)'};
        background: ${isLight ? '#fdfaf3' : '#262522'};
        color: ${isLight ? '#1f1e1b' : '#ecebe6'};
        padding: 10px 12px;
        box-shadow: ${isLight ? '0 4px 16px rgba(0, 0, 0, 0.06)' : '0 6px 20px rgba(0, 0, 0, 0.35)'};
        display: flex;
        flex-direction: column;
        gap: 8px;
        animation: ctm-fade-in 0.14s ease-out;
      }
      @keyframes ctm-fade-in {
        from { opacity: 0; transform: translateY(4px); }
        to { opacity: 1; transform: translateY(0); }
      }
      .ctm-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .ctm-title-row {
        display: flex;
        align-items: center;
        gap: 7px;
        min-width: 0;
        flex-wrap: wrap;
      }
      .ctm-dot {
        width: 8px;
        height: 8px;
        border-radius: 50%;
        background: #d99b26;
        flex-shrink: 0;
      }
      .ctm-title {
        font-size: 12.5px;
        font-weight: 600;
        color: ${isLight ? '#1f1e1b' : '#f3f2ed'};
      }
      .ctm-pill {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 11px;
        padding: 1px 7px;
        border-radius: 999px;
        background: ${isLight ? 'rgba(217, 155, 38, 0.14)' : 'rgba(217, 155, 38, 0.16)'};
        border: 1px solid ${isLight ? 'rgba(180, 120, 20, 0.3)' : 'rgba(227, 179, 65, 0.35)'};
        color: ${isLight ? '#8a5a00' : '#f2cc60'};
      }
      .ctm-step {
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 11px;
        color: ${isLight ? '#6b6860' : '#a6a39a'};
      }
      .ctm-reason {
        margin: 0;
        font-size: 12px;
        color: ${isLight ? '#57534a' : '#c2bfb6'};
        line-height: 1.35;
      }
      .ctm-cmd {
        margin: 0;
        padding: 7px 9px;
        border-radius: 10px;
        background: ${isLight ? '#f4f1ea' : '#1a1917'};
        border: 1px solid ${isLight ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.08)'};
        font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
        font-size: 11.5px;
        line-height: 1.4;
        color: ${isLight ? '#1e1d1a' : '#e8e6df'};
        white-space: pre-wrap;
        word-break: break-word;
        overflow-wrap: anywhere;
        max-height: 82px;
        overflow-y: auto;
        scrollbar-width: none;
      }
      .ctm-cmd::-webkit-scrollbar { display: none; }
      .ctm-cmd::before {
        content: "$ ";
        color: #d97757;
        font-weight: 700;
      }
      .ctm-actions {
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 8px;
        flex-wrap: wrap;
      }
      .ctm-actions-group {
        display: flex;
        align-items: center;
        gap: 6px;
        flex-wrap: wrap;
      }
      button {
        font-family: inherit;
        font-size: 12px;
        font-weight: 600;
        border-radius: 9px;
        padding: 5px 11px;
        cursor: pointer;
        border: 1px solid transparent;
        transition: background 0.12s ease, border-color 0.12s ease, opacity 0.12s ease;
      }
      button:disabled { opacity: 0.5; cursor: not-allowed; }
      .btn-primary {
        background: #d97757;
        color: #ffffff;
      }
      .btn-primary:hover { background: #c96848; }
      .btn-danger {
        background: ${isLight ? 'rgba(220, 53, 69, 0.1)' : 'rgba(248, 81, 73, 0.15)'};
        color: ${isLight ? '#b42318' : '#ff938a'};
        border-color: ${isLight ? 'rgba(220, 53, 69, 0.3)' : 'rgba(248, 81, 73, 0.35)'};
      }
      .btn-danger:hover {
        background: ${isLight ? 'rgba(220, 53, 69, 0.18)' : 'rgba(248, 81, 73, 0.25)'};
      }
      .btn-subtle {
        background: transparent;
        color: ${isLight ? '#57534a' : '#c2bfb6'};
        border-color: ${isLight ? 'rgba(0,0,0,0.14)' : 'rgba(255,255,255,0.14)'};
      }
      .btn-subtle:hover {
        background: ${isLight ? 'rgba(0,0,0,0.05)' : 'rgba(255,255,255,0.07)'};
        color: ${isLight ? '#1f1e1b' : '#f3f2ed'};
      }
    `;

    shadow.innerHTML = '';
    const styleEl = document.createElement('style');
    styleEl.textContent = styles;
    shadow.appendChild(styleEl);

    const card = document.createElement('div');
    card.className = 'ctm-banner';

    const head = document.createElement('div');
    head.className = 'ctm-head';

    const titleRow = document.createElement('div');
    titleRow.className = 'ctm-title-row';

    const dot = document.createElement('span');
    dot.className = 'ctm-dot';
    titleRow.appendChild(dot);

    const title = document.createElement('span');
    title.className = 'ctm-title';
    title.textContent =
      kind === 'limit'
        ? 'ClaudToMachine · Límite de cadena alcanzado'
        : 'ClaudToMachine · Aprobar comando';
    titleRow.appendChild(title);

    if (payload.confirmReason) {
      const pill = document.createElement('span');
      pill.className = 'ctm-pill';
      pill.textContent = payload.confirmReason;
      titleRow.appendChild(pill);
    }

    head.appendChild(titleRow);

    if (payload.stepLabel) {
      const step = document.createElement('span');
      step.className = 'ctm-step';
      step.textContent = payload.stepLabel;
      head.appendChild(step);
    }

    card.appendChild(head);

    if (payload.reason) {
      const reasonEl = document.createElement('p');
      reasonEl.className = 'ctm-reason';
      reasonEl.textContent = payload.reason;
      card.appendChild(reasonEl);
    }

    if (payload.command) {
      const cmdEl = document.createElement('pre');
      cmdEl.className = 'ctm-cmd';
      cmdEl.textContent = payload.command;
      card.appendChild(cmdEl);
    }

    const actions = document.createElement('div');
    actions.className = 'ctm-actions';

    const leftGroup = document.createElement('div');
    leftGroup.className = 'ctm-actions-group';

    const rightGroup = document.createElement('div');
    rightGroup.className = 'ctm-actions-group';

    const emitAction = (action) => {
      try {
        if (!chrome?.runtime?.id) return;
        chrome.runtime.sendMessage(
          {
            type: 'CTM_DOCK_ACTION',
            action,
            itemId: payload.itemId || null,
          },
          () => {
            void chrome.runtime.lastError;
          },
        );
      } catch {
        // Contexto de extensión invalidado
      }
    };

    if (kind === 'confirm') {
      const approveBtn = document.createElement('button');
      approveBtn.type = 'button';
      approveBtn.className = 'btn-primary';
      approveBtn.textContent = '✓ Aprobar y ejecutar';
      approveBtn.addEventListener('click', () => emitAction('approve'));

      const rejectBtn = document.createElement('button');
      rejectBtn.type = 'button';
      rejectBtn.className = 'btn-danger';
      rejectBtn.textContent = '✕ Rechazar';
      rejectBtn.addEventListener('click', () => emitAction('reject'));

      leftGroup.appendChild(approveBtn);
      leftGroup.appendChild(rejectBtn);
    } else {
      const resumeBtn = document.createElement('button');
      resumeBtn.type = 'button';
      resumeBtn.className = 'btn-primary';
      resumeBtn.textContent = payload.resumeLabel || 'Continuar cadena';
      resumeBtn.addEventListener('click', () => emitAction('resume'));
      leftGroup.appendChild(resumeBtn);
    }

    const pauseBtn = document.createElement('button');
    pauseBtn.type = 'button';
    pauseBtn.className = 'btn-subtle';
    pauseBtn.textContent = 'Pausar';
    pauseBtn.addEventListener('click', () => emitAction('pause'));

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'btn-subtle';
    resetBtn.textContent = 'Reset pasos';
    resetBtn.addEventListener('click', () => emitAction('reset'));

    rightGroup.appendChild(pauseBtn);
    rightGroup.appendChild(resetBtn);

    actions.appendChild(leftGroup);
    actions.appendChild(rightGroup);
    card.appendChild(actions);

    shadow.appendChild(card);
    return true;
  }

  function handleMessage(message, _sender, sendResponse) {
    if (!message || typeof message.type !== 'string') {
      return;
    }

    if (message.type === 'CLAUDE_GET_ACCOUNT_INFO') {
      const btn =
        document.querySelector('[data-testid="user-menu-button"]') ||
        document.querySelector('button[aria-label*="menu" i][data-testid*="user" i]');
      const rawText = (btn?.innerText || btn?.textContent || '')
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean);
      // En Claude suele aparecer ["T", "Tsurematsu", "Plan Free"] o ["Tsurematsu", "Free"]
      const filtered = rawText.filter((s) => s.length > 1);
      const name = filtered[0] || rawText[0] || '';
      const plan =
        filtered.find((s, i) => i > 0 && /\b(free|pro|max|ultra|team|enterprise|gratuito|plan)\b/i.test(s)) ||
        filtered[1] ||
        '';
      sendResponse({
        ok: true,
        name: name.slice(0, 60),
        plan: plan.slice(0, 40),
      });
      return;
    }

    if (message.type === 'CLAUDE_PING') {
      const editor = findClaudeEditor();
      const sendBtn = findSendButton();
      const text = editor ? getEditorText(editor) : '';
      const rateLimit = detectClaudeRateLimitFromDom();
      sendResponse({
        ok: true,
        found: Boolean(editor),
        hasSendButton: Boolean(sendBtn),
        canSend: Boolean(sendBtn && !isButtonDisabled(sendBtn)),
        isEmpty: text.length === 0,
        editorTestId: editor?.getAttribute('data-testid') || null,
        rateLimit,
        url: window.location.href,
      });
      return;
    }

    if (message.type === 'CLAUDE_GET_COMMANDS') {
      const scope = message.scope === 'all' ? 'all' : 'latest';
      sendResponse(extractClaudeCodeBlocks(scope));
      return;
    }

    if (message.type === 'CLAUDE_SHOW_DOCK_BANNER') {
      const shown = renderDockBanner(message.payload || {});
      sendResponse({ ok: shown });
      return;
    }

    if (message.type === 'CLAUDE_HIDE_DOCK_BANNER') {
      removeDockBanner();
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'CLAUDE_SEND') {
      clickSendButton()
        .then((result) => sendResponse(result))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      return true;
    }

    if (message.type === 'CLAUDE_SET_CALIBRATION') {
      latestUsageCalibration =
        message.calibration && typeof message.calibration === 'object' ? message.calibration : null;
      if (lastExtractedUsageData) {
        renderNativeUsageBar(lastExtractedUsageData);
      }
      sendResponse({ ok: true });
      return;
    }

    if (message.type === 'CLAUDE_LIST_MODELS') {
      const scope =
        message.scope === 'models' || message.scope === 'efforts' ? message.scope : 'all';
      listClaudeModelsAndEfforts(scope)
        .then((result) => sendResponse(result))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      return true;
    }

    if (message.type === 'CLAUDE_SELECT_MODEL') {
      selectClaudeModelOrEffort({
        modelId: typeof message.modelId === 'string' ? message.modelId : '',
        modelName: typeof message.modelName === 'string' ? message.modelName : '',
        effort: typeof message.effort === 'string' ? message.effort : '',
      })
        .then((result) => sendResponse(result))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      return true;
    }

    if (message.type === 'CLAUDE_INSERT_TEXT') {
      const rateLimit = detectClaudeRateLimitFromDom();
      if (rateLimit.reached) {
        sendResponse({
          ok: false,
          sent: false,
          rateLimited: true,
          error: `Cuota de Claude agotada${rateLimit.resetTime ? ` (vuelve a las ${rateLimit.resetTime})` : ''}. Usa /transfer para migrar el chat (.md) a otra sesión.`,
        });
        return;
      }
      const text = typeof message.text === 'string' ? message.text : '';
      if (!text.trim()) {
        sendResponse({ ok: false, error: 'El texto a insertar está vacío.' });
        return;
      }
      const mode = message.mode === 'replace' ? 'replace' : 'append';
      const autoSend = Boolean(message.autoSend);
      insertIntoClaude(text, mode, autoSend)
        .then((result) => sendResponse(result))
        .catch((err) =>
          sendResponse({
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          }),
        );
      return true;
    }
  }

  // =========================================================================
  // Observador en vivo hacia el Service Worker (funciona sin barra lateral)
  // =========================================================================

  let snapshotDebounceTimer = null;
  let snapshotIntervalTimer = null;
  let cliLinkIntervalTimer = null;
  let snapshotObserver = null;
  let lastSnapshotFingerprint = '';
  let lastSnapshotPushAt = 0;

  function buildSnapshotFingerprint(data, editorReady, url) {
    const protocolBlocks = Array.isArray(data.blocks)
      ? data.blocks
          .filter((b) => b.isProtocol)
          .map((b) => [
            b.id,
            b.turnKey,
            b.isLastMessage ? 1 : 0,
            b.isStreaming ? 1 : 0,
            b.requiresConfirmByTag ? 1 : 0,
            b.reason || '',
            b.language || '',
            b.command || '',
          ])
      : [];

    const messages = Array.isArray(data.messages) ? data.messages : [];
    const lastMsg = messages.length > 0 ? messages[messages.length - 1] : null;
    const msgSummary = {
      count: messages.length,
      lastId: lastMsg?.id || '',
      lastStreaming: Boolean(lastMsg?.streaming),
      lastLen: lastMsg?.text?.length || 0,
      lastTail: lastMsg?.text ? lastMsg.text.slice(-96) : '',
    };

    return JSON.stringify({
      url,
      editorReady: Boolean(editorReady),
      convId: data.convId || null,
      convTitle: data.convTitle || '',
      currentModel: data.currentModel || '',
      rateLimitReached: Boolean(data.rateLimit?.reached),
      rateLimitReset: data.rateLimit?.resetTime || '',
      totalMessages: data.totalMessages || 0,
      humanMessageCount: data.humanMessageCount || 0,
      streaming: Boolean(data.streaming),
      protocolBlocks,
      msgSummary,
    });
  }

  function stopSnapshotWatcher() {
    if (snapshotDebounceTimer) {
      clearTimeout(snapshotDebounceTimer);
      snapshotDebounceTimer = null;
    }
    if (snapshotIntervalTimer) {
      clearInterval(snapshotIntervalTimer);
      snapshotIntervalTimer = null;
    }
    if (cliLinkIntervalTimer) {
      clearInterval(cliLinkIntervalTimer);
      cliLinkIntervalTimer = null;
    }
    if (snapshotObserver) {
      snapshotObserver.disconnect();
      snapshotObserver = null;
    }
  }

  function pingBackgroundCliLink() {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) {
      stopSnapshotWatcher();
      return;
    }
    try {
      chrome.runtime.sendMessage(
        {
          type: 'CTM_ENSURE_CLI_LINK',
          url: window.location.href,
          editorReady: Boolean(findClaudeEditor()),
        },
        () => {
          void chrome.runtime.lastError;
        },
      );
    } catch {
      stopSnapshotWatcher();
    }
  }

  function pushSnapshotToBackground(force = false) {
    if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) {
      stopSnapshotWatcher();
      return;
    }

    if (currentDockPayload && !document.getElementById(DOCK_HOST_ID)) {
      renderDockBanner(currentDockPayload);
    }

    const data = extractClaudeCodeBlocks('all');
    renderNativeUsageBar(data);
    const editorReady = Boolean(findClaudeEditor());
    const url = window.location.href;
    const fp = buildSnapshotFingerprint(data, editorReady, url);

    if (!force && fp === lastSnapshotFingerprint) {
      return;
    }
    lastSnapshotFingerprint = fp;
    lastSnapshotPushAt = Date.now();

    try {
      chrome.runtime.sendMessage(
        {
          type: 'CTM_CLAUDE_SNAPSHOT',
          url,
          editorReady,
          data,
        },
        () => {
          void chrome.runtime.lastError;
        },
      );
    } catch {
      stopSnapshotWatcher();
    }
  }

  function scheduleSnapshotPush(delayMs = 250) {
    // En pestañas minimizadas o en segundo plano Chrome throttlea setTimeout: empujar de inmediato si pasaron >=200ms
    if (typeof document !== 'undefined' && document.hidden && Date.now() - lastSnapshotPushAt >= 200) {
      if (snapshotDebounceTimer) {
        clearTimeout(snapshotDebounceTimer);
        snapshotDebounceTimer = null;
      }
      pushSnapshotToBackground(false);
      return;
    }

    if (snapshotDebounceTimer) clearTimeout(snapshotDebounceTimer);
    snapshotDebounceTimer = setTimeout(() => {
      snapshotDebounceTimer = null;
      pushSnapshotToBackground(false);
    }, delayMs);
  }

  function startSnapshotWatcher() {
    stopSnapshotWatcher();

    const root = document.body || document.documentElement;
    if (root && typeof MutationObserver !== 'undefined') {
      snapshotObserver = new MutationObserver((mutations) => {
        for (const m of mutations) {
          if (
            m.target &&
            (m.target.id === DOCK_HOST_ID ||
              m.target.id === USAGE_BAR_HOST_ID ||
              (typeof m.target.closest === 'function' &&
                (m.target.closest(`#${DOCK_HOST_ID}`) || m.target.closest(`#${USAGE_BAR_HOST_ID}`))))
          ) {
            continue;
          }
          scheduleSnapshotPush(250);
          return;
        }
      });
      snapshotObserver.observe(root, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: [
          'data-is-streaming',
          'data-perf-row-streaming',
          'data-conv-id',
          'data-last-message',
        ],
      });
    }

    snapshotIntervalTimer = setInterval(() => {
      pushSnapshotToBackground(false);
    }, 1200);

    cliLinkIntervalTimer = setInterval(() => {
      pingBackgroundCliLink();
    }, 3500);

    setTimeout(() => {
      pushSnapshotToBackground(true);
      pingBackgroundCliLink();
    }, 150);
  }

  chrome.runtime.onMessage.addListener(handleMessage);
  startSnapshotWatcher();

  window.__CTM_CLAUDE_CLEANUP__ = () => {
    stopSnapshotWatcher();
    removeDockBanner();
    chrome.runtime.onMessage.removeListener(handleMessage);
  };
})();
