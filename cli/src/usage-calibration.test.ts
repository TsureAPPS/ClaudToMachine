import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RemoteClaudeState } from './types.ts';
import {
  computeAdaptiveQuotaBudget,
  DEFAULT_QUOTA_WEIGHTED_LIMIT,
  UsageCalibrationManager,
} from './usage-calibration.ts';

function makeState(overrides: Partial<RemoteClaudeState> = {}): RemoteClaudeState {
  return {
    connected: true,
    claudeReady: true,
    convId: null,
    convTitle: 'Chat de Claude',
    currentModel: 'Sonnet 5.6',
    currentEffort: 'Medio',
    usageStats: {
      totalMessages: 0,
      humanTurns: 0,
      assistantTurns: 0,
      totalChars: 0,
      totalWords: 0,
      contextTokens: 0,
      cumulativeTokens: 0,
      avgDivisor: 3.5,
    },
    rateLimit: { reached: false, message: '', resetTime: null },
    url: 'https://claude.ai/new',
    streaming: false,
    messages: [],
    pendingConfirm: null,
    chainPausedReason: null,
    chainSteps: 0,
    maxChainSteps: 5,
    updatedAt: new Date().toISOString(),
    ...overrides,
  };
}

const tempFiles: string[] = [];
function nextTempFile(): string {
  const p = join(tmpdir(), `ctm-cal-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  tempFiles.push(p);
  return p;
}

afterEach(() => {
  while (tempFiles.length > 0) {
    const f = tempFiles.pop()!;
    try {
      if (existsSync(f)) unlinkSync(f);
    } catch {
      // Ignorar
    }
  }
});

describe('UsageCalibrationManager', () => {
  test('excluye chats que ya tenían mensajes y chats iniciados solo en navegador', () => {
    const fp = nextTempFile();
    const mgr = new UsageCalibrationManager(fp);

    // Caso 1: Chat existente con mensajes previos -> terminal envía otro mensaje
    const existing = makeState({
      convId: 'old-chat-1',
      url: 'https://claude.ai/chat/old-chat-1',
      messages: [
        { id: 'h:0', role: 'human', text: 'hola', streaming: false },
        { id: 'a:0', role: 'assistant', text: 'hola!', streaming: false },
      ],
      usageStats: {
        totalMessages: 2,
        humanTurns: 1,
        assistantTurns: 1,
        totalChars: 100,
        totalWords: 20,
        contextTokens: 1300,
        cumulativeTokens: 85_000,
        avgDivisor: 3.5,
      },
    });
    const markedOld = mgr.markTerminalPromptSent({
      currentState: existing,
      activeAccount: null,
      sessionKey: 'c1:1',
    });
    expect(markedOld).toBe(false);

    const resOld = mgr.observeRemoteState({
      state: { ...existing, rateLimit: { reached: true, message: 'Límite', resetTime: '23:30' } },
      activeAccount: null,
      sessionKey: 'c1:1',
    });
    expect(resOld.recordedSample).toBeNull();
    expect(mgr.getSnapshot().sampleCount).toBe(0);

    // Caso 2: Chat abierto directo en web sin envío desde terminal
    const webOnly = makeState({
      convId: 'web-chat-2',
      url: 'https://claude.ai/chat/web-chat-2',
      usageStats: {
        totalMessages: 10,
        humanTurns: 5,
        assistantTurns: 5,
        totalChars: 20_000,
        totalWords: 3_000,
        contextTokens: 15_000,
        cumulativeTokens: 90_000,
        avgDivisor: 3.3,
      },
      rateLimit: { reached: true, message: 'Límite', resetTime: '23:30' },
    });
    const resWeb = mgr.observeRemoteState({
      state: webOnly,
      activeAccount: null,
      sessionKey: 'c1:1',
    });
    expect(resWeb.recordedSample).toBeNull();
    expect(mgr.getSnapshot().sampleCount).toBe(0);
    expect(mgr.getSnapshot().estimatedWeightedLimit).toBe(DEFAULT_QUOTA_WEIGHTED_LIMIT.free);
  });

  test('registra muestra real en sesión nueva iniciada desde terminal y no duplica', () => {
    const fp = nextTempFile();
    const mgr = new UsageCalibrationManager(fp);

    // 1) Chat vacío en /new -> usuario envía primer prompt desde la terminal
    const empty = makeState();
    const marked = mgr.markTerminalPromptSent({
      currentState: empty,
      activeAccount: null,
      sessionKey: 'c1:1',
    });
    expect(marked).toBe(true);
    expect(mgr.getSnapshot().currentConvCleanEligible).toBe(true);

    // 2) Claude crea el convId y responde varios turnos
    const active = makeState({
      convId: 'clean-chat-1',
      url: 'https://claude.ai/chat/clean-chat-1',
      messages: [
        { id: 'h:0', role: 'human', text: 'primer mensaje', streaming: false },
        { id: 'a:0', role: 'assistant', text: 'respuesta', streaming: false },
      ],
      usageStats: {
        totalMessages: 2,
        humanTurns: 1,
        assistantTurns: 1,
        totalChars: 2000,
        totalWords: 300,
        contextTokens: 2000,
        cumulativeTokens: 4000,
        avgDivisor: 3.4,
      },
    });
    mgr.observeRemoteState({ state: active, activeAccount: null, sessionKey: 'c1:1' });
    expect(mgr.getSnapshot().currentConvCleanEligible).toBe(true);

    // 3) Crece el chat hasta 80,000 tokens acumulados y alcanza el límite real
    const nearLimit = makeState({
      convId: 'clean-chat-1',
      url: 'https://claude.ai/chat/clean-chat-1',
      usageStats: {
        totalMessages: 16,
        humanTurns: 8,
        assistantTurns: 8,
        totalChars: 40_000,
        totalWords: 6_500,
        contextTokens: 18_000,
        cumulativeTokens: 80_000,
        avgDivisor: 3.3,
      },
    });
    mgr.observeRemoteState({ state: nearLimit, activeAccount: null, sessionKey: 'c1:1' });

    const hitLimit = makeState({
      ...nearLimit,
      rateLimit: { reached: true, message: 'Sin mensajes hasta 23:30', resetTime: '23:30' },
    });
    const rec1 = mgr.observeRemoteState({ state: hitLimit, activeAccount: null, sessionKey: 'c1:1' });
    expect(rec1.recordedSample).not.toBeNull();
    expect(rec1.recordedSample?.weightedTokens).toBe(80_000);

    // Segundo tick con el mismo límite no debe duplicar muestra
    const rec2 = mgr.observeRemoteState({ state: hitLimit, activeAccount: null, sessionKey: 'c1:1' });
    expect(rec2.recordedSample).toBeNull();

    const snap = mgr.getSnapshot();
    expect(snap.sampleCount).toBe(1);
    expect(snap.calibrated).toBe(true);
    // 0.25 * 120_000 + 0.75 * 80_000 = 90_000
    expect(snap.estimatedWeightedLimit).toBe(90_000);

    // Persistencia en disco
    const reloaded = new UsageCalibrationManager(fp);
    expect(reloaded.getSnapshot().sampleCount).toBe(1);
    expect(reloaded.getSnapshot().estimatedWeightedLimit).toBe(90_000);

    // Reset limpio
    reloaded.reset();
    expect(reloaded.getSnapshot().sampleCount).toBe(0);
    expect(reloaded.getSnapshot().calibrated).toBe(false);
  });

  test('el estimador adaptativo converge y resiste outliers de ventanas ya usadas parcialmente', () => {
    const mk = (weightedTokens: number, i: number) => ({
      id: `s${i}`,
      recordedAt: new Date(Date.now() + i * 1000).toISOString(),
      planBucket: 'free' as const,
      convKey: `conv:c${i}`,
      model: 'Sonnet 5.6',
      effort: 'Medio',
      cumulativeTokens: weightedTokens,
      weightedTokens,
      contextTokens: 12_000,
      humanTurns: 6,
      assistantTurns: 6,
      resetTime: '23:30',
      accountLabel: 'Cuenta 1',
    });

    // 4 sesiones limpias reales alrededor de ~92k + 1 outlier bajo de ~22k (cuenta ya usada antes)
    const samples = [mk(90_000, 1), mk(95_000, 2), mk(92_000, 3), mk(22_000, 4), mk(94_000, 5)];
    const res = computeAdaptiveQuotaBudget(samples, 'free');
    expect(res.calibrated).toBe(true);
    expect(res.sampleCount).toBe(5);
    // Debe quedarse cerca de ~85k-95k y no desplomarse por el outlier de 22k
    expect(res.estimatedWeightedLimit).toBeGreaterThan(80_000);
    expect(res.estimatedWeightedLimit).toBeLessThan(100_000);
    expect(res.confidence).toBeGreaterThanOrEqual(60);
  });
});
